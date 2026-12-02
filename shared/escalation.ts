import { checkTicketBudget } from './ticket-budget.ts'
import type { LadderStep } from './config.ts'
import { AbortedError, wasAborted } from './abort.ts'
import { failureKind, failureMessage } from './failures.ts'

export type AttemptRecord = {
  step: number; model: string; contextTokens: number; raisedGpuLimit: boolean
  ok: boolean; kind?: 'model' | 'infra' | 'skipped'; output: string
}

export type Outcome = {
  status: 'review' | 'needs-human' | 'blocked-infra'
  solvedStep: number | null
  result: string
  attempts: AttemptRecord[]
}

export type Previous = { diff: string; output: string }

export type EscalationDeps<T extends { result: string }> = {
  steps: LadderStep[]
  retriesPerStep: number
  infraPauseMs: number
  // Eerste stap (1-based) die uitgevoerd wordt. Eerdere stappen worden overgeslagen, bijvoorbeeld voor tickets die een kleiner model niet aankan.
  startAt?: number
  // Voert het ticket uit met deze stap. Een ModelFailure betekent dat de checks faalden, elke andere fout is infrastructuur.
  attempt: (input: { step: LadderStep; number: number; previous?: Previous }) => Promise<T>
  // De wijzigingen van de mislukte poging, voor de volgende stap.
  diff: () => Promise<string>
  gpu: { raise(): Promise<boolean>; reset(): Promise<unknown> }
  unload: () => Promise<unknown>
  sleep: (ms: number) => Promise<void>
  log: (message: string) => void
}

// Laat een ticket de modelladder oplopen. Een modelfout gaat naar de volgende stap met de vorige poging als context.
// Een infrastructuurfout escaleert nooit: één nieuwe poging na een pauze, daarna blocked-infra.
// De GPU-limiet wordt altijd teruggezet, ook bij een fout.
export async function runLadder<T extends { result: string }>(deps: EscalationDeps<T>): Promise<Outcome & { last?: T }> {
  const attempts: AttemptRecord[] = []
  let previous: Previous | undefined
  let raised = false
  const record = (number: number, step: LadderStep, ok: boolean, output: string, kind?: AttemptRecord['kind']) =>
    attempts.push({ step: number, model: step.model, contextTokens: step.contextTokens, raisedGpuLimit: step.raisedGpuLimit, ok, kind, output: output.slice(0, 6000) })
  try {
    for (const [index, step] of deps.steps.entries()) {
      checkTicketBudget()
      const number = index + 1
      if (number < (deps.startAt ?? 1)) continue
      if (step.raisedGpuLimit && !raised) {
        // Zonder verhoogde limiet past het model van de latere stappen niet in het geheugen. Dan stoppen we hier.
        raised = await deps.gpu.raise()
        if (!raised) {
          const message = 'GPU-limiet kon niet worden verhoogd (sudoers-regel ontbreekt?). Stap ' + number + ' en verder zijn overgeslagen.'
          deps.log(message)
          record(number, step, false, message, 'skipped')
          return { status: 'needs-human', solvedStep: null, result: message, attempts }
        }
      }
      for (let retry = 0; retry <= deps.retriesPerStep; retry++) {
        deps.log('Stap ' + number + '/' + deps.steps.length + ': ' + step.model + ' · num_ctx ' + step.contextTokens + (step.raisedGpuLimit ? ' · GPU-limiet verhoogd' : '') + (retry ? ' · nieuwe poging' : '') + '.')
        try {
          const last = await attemptWithInfraRetry(deps, { step, number, previous }, (output, kind) => record(number, step, false, output, kind))
          record(number, step, true, last.result)
          return { status: 'review', solvedStep: number, result: last.result, attempts, last }
        } catch (error) {
          // Afbreken door de gebruiker is geen fout van het model of de infrastructuur: stop meteen, zonder escalatie.
          if (error instanceof AbortedError || wasAborted()) throw new AbortedError('Afgebroken door de gebruiker.')
          checkTicketBudget()
          const message = failureMessage(error)
          if (failureKind(error) === 'infra') {
            record(number, step, false, message, 'infra')
            deps.log('Infrastructuurfout, geen escalatie: ' + message.slice(0, 300))
            return { status: 'blocked-infra', solvedStep: null, result: message, attempts }
          }
          record(number, step, false, message, 'model')
          deps.log('Stap ' + number + ' mislukte de checks. ' + (number < deps.steps.length ? 'Escaleren naar stap ' + (number + 1) + '.' : 'Geen stappen meer.'))
          previous = { diff: await deps.diff().catch(() => ''), output: message }
        }
      }
    }
    const lastOutput = previous?.output ?? 'Geen stap uitgevoerd.'
    deps.log('Alle stappen mislukten. Het ticket heeft een mens nodig.')
    return { status: 'needs-human', solvedStep: null, result: lastOutput, attempts }
  } finally {
    // Eerst het model vrijmaken, dan de limiet terugzetten. Een fout hierin mag de uitkomst niet verstoren.
    await deps.unload().catch(() => undefined)
    await deps.gpu.reset().catch(() => undefined)
  }
}

async function attemptWithInfraRetry<T extends { result: string }>(
  deps: EscalationDeps<T>, input: { step: LadderStep; number: number; previous?: Previous }, note: (output: string, kind: 'infra') => void,
) {
  try {
    return await deps.attempt(input)
  } catch (error) {
    if (error instanceof AbortedError || wasAborted() || failureKind(error) !== 'infra') throw error
    checkTicketBudget()
    note(failureMessage(error), 'infra')
    deps.log('Infrastructuurfout. Eén nieuwe poging na een pauze van ' + Math.round(deps.infraPauseMs / 1000) + ' s.')
    await deps.sleep(deps.infraPauseMs)
    checkTicketBudget()
    deps.log('Pauze voorbij. Nieuwe poging.')
    return await deps.attempt(input)
  }
}
