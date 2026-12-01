import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { precheck } from '../shared/build-checks.ts'
import { statusForPullRequest } from '../shared/pr-state.ts'

async function project(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'ns-'))
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), text)
  }
  return root
}
const plan = (...paths: string[]) => paths.map(path => ({ path, purpose: '', exports: [] }))

describe('export-controle', () => {
  it('wijst het bestand aan dat niets exporteert, niet de importeur', async () => {
    const root = await project({
      'app/composables/useTask.ts': 'function useTask() { return 1 }\n',
      'app/pages/index.vue': '<template><main /></template>\n<script setup lang="ts">\nimport { useTask } from \'../composables/useTask\'\nuseTask()\n</script>\n',
    })
    const problems = await precheck(root, plan('app/pages/index.vue'), plan('app/composables/useTask.ts', 'app/pages/index.vue'))
    expect(problems.map(problem => problem.path)).toEqual(['app/composables/useTask.ts'])
    expect(problems[0]!.message).toContain('moet useTask exporteren')
  })
  it('accepteert export default en export type { }', async () => {
    const root = await project({
      'app/types.ts': 'interface A { a: 1 }\nexport type { A }\n',
      'app/composables/c.ts': 'export default function c() {}\n',
      'app/use.ts': "import { A } from './types'\nimport { default as c } from './composables/c'\nexport const x: A | typeof c | null = null\n",
    })
    expect(await precheck(root, plan('app/use.ts'), plan('app/use.ts', 'app/types.ts', 'app/composables/c.ts'))).toEqual([])
  })
  it('blijft de importeur wijzen bij verkeerde namen', async () => {
    const root = await project({
      'app/a.ts': 'export const one = 1\n',
      'app/b.ts': "import { two } from './a'\nexport const t = two\n",
    })
    const problems = await precheck(root, plan('app/b.ts'), plan('app/a.ts', 'app/b.ts'))
    expect(problems).toHaveLength(1)
    expect(problems[0]!.path).toBe('app/b.ts')
    expect(problems[0]!.message).toContain('one')
  })
})

describe('PR-status', () => {
  it('vertaalt GitHub-statussen naar tickets', () => {
    expect(statusForPullRequest('MERGED')).toBe('done')
    expect(statusForPullRequest('CLOSED')).toBe('needs-human')
    expect(statusForPullRequest('OPEN')).toBeNull()
  })
})

