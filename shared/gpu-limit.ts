import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { activity } from './activity.ts'
import { loadConfig, maxGpuLimitMb } from './config.ts'

const run = promisify(execFile)
const key = 'iogpu.wired_limit_mb'
const sysctl = '/usr/sbin/sysctl'

export type GpuLimitOptions = {
  enabled: boolean
  limitMb: number
  platform?: string
  exec?: (command: string, args: string[]) => Promise<string>
  execSync?: (command: string, args: string[]) => void
  log?: (message: string) => void
}

// Verhoogt de GPU-geheugenlimiet van macOS tijdelijk en zet hem altijd terug naar de standaard (0).
// Op andere systemen dan macOS of met enabled=false doet elke functie niets en lukt raise() altijd.
export function createGpuLimit(options: GpuLimitOptions) {
  const platform = options.platform ?? process.platform
  const active = options.enabled && platform === 'darwin'
  const limit = Math.min(options.limitMb, maxGpuLimitMb)
  const exec = options.exec ?? (async (command: string, args: string[]) => (await run(command, args, { timeout: 15_000 })).stdout)
  const execSync = options.execSync ?? ((command: string, args: string[]) => { execFileSync(command, args, { timeout: 15_000, stdio: 'ignore' }) })
  const log = options.log ?? (() => undefined)
  let raised = false
  // sudo -n vraagt nooit om een wachtwoord en faalt zonder sudoers-regel.
  const set = (value: number): [string, string[]] => ['sudo', ['-n', sysctl, key + '=' + value]]

  async function current() {
    if (!active) return 0
    return Number.parseInt(await exec(sysctl, ['-n', key]), 10) || 0
  }

  async function raise() {
    if (!active) return true
    try {
      await exec(...set(limit))
      raised = true
      log('GPU-limiet verhoogd naar ' + limit + ' MB.')
      return (await current()) === limit
    } catch (error) {
      log('GPU-limiet verhogen mislukt (sudoers-regel ontbreekt?): ' + (error instanceof Error ? error.message : String(error)))
      return false
    }
  }

  // Reset gooit nooit een fout: het moet ook in een finally- of signaalafhandeling veilig kunnen draaien.
  async function reset() {
    if (!active) return true
    try {
      await exec(...set(0))
      raised = false
      log('GPU-limiet teruggezet naar de macOS-standaard.')
      return true
    } catch (error) {
      log('GPU-limiet resetten mislukt: ' + (error instanceof Error ? error.message : String(error)))
      return false
    }
  }

  // Voor het exit-event, waar alleen synchroon werk kan draaien.
  function resetSync() {
    if (!active || !raised) return
    try { execSync(...set(0)); raised = false } catch { /* niets meer te doen */ }
  }

  // Bij het opstarten: een eerdere crash kan de limiet hebben laten staan.
  async function resetIfStale() {
    if (!active) return
    try {
      const value = await current()
      if (value !== 0) {
        log('GPU-limiet stond op ' + value + ' MB (vorige crash?). Terugzetten.')
        await reset()
      }
    } catch (error) {
      log('GPU-limiet lezen mislukt: ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  return { current, raise, reset, resetSync, resetIfStale, get active() { return active }, get raised() { return raised } }
}

export type GpuLimit = ReturnType<typeof createGpuLimit>

export type SignalSource = { on(event: string, listener: (...args: any[]) => void): unknown }

// Reset de limiet bij SIGINT, SIGTERM, onverwachte fouten en afsluiten. cleanup maakt het model vrij.
export function installGpuSafety(gpu: GpuLimit, source: SignalSource = process, exit: (code: number) => void = code => process.exit(code), cleanup: () => Promise<unknown> = async () => undefined) {
  const stop = (code: number) => async () => {
    await cleanup().catch(() => undefined)
    await gpu.reset()
    exit(code)
  }
  source.on('SIGINT', stop(130))
  source.on('SIGTERM', stop(143))
  source.on('uncaughtException', async (error: unknown) => {
    console.error(error)
    await stop(1)()
  })
  source.on('unhandledRejection', async (reason: unknown) => {
    console.error(reason)
    await stop(1)()
  })
  source.on('exit', () => gpu.resetSync())
}

const config = loadConfig()
export const gpuLimit = createGpuLimit({ ...config.gpuLimit, log: message => activity('GPU', 'worker', message) })
