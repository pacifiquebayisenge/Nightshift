import { activity } from './activity.ts'

export type ChatMessage = { role: 'user' | 'assistant'; content: string }

export function developerModel(repairing: boolean) {
  return repairing ? process.env.OLLAMA_REPAIR_MODEL ?? 'gemma4:26b' : process.env.OLLAMA_MODEL ?? 'qwen3.5:9b'
}

export async function ask(role: string, context: unknown, format: object, options: { history?: ChatMessage[]; think?: boolean; model?: string; keepAlive?: number; trace?: { agent: string; projectId: string } } = {}): Promise<unknown> {
  const url = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434'
  const model = options.model ?? process.env.OLLAMA_MODEL ?? 'qwen3.5:9b'
  const started = Date.now()
  const elapsed = () => ((Date.now() - started) / 1000).toFixed(1)
  const trace = options.trace
  const report = (message: string) => {
    if (trace) activity(trace.agent, trace.projectId, message)
  }

  report('Ollama-aanvraag gestart met ' + JSON.stringify(model) + '.')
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
        think: options.think,
        keep_alive: options.keepAlive,
        messages: [
          { role: 'system', content: role },
          { role: 'user', content: JSON.stringify(context) },
          ...(options.history ?? []),
        ],
      }),
      signal: AbortSignal.timeout(300_000),
    })
    if (!response.ok) throw new Error('Ollama returned HTTP ' + response.status)
    const result = await response.json()
    const answer = JSON.parse(result.message.content)
    report('JSON-antwoord ontvangen na ' + elapsed() + ' s.')
    return answer
  } catch (error) {
    const reason = error instanceof Error ? error.name : 'Onbekende fout'
    report('Ollama-aanvraag mislukt na ' + elapsed() + ' s (' + reason + ').')
    throw error
  } finally {
    clearInterval(heartbeat)
  }
}
