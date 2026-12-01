import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

let ask: typeof import('../shared/model.ts').ask
let unloadCurrent: typeof import('../shared/model.ts').unloadCurrent
let failures: typeof import('../shared/failures.ts')

beforeAll(async () => {
  process.env.NIGHT_SHIFT_DB = join(mkdtempSync(join(tmpdir(), 'ns-model-')), 'test.sqlite')
  ;({ ask, unloadCurrent } = await import('../shared/model.ts'))
  failures = await import('../shared/failures.ts')
})
afterEach(() => vi.unstubAllGlobals())

const reply = (body: object, status = 200) => new Response(JSON.stringify(body), { status })

describe('Ollama-fouten', () => {
  it('zijn infrastructuur als Ollama niet bereikbaar is', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    await expect(ask('rol', 'x', undefined, { model: 'm1' })).rejects.toBeInstanceOf(failures.InfraFailure)
  })

  it('zijn infrastructuur bij een onbekend model (HTTP 404)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({ error: 'model not found' }, 404)))
    await expect(ask('rol', 'x', undefined, { model: 'm2' })).rejects.toThrow('model niet gevonden')
  })

  it('zijn een modelfout als het antwoord is afgekapt of geen JSON is', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({ done_reason: 'length', message: { content: 'abc' } })))
    await expect(ask('rol', 'x', undefined, { model: 'm3' })).rejects.toBeInstanceOf(failures.ModelFailure)
    vi.stubGlobal('fetch', vi.fn(async () => reply({ done_reason: 'stop', message: { content: 'geen json' } })))
    await expect(ask('rol', 'x', {}, { model: 'm3' })).rejects.toBeInstanceOf(failures.ModelFailure)
  })
})

describe('geheugen', () => {
  it('stuurt altijd num_ctx en maakt het vorige model vrij bij een ander model of een andere contextgrootte', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({})))
    await unloadCurrent()
    const bodies: Record<string, unknown>[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: URL, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      return reply({ done_reason: 'stop', message: { content: 'ok' } })
    }))
    await ask('rol', 'x', undefined, { model: 'a', contextTokens: 8192 })
    await ask('rol', 'x', undefined, { model: 'a', contextTokens: 8192 })
    await ask('rol', 'x', undefined, { model: 'b', contextTokens: 8192 })
    await ask('rol', 'x', undefined, { model: 'b', contextTokens: 32768 })
    await unloadCurrent()
    const unloads = bodies.filter(body => body.keep_alive === 0).map(body => body.model)
    expect(unloads).toEqual(['a', 'b', 'b'])
    expect(bodies.filter(body => body.messages).map(body => (body.options as { num_ctx: number }).num_ctx)).toEqual([8192, 8192, 8192, 32768])
  })
})
