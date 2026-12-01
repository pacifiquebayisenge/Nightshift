import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig, parseConfig } from '../shared/config.ts'

describe('nightshift.config.json', () => {
  it('bevat de afgesproken ladder in de juiste volgorde', () => {
    const config = parseConfig(JSON.parse(readFileSync('nightshift.config.json', 'utf8')))
    expect(config.ladder.steps).toEqual([
      { model: 'qwen3.5:9b', contextTokens: 8192, raisedGpuLimit: false },
      { model: 'gemma4:12b-mlx', contextTokens: 8192, raisedGpuLimit: false },
      { model: 'gemma4:12b-mlx', contextTokens: 32768, raisedGpuLimit: true },
      { model: 'gemma4:12b-mxfp8', contextTokens: 16384, raisedGpuLimit: true },
    ])
    expect(config.gpuLimit).toEqual({ enabled: true, limitMb: 15360 })
    expect(config.ladder.retriesPerStep).toBe(0)
  })

  it('begrenst de GPU-limiet op 15360', () => {
    const config = parseConfig({ ladder: { steps: [{ model: 'm', contextTokens: 8192 }] }, gpuLimit: { limitMb: 99999 } })
    expect(config.gpuLimit.limitMb).toBe(15360)
  })

  it('weigert een lege of ongeldige ladder', () => {
    expect(() => parseConfig({ ladder: { steps: [] } })).toThrow('minstens één stap')
    expect(() => parseConfig({ ladder: { steps: [{ model: '', contextTokens: 8192 }] } })).toThrow('geen model')
    expect(() => parseConfig({ ladder: { steps: [{ model: 'm', contextTokens: 100 }] } })).toThrow('contextTokens')
  })

  it('schakelt de GPU-limiet uit met NIGHTSHIFT_GPU_LIMIT=off', () => {
    expect(loadConfig({ NIGHTSHIFT_GPU_LIMIT: 'off' }).gpuLimit.enabled).toBe(false)
  })

  it('gebruikt een ander bestand voor een andere machine via NIGHTSHIFT_CONFIG', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'ns-')), 'nuc.json')
    writeFileSync(file, JSON.stringify({ ladder: { steps: [{ model: 'llama3', contextTokens: 16384 }] }, gpuLimit: { enabled: false } }))
    const config = loadConfig({ NIGHTSHIFT_CONFIG: file })
    expect(config.ladder.steps).toEqual([{ model: 'llama3', contextTokens: 16384, raisedGpuLimit: false }])
    expect(config.gpuLimit.enabled).toBe(false)
    expect(() => loadConfig({ NIGHTSHIFT_CONFIG: join(tmpdir(), 'bestaat-niet.json') })).toThrow('niet bestaat')
  })
})
