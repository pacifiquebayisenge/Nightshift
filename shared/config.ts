import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export type LadderStep = { model: string; contextTokens: number; raisedGpuLimit: boolean }
export type NightShiftConfig = {
  ladder: { steps: LadderStep[]; retriesPerStep: number; infraRetryPauseSeconds: number; heavyFromStep: number }
  gpuLimit: { enabled: boolean; limitMb: number }
}

// Meer dan dit laat op een Mac met 18 GB te weinig geheugen over voor macOS.
export const maxGpuLimitMb = 15360

const fallback = (env: NodeJS.ProcessEnv): NightShiftConfig => ({
  ladder: {
    steps: [{ model: env.OLLAMA_MODEL ?? 'qwen3.5:9b', contextTokens: Number(env.NIGHTSHIFT_CONTEXT_TOKENS) || 16384, raisedGpuLimit: false }],
    retriesPerStep: 0, infraRetryPauseSeconds: 60, heavyFromStep: 1,
  },
  gpuLimit: { enabled: false, limitMb: maxGpuLimitMb },
})

// Leest en valideert de configuratie. Een ongeldige waarde geeft een duidelijke fout in plaats van een stil standaardgedrag.
export function parseConfig(raw: unknown): NightShiftConfig {
  const input = (raw ?? {}) as { ladder?: Record<string, unknown>; gpuLimit?: Record<string, unknown> }
  const steps = input.ladder?.steps
  if (!Array.isArray(steps) || !steps.length) throw new Error('nightshift.config.json: ladder.steps moet minstens één stap bevatten.')
  const parsed = steps.map((step: Record<string, unknown>, index: number) => {
    if (typeof step?.model !== 'string' || !step.model.trim()) throw new Error('nightshift.config.json: stap ' + (index + 1) + ' heeft geen model.')
    if (!Number.isInteger(step.contextTokens) || (step.contextTokens as number) < 2048) throw new Error('nightshift.config.json: stap ' + (index + 1) + ' heeft een ongeldige contextTokens (minimaal 2048).')
    return { model: step.model.trim(), contextTokens: step.contextTokens as number, raisedGpuLimit: step.raisedGpuLimit === true }
  })
  const number = (value: unknown, name: string, minimum: number, standard: number) => {
    if (value === undefined) return standard
    if (!Number.isInteger(value) || (value as number) < minimum) throw new Error('nightshift.config.json: ' + name + ' moet een geheel getal van minstens ' + minimum + ' zijn.')
    return value as number
  }
  const requestedLimit = number(input.gpuLimit?.limitMb, 'gpuLimit.limitMb', 1024, maxGpuLimitMb)
  return {
    ladder: {
      steps: parsed,
      retriesPerStep: number(input.ladder?.retriesPerStep, 'ladder.retriesPerStep', 0, 0),
      infraRetryPauseSeconds: number(input.ladder?.infraRetryPauseSeconds, 'ladder.infraRetryPauseSeconds', 0, 60),
      // Tickets met stores, componenten of pagina's beginnen bij deze stap. Een kleiner model faalt daar vaak en kost alleen tijd.
      heavyFromStep: Math.min(number(input.ladder?.heavyFromStep, 'ladder.heavyFromStep', 1, 1), parsed.length),
    },
    // Nooit boven de grens voor deze machine, ook niet als het bestand dat vraagt.
    gpuLimit: { enabled: input.gpuLimit?.enabled !== false, limitMb: Math.min(requestedLimit, maxGpuLimitMb) },
  }
}

// NIGHTSHIFT_CONFIG wijst naar een ander bestand, bijvoorbeeld een ladder voor de NUC. NIGHTSHIFT_GPU_LIMIT=off schakelt de GPU-limiet uit.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): NightShiftConfig {
  const path = resolve(env.NIGHTSHIFT_CONFIG ?? 'nightshift.config.json')
  // Een expliciet opgegeven bestand dat ontbreekt is een fout. Zonder bestand valt Night Shift terug op één stap met het standaardmodel.
  if (env.NIGHTSHIFT_CONFIG && !existsSync(path)) throw new Error('NIGHTSHIFT_CONFIG wijst naar een bestand dat niet bestaat: ' + path)
  const config = existsSync(path) ? parseConfig(JSON.parse(readFileSync(path, 'utf8'))) : fallback(env)
  if (env.NIGHTSHIFT_GPU_LIMIT === 'off') config.gpuLimit.enabled = false
  return config
}
