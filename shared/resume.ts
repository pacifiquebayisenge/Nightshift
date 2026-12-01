import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

const open = ['failed', 'needs-human', 'blocked-infra', 'aborted']

// Na een herstart van de worker: zet alle onafgemaakte tickets van een lopende GitHub-bouw weer in de wachtrij.
// Eerder mislukte tickets staan voorop, want ze hebben een lager nummer. Tickets in Review wachten op hun PR.
export function resumeQueue(db: DatabaseSync, note: (projectId: string, message: string) => void) {
  const builds = db.prepare(`SELECT b.id, b.project_id, b.tickets FROM builds b JOIN github_builds g ON g.build_id = b.id
    WHERE b.status = 'planned' ORDER BY b.rowid`).all()
  const queued: { projectId: string; tickets: number[] }[] = []
  for (const build of builds) {
    const runs = db.prepare('SELECT ticket_index, status FROM ticket_runs WHERE build_id = ?').all(build.id)
    // Alleen bouwen die de gebruiker al gestart heeft, en niet als er al werk klaarstaat.
    if (!runs.length || runs.some(run => run.status === 'queued' || run.status === 'running')) continue
    const total = (JSON.parse(String(build.tickets)) as unknown[]).length
    const pending: number[] = []
    for (let index = 0; index < total; index++) {
      const run = runs.find(entry => Number(entry.ticket_index) === index)
      if (!run || open.includes(String(run.status))) pending.push(index)
    }
    if (!pending.length) continue
    const queue = db.prepare(`INSERT INTO ticket_runs (id, build_id, ticket_index, status) VALUES (?, ?, ?, 'queued')
      ON CONFLICT (build_id, ticket_index) DO UPDATE SET id = excluded.id, status = 'queued'`)
    for (const index of pending) queue.run(randomUUID(), build.id, index)
    const failed = pending.filter(index => open.includes(String(runs.find(entry => Number(entry.ticket_index) === index)?.status)))
    note(String(build.project_id), 'Hervat in volgorde met ticket ' + (pending[0]! + 1)
      + (failed.length ? ' (eerder mislukt: ' + failed.map(index => index + 1).join(', ') + ')' : '') + '. Daarna ' + (pending.length - 1) + ' volgende ticket(s).')
    queued.push({ projectId: String(build.project_id), tickets: pending.map(index => index + 1) })
  }
  return queued
}
