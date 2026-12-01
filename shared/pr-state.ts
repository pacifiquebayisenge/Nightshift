// Wat een PR-status voor het ticket betekent. Open PR's laten het ticket in Review staan.
export function statusForPullRequest(state: string): 'done' | 'needs-human' | null {
  if (state === 'MERGED') return 'done'
  if (state === 'CLOSED') return 'needs-human'
  return null
}
