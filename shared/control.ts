import { db } from './db.ts'

// Kleine sleutel-waardeopslag waarmee het dashboard de worker bestuurt: paused, abort en alive.
export function getControl(key: string) {
  return db.prepare('SELECT value FROM worker_control WHERE key = ?').get(key)?.value as string | undefined
}

export function setControl(key: string, value: string) {
  db.prepare('INSERT INTO worker_control (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value)
}