describe('hervatten na herstart', () => {
  it('zet mislukte en ontbrekende tickets in volgorde terug in de wachtrij', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { resumeQueue } = await import('../shared/resume.ts')
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE builds (id TEXT, project_id TEXT, status TEXT, tickets TEXT);
      CREATE TABLE github_builds (build_id TEXT);
      CREATE TABLE ticket_runs (id TEXT PRIMARY KEY, build_id TEXT, ticket_index INTEGER, status TEXT, UNIQUE (build_id, ticket_index));
      INSERT INTO builds VALUES ('b', 'p', 'planned', '[{},{},{},{}]'); INSERT INTO github_builds VALUES ('b');
      INSERT INTO ticket_runs VALUES ('1', 'b', 0, 'done'), ('2', 'b', 1, 'needs-human'), ('3', 'b', 2, 'failed');`)
    const notes: string[] = []
    const queued = resumeQueue(db, (_project, message) => notes.push(message))
    expect(queued[0]!.tickets).toEqual([2, 3, 4])
    expect(db.prepare("SELECT ticket_index FROM ticket_runs WHERE status = 'queued' ORDER BY ticket_index").all().map(row => row.ticket_index)).toEqual([1, 2, 3])
    expect(notes[0]).toContain('ticket 2')
    expect(resumeQueue(db, () => {})).toEqual([])
  })
})

describe('toegestane bestandstypes', () => {
  it('staat meer dan .ts, .vue en .css toe', async () => {
    const { allowed } = await import('../shared/build-config.ts')
    for (const path of ['app/styles/main.scss', 'app/data/tasks.json', 'app/assets/logo.svg', 'server/api/tasks.get.ts', 'public/favicon.svg', 'app/pages/[id].vue', 'nuxt.config.ts', 'app.config.ts', 'shared/types.ts', 'app/layouts/default.vue', 'app/middleware/auth.ts'])
      expect(allowed(path), path).toBe(true)
    for (const path of ['server/api/x.vue', 'public/run.ts', 'package.json', 'tsconfig.json', 'src/nuxt.config.ts', 'app/x.exe', '../app/x.ts', 'node_modules/a.ts'])
      expect(allowed(path), path).toBe(false)
  })
})

describe('nuxt.config.ts', () => {
  it('behoudt poort 3000 en verbiedt modules', async () => {
    const good = await project({ 'nuxt.config.ts': "export default defineNuxtConfig({ devServer: { host: 'localhost', port: 3000 } })\n" })
    expect(await precheck(good, plan('nuxt.config.ts'), plan('nuxt.config.ts'))).toEqual([])
    const noPort = await project({ 'nuxt.config.ts': 'export default defineNuxtConfig({})\n' })
    expect((await precheck(noPort, plan('nuxt.config.ts'), plan('nuxt.config.ts')))[0]!.message).toContain('3000')
    const modules = await project({ 'nuxt.config.ts': "export default defineNuxtConfig({ modules: ['@vueuse/nuxt'], devServer: { port: 3000 } })\n" })
    expect((await precheck(modules, plan('nuxt.config.ts'), plan('nuxt.config.ts')))[0]!.message).toContain('modules')
  })
})

describe('lege bestanden', () => {
  it('markeert een bijna leeg bestand als probleem', async () => {
    const root = await project({ 'shared/types.ts': '\n' })
    const problems = await precheck(root, plan('shared/types.ts'), plan('shared/types.ts'))
    expect(problems[0]!.message).toContain('leeg')
  })
})

describe('extra pakketten', () => {
  it('pint versies en weigert onbekende, nieuwe en verouderde pakketten', async () => {
    const { resolveExtra } = await import('../shared/packages.ts')
    const now = Date.parse('2026-12-01')
    const lookup = async (name: string) => ({
      dayjs: { version: '1.11.19', created: '2019-01-01T00:00:00Z' },
      '@vueuse/nuxt': { version: '14.0.0', created: '2022-01-01T00:00:00Z' },
      fresh: { version: '1.0.0', created: '2026-11-25T00:00:00Z' },
      old: { version: '1.0.0', created: '2015-01-01T00:00:00Z', deprecated: 'gebruik iets anders' },
    } as Record<string, { version: string; created: string; deprecated?: string }>)[name] ?? null
    const result = await resolveExtra([{ name: 'dayjs' }, { name: '@vueuse/nuxt' }, { name: 'zod' }, { name: 'pinia' }, { name: 'fresh' }, { name: 'old' }, { name: 'bestaat-niet' }, { name: 'Bad Name' }], {}, lookup, now)
    expect(result.added).toEqual({ dayjs: '1.11.19', '@vueuse/nuxt': '14.0.0' })
    expect(result.problems).toHaveLength(4)
  })
  it('leest extra pakketten uit package.json en laat ze toe in imports en modules', async () => {
    const { packageJsonFor, readExtra } = await import('../shared/packages.ts')
    const root = await project({
      'package.json': packageJsonFor({ dayjs: '1.11.19', '@vueuse/nuxt': '14.0.0' }),
      'nuxt.config.ts': "export default defineNuxtConfig({ modules: ['@vueuse/nuxt'], devServer: { host: 'localhost', port: 3000 } })\n",
      'app/store.ts': "import dayjs from 'dayjs'\nexport const useA = dayjs\n",
    })
    expect(await readExtra(root)).toEqual({ dayjs: '1.11.19', '@vueuse/nuxt': '14.0.0' })
    expect(await precheck(root, plan('nuxt.config.ts', 'app/store.ts'), plan('nuxt.config.ts', 'app/store.ts'))).toEqual([])
    const bare = await project({ 'app/store.ts': "import dayjs from 'dayjs'\nexport const useA = dayjs\n" })
    expect((await precheck(bare, plan('app/store.ts'), plan('app/store.ts')))[0]!.message).toContain('extra pakket')
  })
})

describe('Pinia als basis', () => {
  it('voegt de module toe aan een bestaande nuxt.config.ts', async () => {
    const { withPinia } = await import('../shared/github-build.ts')
    expect(withPinia("export default defineNuxtConfig({\n  devServer: { port: 3000 },\n})\n")).toContain("modules: ['@pinia/nuxt']")
    expect(withPinia("export default defineNuxtConfig({ modules: ['x'] })")).toContain("modules: ['@pinia/nuxt', 'x']")
    const done = "export default defineNuxtConfig({ modules: ['@pinia/nuxt'] })"
    expect(withPinia(done)).toBe(done)
  })
})

describe('zelf-imports', () => {
  it('verwijdert imports van het bestand zelf en laat de rest staan', async () => {
    const { stripSelfImports } = await import('../shared/build-checks.ts')
    const source = "import { defineStore } from 'pinia'\nimport { useTasksStore } from '../stores/tasks'\nimport { other } from './other'\nexport const x = 1\n"
    expect(stripSelfImports('app/stores/tasks.ts', source)).toBe("import { defineStore } from 'pinia'\nimport { other } from './other'\nexport const x = 1\n")
    expect(stripSelfImports('app/stores/tasks.ts', "import { a } from '~/stores/tasks.ts'\nexport const b = 1\n")).toBe('export const b = 1\n')
  })

  it('herkent een zelf-import met één map te veel', async () => {
    const { stripSelfImports } = await import('../shared/build-checks.ts')
    expect(stripSelfImports('app/stores/tasks.ts', "import { useTasksStore } from '../../stores/tasks'\nexport const x = 1\n")).toBe('export const x = 1\n')
    expect(stripSelfImports('app/stores/tasks.ts', "import { a } from '../composables/tasks'\nexport const x = 1\n")).toContain('composables/tasks')
  })
})

describe('antwoorden opschonen', () => {
  it('haalt een bestandsnaam vóór een codeblok weg en neemt alleen het eerste blok', async () => {
    const { cleanGenerated } = await import('../shared/build-checks.ts')
    const raw = 'app/stores/tasks.ts\n```typescript\nimport { defineStore } from "pinia"\nexport const useTasksStore = defineStore("tasks", {})\n```\n\napp/pages/tasks.vue\n```vue\n<template><div /></template>\n```'
    expect(cleanGenerated(raw)).toBe('import { defineStore } from "pinia"\nexport const useTasksStore = defineStore("tasks", {})')
    expect(cleanGenerated('```ts\nexport const a = 1\n```')).toBe('export const a = 1')
  })
})

describe('kopie-detectie', () => {
  it('meldt een bestand dat dezelfde inhoud heeft als een eerder gepland bestand', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { precheck } = await import('../shared/build-checks.ts')
    const dir = await mkdtemp(join(tmpdir(), 'dup-'))
    await mkdir(join(dir, 'app/stores'), { recursive: true })
    await mkdir(join(dir, 'shared'), { recursive: true })
    const code = "export const useTasksStore = defineStore('tasks', () => { const tasks = ref([]); return { tasks } })\n"
    await writeFile(join(dir, 'app/stores/tasks.ts'), "import { defineStore } from 'pinia'\n" + code)
    await writeFile(join(dir, 'shared/types.ts'), code)
    const planned = [{ path: 'app/stores/tasks.ts', purpose: 'store', exports: [] }, { path: 'shared/types.ts', purpose: 'types', exports: [] }]
    const problems = await precheck(dir, planned, planned)
    expect(problems.map(problem => problem.message).join('\n')).toContain('shared/types.ts: heeft precies dezelfde inhoud als app/stores/tasks.ts')
  })
})

describe('diff per bestand', () => {
  it('geeft alleen het deel van het gevraagde bestand', async () => {
    const { diffFor } = await import('../shared/github-build.ts')
    const diff = 'diff --git a/shared/types.ts b/shared/types.ts\n+export interface Task {}\ndiff --git a/app/stores/tasks.ts b/app/stores/tasks.ts\n+export const useTasksStore = 1\n'
    expect(diffFor(diff, 'app/stores/tasks.ts')).toContain('useTasksStore')
    expect(diffFor(diff, 'app/stores/tasks.ts')).not.toContain('interface Task')
    expect(diffFor(diff, 'app/pages/x.vue')).toBe('')
  })
})

describe('ticketkwaliteit', () => {
  it('herstelt paden en sorteert bestanden op laag', async () => {
    const { normalizeTicket, normalizePath } = await import('../shared/ticket-quality.ts')
    expect(normalizePath('store/tasks.ts')).toBe('app/stores/tasks.ts')
    expect(normalizePath('pages/tasks.vue')).toBe('app/pages/tasks.vue')
    const ticket = normalizeTicket({ title: 'Opslag in store/tasks.ts', criteria: ['De store in store/tasks.ts bestaat'], files: [
      { path: 'pages/tasks.vue', purpose: 'p' }, { path: 'store/tasks.ts', purpose: 's' }, { path: 'shared/types.ts', purpose: 't' }] })
    expect(ticket.files!.map(file => file.path)).toEqual(['shared/types.ts', 'app/stores/tasks.ts', 'app/pages/tasks.vue'])
    expect(ticket.title).toContain('app/stores/tasks.ts')
  })
  it('keurt grote, vage en gemengde tickets af en laat een goed ticket door', async () => {
    const { lintTicket } = await import('../shared/ticket-quality.ts')
    const bad = lintTicket({ title: 'Basisopzet', criteria: ['De pagina laadt zonder crashen of foutmeldingen', 'Opslag in de lokale omgeving'], files: [
      { path: 'app/pages/tasks.vue', purpose: 'p' }, { path: 'app/stores/tasks.ts', purpose: 's' }] })
    expect(bad.join('\n')).toMatch(/pagina en een store/)
    expect(bad.join('\n')).toMatch(/crashen|foutmeld/)
    expect(bad.join('\n')).toMatch(/localStorage/)
    const good = lintTicket({ title: 'Taken-store met localStorage', criteria: ['useTasksStore().add(title, deadline) voegt een taak met id, title en deadline toe', 'load() leest de taken uit localStorage onder de sleutel "tasks" in onMounted'],
      files: [{ path: 'shared/types.ts', purpose: 'Task-type' }, { path: 'app/stores/tasks.ts', purpose: 'Store', exports: ['useTasksStore'] }] })
    expect(good).toEqual([])
  })
})

describe('exportcontract', () => {
  it('geeft echte exports en relatieve importpaden', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { exportContract, exportNames } = await import('../shared/build-checks.ts')
    expect(exportNames('a.ts', 'export interface Task {}\nexport const useX = 1\nexport { a as b }')).toEqual(['Task', 'useX', 'b'])
    const dir = await mkdtemp(join(tmpdir(), 'contract-'))
    await mkdir(join(dir, 'app/stores'), { recursive: true })
    await mkdir(join(dir, 'shared'), { recursive: true })
    await writeFile(join(dir, 'shared/types.ts'), 'export interface Task { id: string }\n')
    const plan = [{ path: 'shared/types.ts', purpose: 'types', exports: ['Task'] }, { path: 'app/stores/tasks.ts', purpose: 'store', exports: ['useTasksStore'] }, { path: 'app/pages/tasks.vue', purpose: 'pagina', exports: [] }]
    const text = await exportContract(dir, 'app/pages/tasks.vue', plan)
    expect(text).toContain("{ Task } from '../../shared/types'")
    expect(text).toContain("{ useTasksStore } from '../stores/tasks' (nog te schrijven)")
  })
})

describe('minimum aantal tickets', () => {
  it('eist meer tickets bij een brief met veel eisen', async () => {
    const { lintAll, minimumTickets } = await import('../shared/ticket-quality.ts')
    const brief = '## Acceptatiecriteria\n' + Array.from({ length: 9 }, (_, index) => '- eis ' + index).join('\n')
    expect(minimumTickets(brief)).toBe(3)
    const one = [{ title: 'Alles', criteria: ['a'], files: [{ path: 'app/stores/a.ts', purpose: 'x' }] }]
    expect(lintAll(one, brief)[0]).toMatch(/Te weinig tickets/)
    expect(lintAll(one, '- één eis')).toEqual([])
  })
})

describe('briefkwaliteit', () => {
  it('keurt de vage brief van het todo-project af en laat een uitgewerkte brief door', async () => {
    const { lintBrief, composeBrief } = await import('../shared/brief.ts')
    const vague = lintBrief({ goal: 'Bied functionaliteit toe om deadlines toe te voegen aan taken.', dataModel: [], screens: [],
      flows: ['App start -> Popup tonen als er verlopen taken zijn'], rules: [],
      criteria: ['Taken met een verlopen deadline worden visueel omringd door een pastel rood frame.'], outOfScope: [] })
    const text = vague.join('\n')
    expect(text).toMatch(/gegevensmodel/i)
    expect(text).toMatch(/schermen/i)
    expect(text).toMatch(/pijlenketen/)
    expect(text).toMatch(/Vage formulering/)
    const good = {
      goal: 'Een takenlijst waarin elke taak een deadline heeft en verlopen taken rood zijn.',
      dataModel: ['Task: id (string), title (string, 1-80 tekens), deadline (ISO-datum), done (boolean)'],
      screens: ['/ : lijst met taken, knop "Nieuwe taak" en formulier met titel en deadline'],
      flows: ['De gebruiker vult "Boodschappen" en een datum in de toekomst in en klikt "Toevoegen"; de taak staat bovenaan de lijst.'],
      rules: ['Taken staan in localStorage onder de sleutel "tasks"; een taak is verlopen als deadline < nu.', 'Een datum in het verleden geeft de foutmelding "Kies een datum in de toekomst".'],
      criteria: ['Bij een datum in het verleden verschijnt "Kies een datum in de toekomst" en wordt de taak niet toegevoegd.', 'Een verlopen taak heeft de CSS-klasse "overdue" met achtergrond #ffd6d6.', 'Bij het openen met een verlopen taak toont de popup "😢 Je hebt 1 gemiste deadline".', 'De knop "Sluiten" sluit de popup en toont de lijst.'],
      outOfScope: ['Gebruikersaccounts en synchronisatie'],
    }
    expect(lintBrief(good)).toEqual([])
    expect(composeBrief(good)).toContain('## Gegevensmodel')
  })
})

describe('tests die types als waarde gebruiken', () => {
  it('keurt expect(data.Task).toBeDefined() af, maar laat gedragstests door', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { precheck } = await import('../shared/build-checks.ts')
    const dir = await mkdtemp(join(tmpdir(), 'typetest-'))
    await mkdir(join(dir, 'shared'), { recursive: true })
    await mkdir(join(dir, 'lib'), { recursive: true })
    await mkdir(join(dir, 'tests'), { recursive: true })
    await writeFile(join(dir, 'shared/types.ts'), 'export interface Task { id: string; title: string }\n')
    await writeFile(join(dir, 'lib/storage.ts'), "import type { Task } from '../shared/types'\nexport function loadTasks(): Task[] { return [] }\n")
    const planned = [{ path: 'tests/ticket-1.test.ts', purpose: 't', exports: [] }]
    await writeFile(join(dir, 'tests/ticket-1.test.ts'), "it('x', async () => {\n  const data = await import('../shared/types')\n  expect(data.Task).toBeDefined()\n})\n")
    const bad = await precheck(dir, planned, planned)
    expect(bad.map(problem => problem.message).join('\n')).toContain('"Task" is een TypeScript-type uit shared/types.ts')
    await writeFile(join(dir, 'tests/ticket-1.test.ts'), "import { loadTasks } from '../lib/storage'\nit('geeft een lege lijst', () => { expect(loadTasks()).toEqual([]) })\n")
    expect(await precheck(dir, planned, planned)).toEqual([])
  })
  it('keurt een ticket met alleen types af', async () => {
    const { lintTicket } = await import('../shared/ticket-quality.ts')
    const problems = lintTicket({ title: 'Types', criteria: ['Task heeft id, title en deadline'], files: [{ path: 'shared/types.ts', purpose: 'Task-type' }] })
    expect(problems.join('\n')).toMatch(/alleen types/)
  })
})

describe('import.meta en mocks in Vitest', () => {
  it('weigert import.meta.client in lib en vi.mockedModule in tests', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { precheck } = await import('../shared/build-checks.ts')
    const dir = await mkdtemp(join(tmpdir(), 'ns-'))
    await mkdir(join(dir, 'lib'), { recursive: true })
    await mkdir(join(dir, 'tests'), { recursive: true })
    await writeFile(join(dir, 'lib/storage.ts'), 'export function readTasks() {\n  if (import.meta.client) { return [] }\n}\n')
    await writeFile(join(dir, 'tests/a.test.ts'), "import { readTasks } from '../lib/storage'\nit('x', () => { Object.assign(vi.mockedModule, {}); expect(readTasks()).toEqual([]) })\n")
    const files = [{ path: 'lib/storage.ts', purpose: '', exports: ['readTasks'] }, { path: 'tests/a.test.ts', purpose: '', exports: [] }]
    const problems = await precheck(dir, files, files)
    expect(problems.map(problem => problem.path).sort()).toEqual(['lib/storage.ts', 'tests/a.test.ts'])
  })
})

describe('fixTypeImports', () => {
  it('zet type voor een geïmporteerd type (TS1484)', async () => {
    const { mkdtemp, mkdir, writeFile, readFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { fixTypeImports } = await import('../shared/build-checks.ts')
    const dir = await mkdtemp(join(tmpdir(), 'ns-'))
    await mkdir(join(dir, 'lib'), { recursive: true })
    await writeFile(join(dir, 'lib/storage.ts'), "import { Task, other } from '../shared/types'\nexport const x = 1\n")
    const changed = await fixTypeImports(dir, "lib/storage.ts(1,10): error TS1484: 'Task' is a type and must be imported using a type-only import when 'verbatimModuleSyntax' is enabled.")
    expect(changed).toEqual(['lib/storage.ts'])
    expect(await readFile(join(dir, 'lib/storage.ts'), 'utf8')).toContain("import { type Task, other } from '../shared/types'")
  })
})

describe('mocks in tests en typecontract', () => {
  it('staat het mocken van een afhankelijkheid toe, niet van de geteste module', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { precheck, exportContract } = await import('../shared/build-checks.ts')
    const dir = await mkdtemp(join(tmpdir(), 'ns-'))
    for (const folder of ['lib', 'app/stores', 'tests', 'shared']) await mkdir(join(dir, folder), { recursive: true })
    await writeFile(join(dir, 'lib/storage.ts'), 'export function readTasks() { return [] }\n')
    await writeFile(join(dir, 'shared/types.ts'), 'export interface SystemConfig {\n  lastOpenedAt: string | null\n}\n')
    await writeFile(join(dir, 'app/stores/todo.ts'), "export const useTodoStore = () => ({ tasks: [] as string[] })\n")
    const planned = [{ path: 'app/stores/todo.ts', purpose: '', exports: ['useTodoStore'] }, { path: 'tests/t.test.ts', purpose: '', exports: [] }]
    await writeFile(join(dir, 'tests/t.test.ts'), "import { useTodoStore } from '../app/stores/todo'\nvi.mock('../lib/storage', () => ({ readTasks: () => [] }))\nbeforeEach(() => { vi.clearAllMocks() })\nit('x', () => { expect(useTodoStore().tasks).toEqual([]) })\n")
    expect(await precheck(dir, [planned[1]!], planned)).toEqual([])
    await writeFile(join(dir, 'tests/t.test.ts'), "import { useTodoStore } from '../app/stores/todo'\nvi.mock('../app/stores/todo', () => ({}))\nit('x', () => { expect(useTodoStore().tasks).toEqual([]) })\n")
    expect((await precheck(dir, [planned[1]!], planned)).length).toBe(1)
    expect(await exportContract(dir, 'app/stores/todo.ts', planned)).toContain('lastOpenedAt: string | null')
  })
})

describe('mocks wissen', () => {
  it('weigert een test met mocks die nergens gewist worden', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { precheck } = await import('../shared/build-checks.ts')
    const dir = await mkdtemp(join(tmpdir(), 'ns-'))
    await mkdir(join(dir, 'lib'), { recursive: true })
    await mkdir(join(dir, 'tests'), { recursive: true })
    await writeFile(join(dir, 'lib/a.ts'), 'export function a() { return 1 }\n')
    const planned = [{ path: 'lib/a.ts', purpose: '', exports: ['a'] }, { path: 'tests/t.test.ts', purpose: '', exports: [] }]
    const body = "import { a } from '../lib/a'\nconst spy = vi.fn()\nit('x', () => { spy(); expect(spy).toHaveBeenCalled(); expect(a()).toBe(1) })\n"
    await writeFile(join(dir, 'tests/t.test.ts'), body)
    expect((await precheck(dir, [planned[1]!], planned)).length).toBe(1)
    await writeFile(join(dir, 'tests/t.test.ts'), "beforeEach(() => { vi.clearAllMocks() })\n" + body)
    expect(await precheck(dir, [planned[1]!], planned)).toEqual([])
  })
})

describe('selector als tekst in een test', () => {
  it('wijst toContain met een CSS-selector op html() of text() af en laat find().exists() toe', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'ns-'))
    await mkdir(join(dir, 'lib'), { recursive: true })
    await mkdir(join(dir, 'tests'), { recursive: true })
    await writeFile(join(dir, 'lib/a.ts'), 'export function a() { return 1 }\n')
    const planned = [{ path: 'lib/a.ts', purpose: '', exports: ['a'] }, { path: 'tests/t.test.ts', purpose: '', exports: [] }]
    const bad = "import { a } from '../lib/a'\nit('x', () => { const html = String(a()); expect(html).toContain('input[type=\"datetime-local\"]'); expect(a().toString()).toBe(1); html.toString() })\n"
    await writeFile(join(dir, 'tests/t.test.ts'), "const wrapper = { html: () => '' }\nit('x', () => { expect(wrapper.html()).toContain('input[type=\"datetime-local\"]') })\n")
    const problems = await precheck(dir, [planned[1]!], planned)
    expect(problems[0]!.message).toContain('selector')
    await writeFile(join(dir, 'tests/t.test.ts'), "const wrapper = { html: () => '', find: () => ({ exists: () => true }) }\nit('x', () => { expect(wrapper.html()).toContain('Nieuwe Taak'); expect(wrapper.find('input[type=\"datetime-local\"]').exists()).toBe(true) })\n")
    expect(await precheck(dir, [planned[1]!], planned)).toEqual([])
  })
})

describe('existingCodeForSpec', () => {
  it('toont bestaande stores en lib-code, niet de geplande bestanden of tests', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { existingCodeForSpec } = await import('../shared/github-build.ts')
    const dir = await mkdtemp(join(tmpdir(), 'ns-'))
    for (const folder of ['app/stores', 'app/components', 'tests']) await mkdir(join(dir, folder), { recursive: true })
    await writeFile(join(dir, 'app/stores/todo.ts'), 'export const useTodoStore = () => ({ config: { shownExpiredWarning: false } })\n')
    await writeFile(join(dir, 'tests/old.test.ts'), 'it("x", () => {})\n')
    const text = await existingCodeForSpec(dir, [{ path: 'app/components/X.vue', purpose: '', exports: [] }])
    expect(text).toContain('shownExpiredWarning')
    expect(text).not.toContain('old.test')
  })
})

describe('fixAliasImports', () => {
  it('zet Nuxt-aliassen om naar relatieve paden', async () => {
    const { fixAliasImports } = await import('../shared/build-checks.ts')
    const known = new Set(['app/components/ExpiredWarning.vue', 'app/stores/todo.ts', 'lib/storage.ts'])
    const source = "import X from '~/app/components/ExpiredWarning.vue'\nimport { useTodoStore } from '~/stores/todo'\nimport { readTasks } from '~~/lib/storage'\nimport Y from '~/niet/bestaand'\n"
    const out = fixAliasImports('tests/ticket-3.test.ts', source, known)
    expect(out).toContain("'../app/components/ExpiredWarning.vue'")
    expect(out).toContain("'../app/stores/todo'")
    expect(out).toContain("'../lib/storage'")
    expect(out).toContain("'~/niet/bestaand'")
  })
})

describe('ensureClearMocks', () => {
  it('voegt vi.clearAllMocks toe in een bestaande beforeEach of een nieuwe', async () => {
    const { ensureClearMocks } = await import('../shared/build-checks.ts')
    const withHook = "import { it } from 'vitest'\nconst f = vi.fn()\nbeforeEach(() => {\n  f()\n})\n"
    expect(ensureClearMocks('tests/a.test.ts', withHook)).toContain('vi.clearAllMocks()')
    const without = "import { describe, it } from 'vitest'\nconst f = vi.fn()\nit('x', () => f())\n"
    const out = ensureClearMocks('tests/a.test.ts', without)
    expect(out).toContain('beforeEach(() => {\n  vi.clearAllMocks()')
    expect(out).toMatch(/import \{[^}]*beforeEach[^}]*vi[^}]*\} from 'vitest'/)
    expect(ensureClearMocks('lib/a.ts', without)).toBe(without)
  })
})
