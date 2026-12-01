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
