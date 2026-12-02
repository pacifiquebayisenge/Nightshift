import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { activity } from './activity.ts'
import { db, log, transaction } from './db.ts'
import { getControl } from './control.ts'
import { statusForPullRequest } from './pr-state.ts'
import { mergeSandboxTicket, type TicketMerge } from './sandbox-merge.ts'

const exec = promisify(execFile)

async function runGh(args: string[]) {
  return (await exec('gh', args, { timeout: 30_000 })).stdout.trim()
}

const viewState = (url: string) => runGh(['pr', 'view', url, '--json', 'state', '--jq', '.state'])
const mergeTicket = (ticket: TicketMerge) => mergeSandboxTicket(ticket, args => {
  if (args[0] === 'pr' && args[1] === 'merge' && getControl('paused') === '1') {
    throw new Error('Worker is gepauzeerd; merge uitgesteld.')
  }
  return runGh(args)
})

// Kijkt op GitHub of de PR's van tickets in Review zijn gemerged. Geeft de PR's terug waarop nog gewacht wordt.
export async function syncPullRequests(
  view: (url: string) => Promise<string> = viewState,
  merge: ((ticket: TicketMerge) => Promise<boolean>) | null = null,
) {
  const rows = db.prepare(`SELECT r.id, r.ticket_index, r.pr_url, r.result, r.verified_sha, b.project_id, g.repo FROM ticket_runs r JOIN builds b ON b.id = r.build_id
    LEFT JOIN github_builds g ON g.build_id = r.build_id
    WHERE r.status = 'review' AND r.pr_url IS NOT NULL ORDER BY b.rowid, r.ticket_index`).all()
  const waiting: { ticket: number; url: string }[] = []
  for (const row of rows) {
    const url = String(row.pr_url)
    const number = Number(row.ticket_index) + 1
    let next: ReturnType<typeof statusForPullRequest> = null
    try {
      const state = await view(url)
      next = statusForPullRequest(state)
      if (state === 'OPEN' && merge && typeof row.repo === 'string' && typeof row.verified_sha === 'string') {
        if (await merge({ url, repo: row.repo, ticket: number, sha: row.verified_sha })) {
          // Alleen de door GitHub bevestigde status mag de wachtrij vrijgeven.
          next = statusForPullRequest(await view(url))
        }
      }
    } catch { /* Bij een GitHub-fout niets vrijgeven; de volgende poll controleert opnieuw. */ }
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

export const syncWorkerPullRequests = (paused: boolean) => syncPullRequests(viewState, paused ? null : mergeTicket)
