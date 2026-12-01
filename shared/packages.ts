import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { availablePackages, packageJson } from './build-config.ts'

const exec = promisify(execFile)

// Extra npm-pakketten van een project, naam → exacte versie. De basispakketten van Night Shift staan er niet in.
export type Extra = Record<string, string>
export type Lookup = (name: string) => Promise<{ version: string; created: string; deprecated?: string } | null>

const base = new Set([...Object.keys(packageJson.dependencies), ...Object.keys(packageJson.devDependencies)])
export const minimumAgeDays = 30
const validName = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/

// De extra pakketten staan in de package.json van het project zelf. Zo reizen ze mee met de branch en de PR.
export async function readExtra(workspace: string): Promise<Extra> {
  const path = join(workspace, 'package.json')
  if (!existsSync(path)) return {}
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { dependencies?: Extra; devDependencies?: Extra }
    const extra: Extra = {}
    for (const [name, version] of Object.entries({ ...parsed.devDependencies, ...parsed.dependencies })) {
      if (!base.has(name) && typeof version === 'string') extra[name] = version
    }
    return extra
  } catch { return {} }
}

export const packageJsonFor = (extra: Extra) =>
  JSON.stringify({ ...packageJson, dependencies: { ...packageJson.dependencies, ...extra } }, null, 2)

export const imageFor = (packageText: string) => 'nightshift-nuxt:' + createHash('sha256').update(packageText.trim()).digest('hex').slice(0, 12)
export const availableFor = (extra: Extra) => [...availablePackages, ...Object.keys(extra)]

export async function npmLookup(name: string) {
  try {
    const { stdout } = await exec('npm', ['view', name, 'version', 'time.created', 'deprecated', '--json'], { timeout: 30_000 })
    const data = JSON.parse(stdout) as { version?: string; 'time.created'?: string; deprecated?: string }
    return data.version && data['time.created'] ? { version: data.version, created: data['time.created'], deprecated: data.deprecated } : null
  } catch { return null }
}

// Controleert de pakketten die het model vraagt en pint de nieuwste versie. Onbekende, hele nieuwe of verouderde pakketten worden geweigerd.
export async function resolveExtra(requested: { name: string }[], extra: Extra, lookup: Lookup = npmLookup, now = Date.now()) {
  const added: Extra = {}
  const problems: string[] = []
  for (const { name } of requested) {
    if (!validName.test(name)) { problems.push(name + ' is geen geldige pakketnaam.'); continue }
    if (base.has(name) || extra[name] || added[name]) continue
    const found = await lookup(name)
    if (!found) problems.push(name + ' bestaat niet op npm.')
    else if (found.deprecated) problems.push(name + ' is verouderd (deprecated). Kies een ander pakket of schrijf het zelf.')
    else if (now - Date.parse(found.created) < minimumAgeDays * 86_400_000) problems.push(name + ' is jonger dan ' + minimumAgeDays + ' dagen en wordt niet vertrouwd.')
    else added[name] = found.version
  }
  return { added, problems }
}
