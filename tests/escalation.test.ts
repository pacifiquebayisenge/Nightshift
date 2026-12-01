import { describe, expect, it, vi } from 'vitest'
import { runLadder, type EscalationDeps } from '../shared/escalation.ts'
import { InfraFailure, ModelFailure } from '../shared/failures.ts'

const steps = [
  { model: 'qwen3.5:9b', contextTokens: 8192, raisedGpuLimit: false },
  { model: 'gemma4:12b-mlx', contextTokens: 8192, raisedGpuLimit: false },
  { model: 'gemma4:12b-mlx', contextTokens: 32768, raisedGpuLimit: true },
  { model: 'gemma4:12b-mxfp8', contextTokens: 16384, raisedGpuLimit: true },
]

function setup(results: (() => Promise<{ result: string }>)[], overrides: Partial<EscalationDeps<{ result: string }>> = {}) {
  let call = 0
  const calls: { model: string; previous?: { diff: string; output: string } }[] = []
  const gpu = { raise: vi.fn(async () => true), reset: vi.fn(async () => true) }
  const deps: EscalationDeps<{ result: string }> = {
    steps, retriesPerStep: 0, infraPauseMs: 5,
    attempt: async ({ step, previous }) => { calls.push({ model: step.model + '@' + step.contextTokens, previous }); return results[Math.min(call++, results.length - 1)]!() },
    diff: async () => 'DIFF',
    gpu, unload: vi.fn(async () => undefined), sleep: vi.fn(async () => undefined), log: () => undefined,
    ...overrides,
  }
  return { deps, calls, gpu }
}
const fail = (text: string) => async () => { throw new ModelFailure(text) }
const pass = (text = 'ok') => async () => ({ result: text })

describe('modelladder', () => {
  it('start op stap 1 en blijft daar bij succes, zonder GPU-limiet', async () => {
    const { deps, calls, gpu } = setup([pass()])
    const outcome = await runLadder(deps)
    expect(outcome).toMatchObject({ status: 'review', solvedStep: 1 })
    expect(calls.map(call => call.model)).toEqual(['qwen3.5:9b@8192'])
    expect(gpu.raise).not.toHaveBeenCalled()
    expect(gpu.reset).toHaveBeenCalledTimes(1)
  })

  it('escaleert alleen na een modelfout en geeft diff en exacte checkuitvoer mee', async () => {
    const { deps, calls } = setup([fail('tests: expected 1 to be 2'), pass()])
    const outcome = await runLadder(deps)
    expect(outcome).toMatchObject({ status: 'review', solvedStep: 2 })
    expect(calls[0]!.previous).toBeUndefined()
    expect(calls[1]).toEqual({ model: 'gemma4:12b-mlx@8192', previous: { diff: 'DIFF', output: 'tests: expected 1 to be 2' } })
  })

  it('verhoogt de GPU-limiet pas bij stap 3 en gebruikt de stappen in de afgesproken volgorde', async () => {
    const { deps, calls, gpu } = setup([fail('a'), fail('b'), fail('c'), pass()])
    const outcome = await runLadder(deps)
    expect(outcome.solvedStep).toBe(4)
    expect(calls.map(call => call.model)).toEqual(['qwen3.5:9b@8192', 'gemma4:12b-mlx@8192', 'gemma4:12b-mlx@32768', 'gemma4:12b-mxfp8@16384'])
    expect(gpu.raise).toHaveBeenCalledTimes(1)
    expect(gpu.reset).toHaveBeenCalledTimes(1)
    expect(outcome.attempts.map(attempt => attempt.ok)).toEqual([false, false, false, true])
  })

  it('markeert het ticket als needs-human als alle stappen falen en bewaart elke poging', async () => {
    const { deps, gpu } = setup([fail('een'), fail('twee'), fail('drie'), fail('vier')])
    const outcome = await runLadder(deps)
    expect(outcome).toMatchObject({ status: 'needs-human', solvedStep: null, result: 'vier' })
    expect(outcome.attempts.map(attempt => attempt.output)).toEqual(['een', 'twee', 'drie', 'vier'])
    expect(gpu.reset).toHaveBeenCalledTimes(1)
  })

  it('doet extra pogingen op dezelfde stap als retriesPerStep dat vraagt', async () => {
    const { deps, calls } = setup([fail('x'), pass()], { retriesPerStep: 1 })
    const outcome = await runLadder(deps)
    expect(outcome.solvedStep).toBe(1)
    expect(calls.map(call => call.model)).toEqual(['qwen3.5:9b@8192', 'qwen3.5:9b@8192'])
  })

  it('slaat stap 3 en 4 over en vraagt een mens als de GPU-limiet niet te verhogen is', async () => {
    const { deps, calls, gpu } = setup([fail('a'), fail('b'), pass()])
    gpu.raise.mockResolvedValue(false)
    const outcome = await runLadder(deps)
    expect(outcome.status).toBe('needs-human')
    expect(calls).toHaveLength(2)
    expect(outcome.attempts.at(-1)).toMatchObject({ kind: 'skipped', step: 3 })
    expect(gpu.reset).toHaveBeenCalledTimes(1)
  })
})

