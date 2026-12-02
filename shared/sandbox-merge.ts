export type TicketMerge = { url: string; repo: string; ticket: number; sha: string }

const sandboxRepo = /^[a-z\d][a-z\d-]*\/nightshift-sandbox-[a-z\d][a-z\d-]*$/i
const commitSha = /^[a-f\d]{40}$/
const pullNumber = /^[1-9]\d*$/

// Alleen een expliciet gekozen testrepo. Geen willekeurige URL's, repo's of branches.
export function isSandboxRepo(repo: string, allowed = process.env.NIGHTSHIFT_SANDBOX_REPO) {
  return repo === allowed && sandboxRepo.test(repo)
}

export function sandboxMergeTarget(ticket: TicketMerge, allowed?: string) {
  if (!isSandboxRepo(ticket.repo, allowed) || !commitSha.test(ticket.sha) || !Number.isSafeInteger(ticket.ticket) || ticket.ticket < 1) return
  const prefix = 'https://github.com/' + ticket.repo + '/pull/'
  if (!ticket.url.startsWith(prefix)) return
  const pr = ticket.url.slice(prefix.length)
  if (!pullNumber.test(pr)) return
  return { repo: ticket.repo, pr, branch: 'nightshift/ticket-' + ticket.ticket, sha: ticket.sha }
}

type RunGh = (args: string[]) => Promise<string>

export async function mergeSandboxTicket(ticket: TicketMerge, gh: RunGh, allowed?: string) {
  const target = sandboxMergeTarget(ticket, allowed)
  if (!target) return false
  const repo = JSON.parse(await gh(['repo', 'view', target.repo, '--json', 'nameWithOwner,isPrivate,isFork']))
  if (repo?.nameWithOwner !== target.repo || repo.isPrivate !== true || repo.isFork !== false) return false
  const select = ['--repo', target.repo]
  const pr = JSON.parse(await gh(['pr', 'view', target.pr, ...select, '--json',
    'state,isDraft,isCrossRepository,mergeStateStatus,baseRefName,headRefName,headRefOid']))
  if (pr?.state !== 'OPEN' || pr.isDraft !== false || pr.isCrossRepository !== false ||
    pr.mergeStateStatus !== 'CLEAN' || pr.baseRefName !== 'master' || pr.headRefName !== target.branch ||
    pr.headRefOid !== target.sha) return false

  // GitHub verifieert de SHA ook op het moment van mergen. Geen admin-override of ongecontroleerde auto-merge.
  await gh(['pr', 'merge', target.pr, ...select, '--squash', '--match-head-commit', target.sha])
  return true
}
