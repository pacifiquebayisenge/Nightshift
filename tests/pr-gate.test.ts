import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'nightshift-pr-gate-'))
const url = 'https://github.com/tester/nightshift-sandbox-todo/pull/1'
const sha = 'a'.repeat(40)
let database: typeof import('../shared/db.ts').db
let syncPullRequests: typeof import('../shared/pr-gate.ts').syncPullRequests
let executeTicket: typeof import('../shared/developer.ts').executeTicket
beforeAll(async () => {
  vi.stubEnv('NIGHT_SHIFT_DB', join(dir, 'project.sqlite'))
  database = (await import('../shared/db.ts')).db
  syncPullRequests = (await import('../shared/pr-gate.ts')).syncPullRequests
  executeTicket = (await import('../shared/developer.ts')).executeTicket
})
afterAll(() => {
  database?.close()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  database.exec("DELETE FROM events; DELETE FROM ticket_runs; DELETE FROM github_builds; DELETE FROM builds; DELETE FROM projects;")
  database.exec("INSERT INTO projects(id,title) VALUES ('p','Sandbox'); INSERT INTO builds(id,project_id,brief,status,tickets) VALUES ('b','p','brief','planned','[]');")
  database.exec("INSERT INTO github_builds(build_id,name,description,repo) VALUES ('b','nightshift-sandbox-todo','','tester/nightshift-sandbox-todo');")
  database.prepare("INSERT INTO ticket_runs(id,build_id,ticket_index,status,pr_url,verified_sha) VALUES ('t1','b',0,'review',?,?),('t2','b',1,'queued',NULL,NULL)").run(url, sha)
})
const status = (id: string) => database.prepare('SELECT status FROM ticket_runs WHERE id = ?').get(id)?.status

it('advances only after GitHub confirms the merge, even when the merge call returned success', async () => {
  const view = vi.fn().mockResolvedValueOnce('OPEN').mockResolvedValueOnce('OPEN').mockResolvedValueOnce('MERGED')
  const merge = vi.fn().mockResolvedValue(true)
  expect(await syncPullRequests(view, merge)).toEqual([{ url, ticket: 1 }])
  expect(status('t1')).toBe('review')
  expect(await executeTicket()).toBe(false)
  expect(await syncPullRequests(view, merge)).toEqual([])
  expect(merge).toHaveBeenCalledExactlyOnceWith({ url, sha, repo: 'tester/nightshift-sandbox-todo', ticket: 1 })
  expect(status('t1')).toBe('done')
  expect(status('t2')).toBe('queued')
})

it('preserves the manual gate by default and after a PR is closed without merge', async () => {
  expect(await syncPullRequests(async () => 'OPEN')).toHaveLength(1)
  expect(await executeTicket()).toBe(false)
  expect(await syncPullRequests(async () => 'CLOSED')).toEqual([])
  expect(status('t1')).toBe('needs-human')
  expect(await executeTicket()).toBe(false)
  expect(status('t2')).toBe('queued')
})

it('never offers an older, unverified ticket to the automatic merge helper', async () => {
  database.exec("UPDATE ticket_runs SET verified_sha = NULL WHERE id = 't1'")
  const merge = vi.fn()
  expect(await syncPullRequests(async () => 'OPEN', merge)).toHaveLength(1)
  expect(merge).not.toHaveBeenCalled()
})
