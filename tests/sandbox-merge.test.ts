import { describe, expect, it, vi } from 'vitest'
import { mergeSandboxTicket, sandboxMergeTarget } from '../shared/sandbox-merge.ts'

const repo = 'tester/nightshift-sandbox-todo'
const sha = 'a'.repeat(40)
const ticket = { repo, sha, url: 'https://github.com/' + repo + '/pull/9', ticket: 2 }
const repository = { nameWithOwner: repo, isPrivate: true, isFork: false }
const pull = { state: 'OPEN', isDraft: false, isCrossRepository: false, mergeStateStatus: 'CLEAN',
  baseRefName: 'master', headRefName: 'nightshift/ticket-2', headRefOid: sha }

describe('sandbox merge', () => {
  it('refuses other destinations and unsafe URLs even before running gh', async () => {
    const gh = vi.fn()
    for (const other of [{ ...ticket, url: ticket.url + '?x=y' }, { ...ticket, sha: 'HEAD' },
      { ...ticket, url: ticket.url.replace('github.com', 'other.example') },
      { ...ticket, repo: 'tester/Nightshift' }, { ...ticket, ticket: 0 }]) {
      expect(await mergeSandboxTicket(other, gh, repo)).toBe(false)
    }
    expect(sandboxMergeTarget({ ...ticket, repo: 'tester/Nightshift' }, 'tester/Nightshift')).toBeUndefined()
    expect(await mergeSandboxTicket(ticket, gh, 'tester/nightshift-sandbox-other')).toBe(false)
    expect(gh).not.toHaveBeenCalled()
  })

  it('pins the verified SHA and does not override GitHub protections', async () => {
    const gh = vi.fn().mockResolvedValueOnce(JSON.stringify(repository)).mockResolvedValueOnce(JSON.stringify(pull)).mockResolvedValueOnce('')
    expect(await mergeSandboxTicket(ticket, gh, repo)).toBe(true)
    expect(gh.mock.calls[2]).toEqual([['pr', 'merge', '9', '--repo', repo, '--squash', '--match-head-commit', sha]])
  })

  it.each([{ isPrivate: false }, { isFork: true }])('refuses repository changes: %j', async patch => {
    const gh = vi.fn().mockResolvedValueOnce(JSON.stringify({ ...repository, ...patch }))
    expect(await mergeSandboxTicket(ticket, gh, repo)).toBe(false)
    expect(gh).toHaveBeenCalledTimes(1)
  })

  it.each([{ isDraft: true }, { isCrossRepository: true }, { mergeStateStatus: 'BEHIND' },
    { mergeStateStatus: 'BLOCKED' }, { mergeStateStatus: 'DIRTY' }, { baseRefName: 'main' },
    { headRefName: 'nightshift/ticket-1' }, { headRefOid: 'b'.repeat(40) }, { state: 'CLOSED' }])(
    'does not merge when the remote no longer matches: %j', async patch => {
      const gh = vi.fn().mockResolvedValueOnce(JSON.stringify(repository)).mockResolvedValueOnce(JSON.stringify({ ...pull, ...patch }))
      expect(await mergeSandboxTicket(ticket, gh, repo)).toBe(false)
      expect(gh).toHaveBeenCalledTimes(2)
    },
  )
})
