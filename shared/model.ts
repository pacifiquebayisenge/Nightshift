import { activity } from './activity.ts'
import { AbortedError, abortSignal, wasAborted } from './abort.ts'
import { InfraFailure, ModelFailure } from './failures.ts'

export type ChatMessage = { role: 'user' | 'assistant'; content: string }

// Eén contextgrootte voor alle aanvragen. Ollama herlaadt het model zodra num_ctx verschilt,
// dus chat, planner en developer gebruiken dezelfde waarde (webapp en worker lezen dezelfde variabele).
const configuredContext = Number(process.env.NIGHTSHIFT_CONTEXT_TOKENS ?? 16384)
export const contextTokens = Number.isInteger(configuredContext) && configuredContext >= 4096 ? configuredContext : 16384

const ollamaUrl = () => process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434'

// Het model en de contextgrootte die nu in het geheugen staan. Een ander model of een andere num_ctx laadt Ollama opnieuw.
let loaded: { model: string; context: number } | null = null

// Laat Ollama het model uit het geheugen halen (keep_alive 0). Fouten zijn niet erg: het model kan al weg zijn.
export async function unloadModel(model: string) {
  activity('Ollama', 'worker', 'Model ' + model + ' uit het geheugen halen.')
  await fetch(new URL('/api/generate', ollamaUrl()), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(30_000),
  }).catch(() => undefined)
  if (loaded?.model === model) loaded = null
}

// Maak geheugen vrij, bijvoorbeeld vóór Docker-checks.
export async function unloadCurrent() {
  if (loaded) await unloadModel(loaded.model)
}

export async function ask(role: string, context: unknown, format: object | undefined, options: { history?: ChatMessage[]; think?: boolean; timeoutMs?: number; model?: string; keepAlive?: number; contextTokens?: number; maxTokens?: number; trace?: { agent: string; projectId: string } } = {}): Promise<unknown> {
  const url = ollamaUrl()
  const model = options.model ?? process.env.OLLAMA_MODEL ?? 'qwen3.5:9b'
  const started = Date.now()
  const elapsed = () => ((Date.now() - started) / 1000).toFixed(1)
  const trace = options.trace
  const report = (message: string) => {
    if (trace) activity(trace.agent, trace.projectId, message)
  }

  const numCtx = options.contextTokens ?? contextTokens
  // Eén model tegelijk in het geheugen: eerst het vorige model vrijmaken als model of contextgrootte wisselt.
  if (loaded && (loaded.model !== model || loaded.context !== numCtx)) await unloadModel(loaded.model)
  report('Ollama-aanvraag gestart met ' + JSON.stringify(model) + ' (num_ctx ' + numCtx + ').')
  const heartbeat = trace ? setInterval(() => {
    report('Wacht op Ollama (' + elapsed() + ' s).')
  }, 10_000) : undefined

  try {
    const response = await fetch(new URL('/api/chat', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        format,
        options: { num_ctx: numCtx, ...(options.maxTokens ? { num_predict: options.maxTokens } : {}) },
        think: options.think,
        keep_alive: options.keepAlive,
        messages: [
          { role: 'system', content: role },
          { role: 'user', content: typeof context === 'string' ? context : JSON.stringify(context) },
          ...(options.history ?? []),
        ],
      }),
      signal: AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 300_000), abortSignal()]),
    })
    if (!response.ok) throw new InfraFailure('Ollama gaf HTTP ' + response.status + ' voor ' + model + (response.status === 404 ? ' (model niet gevonden?)' : '') + ': ' + (await response.text().catch(() => '')).slice(0, 300))
    const result = await response.json()
    // Bij 'length' is de uitvoer afgekapt (uitvoerlimiet of vol contextvenster). Een afgekapt bestand mag nooit als resultaat gelden.
    if (result.done_reason === 'length') {
      throw new ModelFailure('Het Ollama-antwoord is afgekapt. Verhoog NIGHTSHIFT_CONTEXT_TOKENS (nu ' + (options.contextTokens ?? contextTokens) + ') of maak het bestand kleiner.')
    }
    loaded = { model, context: numCtx }
    let answer: unknown
    try {
      answer = format ? JSON.parse(result.message.content) : result.message.content
    } catch {
      throw new ModelFailure('Het model gaf geen geldige JSON terug.')
    }
    const tokens = Number.isInteger(result.prompt_eval_count) ? ' · ' + result.prompt_eval_count + ' invoertokens' : ''
    report('Antwoord ontvangen na ' + elapsed() + ' s' + tokens + '.')
    return answer
  } catch (error) {
    if (wasAborted()) {
      report('Ollama-aanvraag afgebroken door de gebruiker.')
      throw new AbortedError('Afgebroken door de gebruiker.')
    }
    const reason = error instanceof Error ? error.name : 'Onbekende fout'
    report('Ollama-aanvraag mislukt na ' + elapsed() + ' s (' + reason + ').')
    // Netwerkfouten en time-outs (Ollama draait niet, geen geheugen) zijn infrastructuur, geen modelfout.
    if (error instanceof ModelFailure || error instanceof InfraFailure) throw error
    throw new InfraFailure('Ollama niet bereikbaar of time-out (' + reason + '): ' + (error instanceof Error ? error.message : String(error)))
  } finally {
    clearInterval(heartbeat)
  }
}
