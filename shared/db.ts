import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const path = resolve(process.env.NIGHT_SHIFT_DB ?? '.night-shift/project.sqlite')
mkdirSync(dirname(path), { recursive: true })
export const db = new DatabaseSync(path)
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, messages TEXT NOT NULL DEFAULT '[]',
    brief TEXT, revision INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS builds (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE REFERENCES projects(id),
    brief TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    tickets TEXT, error TEXT
  );
  CREATE TABLE IF NOT EXISTS github_builds (
    build_id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, repo TEXT, pr TEXT
  );
  CREATE TABLE IF NOT EXISTS ticket_runs (
    id TEXT PRIMARY KEY, build_id TEXT NOT NULL, ticket_index INTEGER NOT NULL,
    status TEXT NOT NULL, workspace TEXT, result TEXT,
    UNIQUE (build_id, ticket_index)
  );
  CREATE TABLE IF NOT EXISTS worker_control (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    detail TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`)

// Oudere databases krijgen de kolommen voor de modelladder erbij: alle pogingen en de stap die het ticket oploste.
const runColumns = db.prepare('PRAGMA table_info(ticket_runs)').all().map(column => String(column.name))
if (!runColumns.includes('attempts')) db.exec('ALTER TABLE ticket_runs ADD COLUMN attempts TEXT')
if (!runColumns.includes('solved_step')) db.exec('ALTER TABLE ticket_runs ADD COLUMN solved_step INTEGER')
if (!runColumns.includes('pr_url')) db.exec('ALTER TABLE ticket_runs ADD COLUMN pr_url TEXT')
if (!runColumns.includes('verified_sha')) db.exec('ALTER TABLE ticket_runs ADD COLUMN verified_sha TEXT')

// De worker meldt zich elke paar seconden. Het dashboard toont of hij draait en of hij gepauzeerd is.
function workerStatus() {
  const value = (key: string) => db.prepare('SELECT value FROM worker_control WHERE key = ?').get(key)?.value as string | undefined
  const alive = Number(value('alive') ?? 0)
  return { paused: value('paused') === '1', online: Date.now() - alive < 10_000 }
}

export function project(id: string) {
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id)
  if (!row) return null
  const build = db.prepare('SELECT * FROM builds WHERE project_id = ?').get(id)
  return {
    ...row,
    messages: JSON.parse(String(row.messages)),
    build: build ? {
      ...build,
      tickets: build.tickets ? JSON.parse(String(build.tickets)) : [],
      github: db.prepare('SELECT * FROM github_builds WHERE build_id = ?').get(build.id) ?? null,
      runs: db.prepare('SELECT * FROM ticket_runs WHERE build_id = ?').all(build.id),
    } : null,
    events: db.prepare('SELECT * FROM events WHERE project_id = ? ORDER BY id DESC').all(id),
    worker: workerStatus(),
  }
}

export function transaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function log(id: string, detail: string) {
  db.prepare('INSERT INTO events (project_id, detail) VALUES (?, ?)').run(id, detail)
}