describe('infrastructuurfouten', () => {
  it('escaleren niet: één nieuwe poging na een pauze, daarna blocked-infra', async () => {
    const { deps, calls } = setup([async () => { throw new InfraFailure('Ollama niet bereikbaar') }])
    const outcome = await runLadder(deps)
    expect(outcome).toMatchObject({ status: 'blocked-infra', solvedStep: null })
    expect(calls.map(call => call.model)).toEqual(['qwen3.5:9b@8192', 'qwen3.5:9b@8192'])
    expect(deps.sleep).toHaveBeenCalledWith(5)
  })

  it('herstellen als de tweede poging lukt', async () => {
    const { deps, calls } = setup([async () => { throw new InfraFailure('time-out') }, pass()])
    const outcome = await runLadder(deps)
    expect(outcome).toMatchObject({ status: 'review', solvedStep: 1 })
    expect(calls).toHaveLength(2)
  })

  it('tellen ook onbekende fouten (Docker, Git) als infrastructuur', async () => {
    const { deps, calls } = setup([async () => { throw new Error('Cannot connect to the Docker daemon') }])
    const outcome = await runLadder(deps)
    expect(outcome.status).toBe('blocked-infra')
    expect(calls.every(call => call.model === 'qwen3.5:9b@8192')).toBe(true)
  })
})

describe('GPU-limiet wordt altijd teruggezet', () => {
  it('na succes', async () => {
    const { deps, gpu } = setup([fail('a'), fail('b'), pass()])
    await runLadder(deps)
    expect(gpu.raise).toHaveBeenCalledTimes(1)
    expect(gpu.reset).toHaveBeenCalledTimes(1)
  })

  it('na een mislukt ticket', async () => {
    const { deps, gpu } = setup([fail('a')])
    await runLadder(deps)
    expect(gpu.reset).toHaveBeenCalledTimes(1)
  })

  it('na een infrastructuurfout in een verhoogde stap', async () => {
    const { deps, gpu } = setup([fail('a'), fail('b'), async () => { throw new InfraFailure('geen geheugen') }])
    const outcome = await runLadder(deps)
    expect(outcome.status).toBe('blocked-infra')
    expect(gpu.reset).toHaveBeenCalledTimes(1)
  })

  it('ook als de diff of het verhogen zelf een fout gooit', async () => {
    const first = setup([fail('a'), fail('b'), fail('c'), pass()], { diff: async () => { throw new Error('git stuk') } })
    expect((await runLadder(first.deps)).solvedStep).toBe(4)
    expect(first.gpu.reset).toHaveBeenCalledTimes(1)
    const second = setup([fail('a'), fail('b'), pass()])
    second.gpu.raise.mockRejectedValue(new Error('sudo stuk'))
    await expect(runLadder(second.deps)).rejects.toThrow('sudo stuk')
    expect(second.gpu.reset).toHaveBeenCalledTimes(1)
  })

  it('en een fout bij het terugzetten verstoort de uitkomst niet', async () => {
    const { deps, gpu } = setup([pass()])
    gpu.reset.mockRejectedValue(new Error('reset mislukt'))
    expect((await runLadder(deps)).status).toBe('review')
  })

  it('met het model vrijgemaakt vóór de reset', async () => {
    const order: string[] = []
    const { deps, gpu } = setup([pass()])
    deps.unload = async () => { order.push('unload') }
    gpu.reset.mockImplementation(async () => { order.push('reset'); return true })
    await runLadder(deps)
    expect(order).toEqual(['unload', 'reset'])
  })
})

