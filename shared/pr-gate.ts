import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { activity } from './activity.ts'
import { db, log, transaction } from './db.ts'
import { statusForPullRequest } from './pr-state.ts'

const exec = promisify(execFile)

async function viewState(url: string) {
  const { stdout } = await exec('gh', ['pr', 'view', url, '--json', 'state', '--jq', '.state'], { timeout: 30_000 })
  return stdout.trim()
}

// Kijkt op GitHub of de PR's van tickets in Review zijn gemerged. Geeft de PR's terug waarop nog gewacht wordt.
export async function syncPullRequests(view: (url: string) => Promise<string> = viewState) {
  const rows = db.prepare(`SELECT r.id, r.ticket_index, r.pr_url, r.result, b.project_id FROM ticket_runs r JOIN builds b ON b.id = r.build_id
    WHERE r.status = 'review' AND r.pr_url IS NOT NULL ORDER BY b.rowid, r.ticket_index`).all()
  const waiting: { ticket: number; url: string }[] = []
  for (const row of rows) {
    const url = String(row.pr_url)
    const number = Number(row.ticket_index) + 1
    let next: ReturnType<typeof statusForPullRequest> = null
    try { next = statusForPullRequest(await view(url)) } catch { /* GitHub tijdelijk onbereikbaar: blijf wachten. */ }
    if (!next) { waiting.push({ ticket: number, url }); continue }
    transaction(() => {
      db.prepare('UPDATE ticket_runs SET status = ?, result = ? WHERE id = ?')
        .run(next, next === 'done' ? row.result : String(row.result ?? '') + '\nDe PR is gesloten zonder merge.', row.id)
      log(String(row.project_id), next === 'done'
        ? 'PR van ticket ' + number + ' is gemerged in master. Het volgende ticket mag starten.'
        : 'PR van ticket ' + number + ' is gesloten zonder merge. Dit ticket heeft een mens nodig.')
    })
    activity('Developer', String(row.project_id), next === 'done'
      ? 'Ticket ' + number + ' · PR is gemerged in master. Volgend ticket start vanaf de nieuwe master.'
      : 'Ticket ' + number + ' · PR is gesloten zonder merge. Wachtrij blijft staan.')
  }
  return waiting
}
