import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { activity } from './activity.ts'
import { db, log, transaction } from './db.ts'
import { ask } from './model.ts'

const exec = promisify(execFile)
const filenames = ['implementation.mjs', 'implementation.test.mjs'] as const

export async function executeTicket() {
  const run = transaction(() => {
    const row = db.prepare(`SELECT r.id, r.build_id, r.ticket_index, b.project_id, b.brief, b.tickets
      FROM ticket_runs r JOIN builds b ON b.id = r.build_id
      WHERE r.status = 'queued' OR r.status = 'running' ORDER BY r.status = 'running' DESC, b.rowid, r.ticket_index LIMIT 1`).get()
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
  let result = 'Onbekende fout.'
  report('Ticket opgepakt.')
  try {
    const ticket = JSON.parse(String(run.tickets))[Number(run.ticket_index)]
    const root = resolve('.night-shift', 'workspaces')
    await mkdir(root, { recursive: true, mode: 0o700 })
    let repair: { implementation: string; tests: string; output: string } | undefined
    const maxAttempts = 3

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (repair) {
        const message = 'Developer herstelt de testfout. Poging ' + attempt + ' van ' + maxAttempts + '.'
        report(message)
        log(projectId, message)
      }
      const files = await generateFiles(run.brief, ticket, trace, repair)
      workspace = await mkdtemp(join(root, 'ticket-'))
      await chmod(workspace, 0o755)
      for (const [index, name] of filenames.entries()) {
        await writeFile(join(workspace, name), files[index]!, { flag: 'wx' })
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
      if (check.passed) {
        status = 'review'
        break
      }
      repair = { implementation: files[0], tests: files[1], output: check.output }
    }
  } catch (failure) {
    const error = failure as { code?: string; stderr?: string; stdout?: string; message?: string }
    result = error.code === 'ENOENT'
      ? 'Docker ontbreekt. Start Docker en voer het ticket opnieuw uit.'
      : (error.stderr?.trim() || error.stdout?.trim() || error.message || result).slice(0, 8000)
  }

  transaction(() => {
    db.prepare('UPDATE ticket_runs SET status = ?, workspace = ?, result = ? WHERE id = ?')
      .run(status, workspace, result, id)
    if (status === 'failed') {
      const paused = db.prepare("DELETE FROM ticket_runs WHERE build_id = ? AND status = 'queued'").run(run.build_id)
      if (paused.changes) log(projectId, 'Wachtrij gepauzeerd na een fout. Openstaande tickets kunnen opnieuw worden gestart.')
    }
    log(projectId, status === 'review' ? 'Developer leverde een module en geslaagde tests op voor review.' : 'Ticketuitvoering mislukt. Bekijk het ticket voor details.')
  })
  report(status === 'review' ? 'Tests geslaagd. Ticket staat in Review.' : 'Ticketuitvoering mislukt. ' + JSON.stringify(result.slice(0, 1000)))
  return true
}

async function generateFiles(
  brief: unknown,
  ticket: unknown,
  trace: { agent: string; projectId: string },
  repair?: { implementation: string; tests: string; output: string },
): Promise<[string, string]> {
  const generated = await ask(
    'Implementeer alleen dit ticket als zelfstandige JavaScript ES-module voor Node.js 24. Gebruik geen npm-packages, Deno of Bun. Zet alleen productiecode in implementation en tests met node:test en node:assert/strict in tests. Importeer ./implementation.mjs. Geef volledige bestanden zonder Markdown. Als repair aanwezig is, gebruik de vorige bestanden en testuitvoer om de oorzaak te verhelpen. Behoud de acceptatiecriteria en verwijder of versoepel geen geldige assertions om een test te laten slagen.',
    { brief, ticket, repair },
    { type: 'object', required: ['implementation', 'tests'], properties: {
      implementation: { type: 'string' }, tests: { type: 'string' },
    } },
    { trace, think: false },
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
