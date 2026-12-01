import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createGpuLimit, installGpuSafety } from '../shared/gpu-limit.ts'

function fake(options: { platform?: string; enabled?: boolean; limitMb?: number; value?: string; failSudo?: boolean } = {}) {
  const calls: string[] = []
  const syncCalls: string[] = []
  let value = options.value ?? '0'
  const exec = vi.fn(async (command: string, args: string[]) => {
    calls.push(command + ' ' + args.join(' '))
    if (command === 'sudo') {
      if (options.failSudo) throw new Error('sudo: a password is required')
      value = args.at(-1)!.split('=')[1]!
      return ''
    }
    return value + '\n'
  })
  const execSync = vi.fn((command: string, args: string[]) => { syncCalls.push(command + ' ' + args.join(' ')) })
  const gpu = createGpuLimit({ enabled: options.enabled ?? true, limitMb: options.limitMb ?? 15360, platform: options.platform ?? 'darwin', exec, execSync })
  return { gpu, calls, syncCalls }
}

describe('GPU-limiet', () => {
  it('verhoogt met sudo -n en alleen het ene sysctl-commando', async () => {
    const { gpu, calls } = fake()
    expect(await gpu.raise()).toBe(true)
    expect(calls[0]).toBe('sudo -n /usr/sbin/sysctl iogpu.wired_limit_mb=15360')
  })

  it('gaat nooit boven 15360, ook niet als de config meer vraagt', async () => {
    const { gpu, calls } = fake({ limitMb: 20000 })
    await gpu.raise()
    expect(calls[0]).toContain('iogpu.wired_limit_mb=15360')
  })

  it('zet terug naar 0 en leest de huidige waarde', async () => {
    const { gpu, calls } = fake()
    await gpu.raise()
    expect(await gpu.current()).toBe(15360)
    expect(await gpu.reset()).toBe(true)
    expect(calls).toContain('sudo -n /usr/sbin/sysctl iogpu.wired_limit_mb=0')
    expect(await gpu.current()).toBe(0)
  })

  it('meldt false als sudo een wachtwoord wil en gooit niet bij reset', async () => {
    const { gpu } = fake({ failSudo: true })
    expect(await gpu.raise()).toBe(false)
    expect(await gpu.reset()).toBe(false)
  })

  it('doet niets buiten macOS of als het uitgeschakeld is', async () => {
    for (const options of [{ platform: 'linux' }, { enabled: false }]) {
      const { gpu, calls } = fake(options)
      expect(await gpu.raise()).toBe(true)
      expect(await gpu.reset()).toBe(true)
      await gpu.resetIfStale()
      expect(calls).toEqual([])
      expect(gpu.active).toBe(false)
    }
  })

  it('zet bij het opstarten een achtergebleven limiet terug', async () => {
    const stale = fake({ value: '15360' })
    await stale.gpu.resetIfStale()
    expect(stale.calls).toContain('sudo -n /usr/sbin/sysctl iogpu.wired_limit_mb=0')
    const clean = fake({ value: '0' })
    await clean.gpu.resetIfStale()
    expect(clean.calls.some(call => call.startsWith('sudo'))).toBe(false)
  })

  it('reset synchroon bij het afsluiten, maar alleen als de limiet verhoogd is', async () => {
    const { gpu, syncCalls } = fake()
    gpu.resetSync()
    expect(syncCalls).toEqual([])
    await gpu.raise()
    gpu.resetSync()
    expect(syncCalls).toEqual(['sudo -n /usr/sbin/sysctl iogpu.wired_limit_mb=0'])
  })
})

describe('signaalafhandeling', () => {
  async function trigger(event: string, ...args: unknown[]) {
    const { gpu, calls, syncCalls } = fake()
    await gpu.raise()
    const source = new EventEmitter()
    const exit = vi.fn()
    const cleanup = vi.fn(async () => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    installGpuSafety(gpu, source, exit, cleanup)
    source.emit(event, ...args)
    await vi.waitFor(() => expect(exit.mock.calls.length + (event === 'exit' ? 1 : 0)).toBeGreaterThan(0))
    return { calls, syncCalls, exit, cleanup }
  }

  it.each([['SIGINT', 130], ['SIGTERM', 143]])('reset bij %s en sluit af met code %i', async (event, code) => {
    const { calls, exit, cleanup } = await trigger(event)
    expect(calls).toContain('sudo -n /usr/sbin/sysctl iogpu.wired_limit_mb=0')
    expect(cleanup).toHaveBeenCalled()
    expect(exit).toHaveBeenCalledWith(code)
  })

  it('reset bij een onverwachte fout en bij een onafgehandelde rejection', async () => {
    for (const event of ['uncaughtException', 'unhandledRejection']) {
      const { calls, exit } = await trigger(event, new Error('boem'))
      expect(calls).toContain('sudo -n /usr/sbin/sysctl iogpu.wired_limit_mb=0')
      expect(exit).toHaveBeenCalledWith(1)
    }
  })

  it('reset synchroon bij het exit-event', async () => {
    const { syncCalls } = await trigger('exit')
    expect(syncCalls).toEqual(['sudo -n /usr/sbin/sysctl iogpu.wired_limit_mb=0'])
  })
})
