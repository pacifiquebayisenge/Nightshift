import { withTicketBudget } from './ticket-budget.ts'
import { isSandboxRepo } from './sandbox-merge.ts'
import { abortSignal } from './abort.ts'
import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { activity } from './activity.ts'
import { loadConfig } from './config.ts'
import { isHeavyTicket } from './ticket-quality.ts'
import { runLadder, type AttemptRecord, type Outcome } from './escalation.ts'
import { buildOnGitHub } from './github-build.ts'
import { gpuLimit } from './gpu-limit.ts'
import { unloadCurrent } from './model.ts'
import { rootFiles, sourceDirectories } from './build-config.ts'
import { existsSync } from 'node:fs'

const exec = promisify(execFile)

type Ticket = Parameters<typeof buildOnGitHub>[0]

// De wijzigingen van de mislukte poging: ook nieuwe bestanden, begrensd zodat ze in het contextvenster passen.
export async function attemptDiff(workspace: string) {
  const git = (...args: string[]) => exec('git', ['-C', workspace, ...args], { maxBuffer: 2_000_000 })
  // Git weigert alle paden als één map ontbreekt, dus alleen bestaande mappen meegeven.
  const directories = [...sourceDirectories, ...rootFiles].filter(directory => existsSync(resolve(workspace, directory)))
  if (directories.length) await git('add', '-A', '--', ...directories).catch(() => undefined)
  const { stdout } = await git('diff', '--cached', '--no-color', 'master').catch(() => ({ stdout: '' }))
  await git('reset', '-q').catch(() => undefined)
  return stdout.slice(0, 20_000)
}

export function summarize(attempts: AttemptRecord[]) {
  return attempts.map(attempt => 'Stap ' + attempt.step + ' · ' + attempt.model + ' · num_ctx ' + attempt.contextTokens
    + (attempt.raisedGpuLimit ? ' · GPU-limiet verhoogd' : '') + ': ' + (attempt.ok ? 'geslaagd' : 'mislukt (' + (attempt.kind ?? 'model') + ')')).join('\n')
}

// Eén ticket door de modelladder. De ladder en de GPU-limiet staan in nightshift.config.json.
export async function runTicketLadder(input: Omit<Ticket, 'step' | 'previous'>) {
  const allowedRepo = process.env.NIGHTSHIFT_SANDBOX_REPO
  const sandbox = allowedRepo && isSandboxRepo(allowedRepo) &&
    (input.target.repo ? input.target.repo === allowedRepo : allowedRepo.endsWith('/' + input.target.name))
  if (sandbox) return withTicketBudget(() => runConfiguredTicket(input, true))
  return runConfiguredTicket(input, false)
}

async function runConfiguredTicket(input: Omit<Ticket, 'step' | 'previous'>, sandbox: boolean) {
  const config = loadConfig()
  const workspace = resolve('.night-shift', 'github', input.buildId)
  const report = (message: string) => activity('Developer', input.projectId, 'Ticket ' + (input.ticketIndex + 1) + '/' + input.tickets.length + ' · ' + message)
  const startAt = isHeavyTicket((input.tickets[input.ticketIndex] as { files?: { path: string }[] } | undefined)?.files) ? config.ladder.heavyFromStep : 1
  if (startAt > 1) report('Dit ticket bevat een store, component of pagina. Stap 1 tot ' + (startAt - 1) + ' worden overgeslagen; start bij stap ' + startAt + ' (' + config.ladder.steps[startAt - 1]?.model + ').')
  const outcome = await runLadder({
    startAt: sandbox ? Math.min(startAt, 2) : startAt,
    // Geen lange reeks modellen of verhoogde GPU-limiet in de autonome Mac-proef.
    steps: sandbox ? config.ladder.steps.slice(0, Math.min(config.ladder.steps.length, 2)) : config.ladder.steps,
    retriesPerStep: sandbox ? 0 : config.ladder.retriesPerStep,
    infraPauseMs: sandbox ? 0 : config.ladder.infraRetryPauseSeconds * 1000,
    attempt: ({ step, previous, number }) => buildOnGitHub({ ...input, step, previous, finalAttempt: number === (sandbox ? Math.min(2, config.ladder.steps.length) : config.ladder.steps.length) }),
    diff: () => attemptDiff(workspace),
    gpu: gpuLimit,
    unload: unloadCurrent,
    sleep: ms => delay(ms, undefined, { signal: abortSignal() }),
    log: report,
  })
  const text = outcome.status === 'review' ? outcome.result : summarize(outcome.attempts) + '\n\n' + outcome.result
  return { ...outcome, workspace: outcome.last?.workspace ?? workspace, pr: outcome.last?.pr ?? null, verifiedSha: outcome.last?.verifiedSha ?? null, result: text.slice(-8000) } satisfies Outcome & { workspace: string; pr: string | null }
}
