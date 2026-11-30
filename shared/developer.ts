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
    const generated = await ask(
      'Implementeer alleen het geselecteerde ticket als een zelfstandige JavaScript-module zonder npm-packages. Geef volledige ES-modulecode in implementation en echte node:test-tests met asserts in tests. Importeer de module via ./implementation.mjs. Gebruik de rest van de brief als context. Geef uitsluitend de twee codevelden zonder Markdown.',
      { brief: run.brief, ticket },
      { type: 'object', required: ['implementation', 'tests'], properties: {
        implementation: { type: 'string' }, tests: { type: 'string' },
      } },
      { trace, think: false },
    ) as { implementation?: unknown; tests?: unknown } | null
    const files = [generated?.implementation, generated?.tests]
    if (!files.every(file => typeof file === 'string' && file.trim() && file.length <= 50_000)) {
      throw new Error('De Developer leverde geen volledige module en test aan.')
    }

    const root = resolve('.night-shift', 'workspaces')
    await mkdir(root, { recursive: true, mode: 0o700 })
    workspace = await mkdtemp(join(root, 'ticket-'))
    await chmod(workspace, 0o755)
    for (const [index, name] of filenames.entries()) {
      await writeFile(join(workspace, name), String(files[index]), { flag: 'wx' })
    }

    report('Bestanden opgeslagen. Tests starten in Docker.')
    const output = await exec('docker', [
      'run', '--rm', '--name', 'night-shift-' + id, '--network', 'none', '--read-only',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '64',
      '--memory', '256m', '--cpus', '1', '--user', '1000:1000',
      '--mount', 'type=bind,src=' + workspace + ',dst=/work,readonly',
      '--workdir', '/work', 'node:24-alpine', 'node', '--test', filenames[1],
    ], { timeout: 120_000, maxBuffer: 64_000 }).catch(async error => {
      if (error.killed) await exec('docker', ['rm', '-f', 'night-shift-' + id], { timeout: 5000 }).catch(() => {})
      throw error
    })
    if (!/^# tests [1-9]\d*$/m.test(output.stdout) || !/^# pass [1-9]\d*$/m.test(output.stdout)) {
      throw new Error('De testuitvoer toont geen geslaagde test.')
    }
    status = 'review'
    result = output.stdout.slice(0, 8000)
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
