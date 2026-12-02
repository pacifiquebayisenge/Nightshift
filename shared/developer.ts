import { TicketBudgetExceeded } from './ticket-budget.ts'
import { runTicketLadder } from './ticket-ladder.ts'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { AbortedError, wasAborted } from './abort.ts'
import { promisify } from 'node:util'
import { activity } from './activity.ts'
import { db, log, transaction } from './db.ts'
import { ask } from './model.ts'

const exec = promisify(execFile)
const filenames = ['implementation.mjs', 'implementation.test.mjs'] as const

export async function executeTicket() {
  const run = transaction(() => {
    const row = db.prepare(`SELECT r.id, r.build_id, r.ticket_index, r.workspace, r.result, b.project_id, b.brief, b.tickets
      FROM ticket_runs r JOIN builds b ON b.id = r.build_id
      WHERE (r.status = 'running' OR (r.status = 'queued' AND NOT EXISTS (
        SELECT 1 FROM ticket_runs p WHERE p.build_id = r.build_id AND (
          (p.status = 'review' AND p.pr_url IS NOT NULL) OR
          (p.ticket_index < r.ticket_index AND p.status IN ('failed', 'needs-human', 'blocked-infra', 'aborted'))
        ))))
      ORDER BY r.status = 'running' DESC, b.rowid, r.ticket_index LIMIT 1`).get()
    if (row) db.prepare("UPDATE ticket_runs SET status = 'running' WHERE id = ?").run(row.id)
    return row
  })
  if (!run) return false

  const id = String(run.id)
  const projectId = String(run.project_id)
  const trace = { agent: 'Developer', projectId }
  const report = (message: string) => activity(trace.agent, projectId, message)
  let workspace: string | null = null
  let status = 'failed'
  let attempts: unknown[] = []
  let solvedStep: number | null = null
  let prUrl: string | null = null
  let verifiedSha: string | null = null
  let result = 'Onbekende fout.'
  report('Ticket opgepakt.')
  try {
    const tickets = JSON.parse(String(run.tickets))
    const index = Number(run.ticket_index)
    const target = db.prepare('SELECT name, description, repo FROM github_builds WHERE build_id = ?').get(run.build_id) as
      {name: string; description: string; repo: string | null} | undefined
    if (target) {
      const delivery = await runTicketLadder({buildId: String(run.build_id), projectId, ticketIndex: index, brief: String(run.brief), tickets, target})
      workspace = delivery.workspace
      result = delivery.result
      status = delivery.status
      attempts = delivery.attempts
      solvedStep = delivery.solvedStep
      prUrl = delivery.pr
      verifiedSha = delivery.verifiedSha
    } else {
      const root = resolve('.night-shift', 'workspaces')
      workspace = join(root, String(run.build_id), 'ticket-' + (index + 1))
      await mkdir(workspace, { recursive: true, mode: 0o755 })
      const previous = await readFiles(run.workspace ? String(run.workspace) : workspace)
      let repair = previous ? {
        ...previous, output: String(run.result ?? 'Hervat het ticket met de bestaande bestanden.'),
      } : undefined
      const related = await Promise.all(db.prepare(`SELECT ticket_index, workspace FROM ticket_runs
        WHERE build_id = ? AND status IN ('review', 'done') AND workspace IS NOT NULL
        ORDER BY ticket_index LIMIT 10`).all(run.build_id).map(async row => {
        const files = await readFiles(String(row.workspace))
        return { ticket: tickets[Number(row.ticket_index)], implementation: files?.implementation.slice(0, 4000) }
      }))
      const context = { brief: run.brief, ticket: tickets[index], related }
      const maxAttempts = 3

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (repair) {
          const message = 'Developer herstelt de testfout. Poging ' + attempt + ' van ' + maxAttempts + '.'
          report(message)
          log(projectId, message)
        }
        const files = await generateFiles(context, trace, repair)
        for (const [index, name] of filenames.entries()) {
          await writeFile(join(workspace, name), files[index]!, { mode: 0o644 })
        }

        db.prepare('UPDATE ticket_runs SET workspace = ? WHERE id = ?').run(workspace, id)
        if (/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]\.\/implementation\.mjs['"]/.test(files[0])) {
          result = 'implementation.mjs importeert zichzelf. Definieer en exporteer de benodigde API in implementation.mjs. Alleen het testbestand importeert die module.'
          report(result)
          repair = { implementation: files[0], tests: files[1], output: result }
          db.prepare('UPDATE ticket_runs SET result = ? WHERE id = ?').run(result, id)
          continue
        }

        report('Tests starten in Docker. Poging ' + attempt + ' van ' + maxAttempts + '.')
        const container = 'night-shift-' + id + '-' + workspace.split('/').at(-1)
        let check = await runTests(workspace, container)
        const missing = check.output.match(/ReferenceError: (describe|it|test|before|after|beforeEach|afterEach) is not defined/)
        if (!check.passed && missing && check.output.includes('file:///work/implementation.test.mjs:')) {
          const name = missing[1]!
          const fixed = "import { " + name + " } from 'node:test'\n" + files[1]
          await writeFile(join(workspace, filenames[1]), fixed)
          files[1] = fixed
          report('Ontbrekende Node-testimport aangevuld: ' + name + '. Hertest zonder Ollama.')
          check = await runTests(workspace, container + '-import')
        }
        result = check.output
        db.prepare('UPDATE ticket_runs SET result = ? WHERE id = ?').run(result, id)
        if (check.passed) {
          status = 'review'
          break
        }
        repair = { implementation: files[0], tests: files[1], output: check.output }
      }
    }
  } catch (failure) {
    const error = failure as { code?: string; stderr?: string; stdout?: string; message?: string }
    if (failure instanceof AbortedError || wasAborted()) {
      // Afgebroken door de gebruiker: het ticket gaat terug naar de wachtrij en wacht op Start.
      status = 'aborted'
      result = 'Afgebroken door de gebruiker.'
    } else if (failure instanceof TicketBudgetExceeded) {
      status = 'needs-human'
      workspace = resolve('.night-shift', 'github', String(run.build_id))
      result = failure.message
    } else result = error.code === 'ENOENT'
      ? 'Een vereiste tool ontbreekt. Controleer Docker, Git en GitHub CLI.'
      : (error.stderr?.trim() || error.stdout?.trim() || error.message || result).slice(0, 8000)
  }

  transaction(() => {
    db.prepare('UPDATE ticket_runs SET status = ?, workspace = ?, result = ?, attempts = ?, solved_step = ?, pr_url = ?, verified_sha = ? WHERE id = ?')
      .run(status, workspace, result, attempts.length ? JSON.stringify(attempts) : null, solvedStep, status === 'review' ? prUrl : null, status === 'review' ? verifiedSha : null, id)
    // Elk ticket bouwt voort op het vorige. Na een mislukt ticket heeft doorgaan geen zin, dus de wachtrij pauzeert.
    // Afbreken pauzeert ook: de overige tickets gaan terug naar Te doen tot de gebruiker kiest wat er gebeurt.
    if (status === 'aborted') db.prepare("DELETE FROM ticket_runs WHERE build_id = ? AND status = 'queued'").run(run.build_id)
    if (status === 'failed' || status === 'blocked-infra' || status === 'needs-human') {
      const paused = db.prepare("DELETE FROM ticket_runs WHERE build_id = ? AND status = 'queued'").run(run.build_id)
      if (paused.changes) log(projectId, 'Wachtrij gepauzeerd na een fout. Start het mislukte ticket opnieuw wanneer het is opgelost.')
    }
    const steps = (attempts as { step: number; model: string }[])
    const solvedBy = solvedStep ? steps.find(attempt => attempt.step === solvedStep) : undefined
    log(projectId, status === 'review'
      ? 'Developer leverde een module en geslaagde tests op voor review' + (solvedBy ? ' (stap ' + solvedBy.step + ': ' + solvedBy.model + ').' : '.')
      : status === 'aborted' ? 'Ticket afgebroken door de gebruiker. Kies hervatten, een ander ticket, een aanpassing of de brief heropenen.'
        : status === 'needs-human' ? 'Geen enkele stap van de modelladder loste het ticket op. Het heeft een mens nodig.'
        : status === 'blocked-infra' ? 'Het ticket is geblokkeerd door een infrastructuurfout (Ollama, Docker of Git). De wachtrij is gepauzeerd.'
          : 'Ticketuitvoering mislukt. Bekijk het ticket voor details.')
  })
  report(status === 'aborted' ? 'Ticket afgebroken. De agents zijn gestopt en wachten op jouw keuze in het dashboard.' : status === 'review' ? 'Tests geslaagd. Ticket staat in Review.' : 'Ticketuitvoering ' + status + '. ' + JSON.stringify(result.slice(0, 1000)))
  return true
}