describe('afbreken', () => {
  it('stopt de ladder zonder escalatie, maakt het model vrij en zet de GPU-limiet terug', async () => {
    const { AbortedError } = await import('../shared/abort.ts')
    const { runLadder } = await import('../shared/escalation.ts')
    const calls: string[] = []
    const steps = [{ model: 'a', contextTokens: 8192, raisedGpuLimit: false }, { model: 'b', contextTokens: 8192, raisedGpuLimit: false }]
    await expect(runLadder({
      steps, retriesPerStep: 1, infraPauseMs: 0,
      attempt: async ({ number }) => { calls.push('stap ' + number); throw new AbortedError('stop') },
      diff: async () => '', gpu: { raise: async () => true, reset: async () => { calls.push('reset') } },
      unload: async () => { calls.push('unload') }, sleep: async () => undefined, log: () => undefined,
    })).rejects.toBeInstanceOf(AbortedError)
    expect(calls).toEqual(['stap 1', 'unload', 'reset'])
  })
})

describe('hervatten na afbreken', () => {
  it('zet een afgebroken ticket en de rest in volgorde terug in de wachtrij', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { resumeQueue } = await import('../shared/resume.ts')
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE builds (id TEXT, project_id TEXT, tickets TEXT, status TEXT);
      CREATE TABLE github_builds (build_id TEXT);
      CREATE TABLE ticket_runs (id TEXT, build_id TEXT, ticket_index INTEGER, status TEXT, UNIQUE (build_id, ticket_index));
      INSERT INTO builds VALUES ('b', 'p', '[{},{},{}]', 'planned'); INSERT INTO github_builds VALUES ('b');
      INSERT INTO ticket_runs VALUES ('r0', 'b', 0, 'done'), ('r1', 'b', 1, 'aborted');`)
    const result = resumeQueue(db, () => undefined)
    expect(result[0]?.tickets).toEqual([2, 3])
    expect(db.prepare("SELECT ticket_index FROM ticket_runs WHERE status = 'queued' ORDER BY ticket_index").all().map(row => row.ticket_index)).toEqual([1, 2])
  })
})

describe('startstap', () => {
  it('slaat eerdere stappen over met startAt en behoudt de stapnummers', async () => {
    const { deps, calls } = setup([pass()], { startAt: 2 })
    const outcome = await runLadder(deps)
    expect(outcome).toMatchObject({ status: 'review', solvedStep: 2 })
    expect(calls.map(call => call.model)).toEqual(['gemma4:12b-mlx@8192'])
  })

  it('herkent tickets met stores, componenten en pagina’s als zwaar', async () => {
    const { isHeavyTicket } = await import('../shared/ticket-quality.ts')
    expect(isHeavyTicket([{ path: 'lib/storage.ts' }, { path: 'shared/types.ts' }])).toBe(false)
    expect(isHeavyTicket([{ path: 'app/stores/todo.ts' }])).toBe(true)
    expect(isHeavyTicket([{ path: 'app/components/X.vue' }])).toBe(true)
    expect(isHeavyTicket(undefined)).toBe(false)
  })

  it('leest heavyFromStep uit de configuratie en begrenst hem op het aantal stappen', async () => {
    const { parseConfig } = await import('../shared/config.ts')
    const base = { ladder: { steps: [{ model: 'a', contextTokens: 8192 }, { model: 'b', contextTokens: 8192 }], heavyFromStep: 5 } }
    expect(parseConfig(base).ladder.heavyFromStep).toBe(2)
    expect(parseConfig({ ladder: { steps: base.ladder.steps } }).ladder.heavyFromStep).toBe(1)
  })
})