async function generateFiles(
  context: object,
  trace: { agent: string; projectId: string },
  repair: { implementation: string; tests: string; output: string } | undefined,
): Promise<[string, string]> {
  const generated = await ask(
    'Implementeer alleen dit ticket als zelfstandige JavaScript ES-module voor Node.js 24. Gebruik geen npm-packages, Deno of Bun. Zet alleen productiecode in implementation en tests met node:test en node:assert/strict in tests. Laat uitsluitend het testbestand ./implementation.mjs importeren. Definieer de publieke API in implementation en exporteer alle namen die de tests importeren. Gebruik related als context over eerdere tickets. Geef volledige bestanden zonder Markdown. Als repair aanwezig is, gebruik de vorige bestanden en testuitvoer om de oorzaak te verhelpen. Behoud de acceptatiecriteria en verwijder of versoepel geen geldige assertions om een test te laten slagen.',
    { ...context, repair },
    { type: 'object', required: ['implementation', 'tests'], properties: {
      implementation: { type: 'string' }, tests: { type: 'string' },
    } },
    { trace, think: false, keepAlive: 0 },
  ) as { implementation?: unknown; tests?: unknown } | null
  const implementation = generated?.implementation
  const tests = generated?.tests
  if (typeof implementation !== 'string' || !implementation.trim() || implementation.length > 50_000
    || typeof tests !== 'string' || !tests.trim() || tests.length > 50_000) {
    throw new Error('De Developer leverde geen volledige module en test aan.')
  }
  return [implementation, tests]
}

async function runTests(workspace: string, container: string) {
  let output: string
  try {
    const execution = await exec('docker', [
      'run', '--rm', '--name', container, '--network', 'none', '--read-only',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '64',
      '--memory', '256m', '--cpus', '1', '--user', '1000:1000',
      '--mount', 'type=bind,src=' + workspace + ',dst=/work,readonly',
      '--workdir', '/work', 'node:24-alpine', 'node', '--test', '--test-reporter=tap', filenames[1],
    ], { timeout: 120_000, maxBuffer: 64_000 })
    output = execution.stdout
  } catch (failure) {
    const error = failure as { code?: number; killed?: boolean; stdout?: string; stderr?: string }
    if (error.killed) await exec('docker', ['rm', '-f', container], { timeout: 5000 }).catch(() => {})
    if (error.code !== 1 || !error.stdout?.startsWith('TAP version ')) throw failure
    return { passed: false, output: [error.stdout, error.stderr].filter(Boolean).join('\n').slice(0, 8000) }
  }
  const passed = /^# pass [1-9]\d*$/m.test(output) && /^# fail 0$/m.test(output)
  return { passed, output: output.slice(0, 8000) || 'De testuitvoer toont geen geslaagde test.' }
}

async function readFiles(workspace: string) {
  try {
    const [implementation, tests] = await Promise.all(filenames.map(name => readFile(join(workspace, name), 'utf8')))
    return { implementation, tests }
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') throw failure
  }
}
