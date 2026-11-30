export type ChatMessage = { role: 'user' | 'assistant'; content: string }

export async function ask(role: string, context: unknown, format: object, options: { history?: ChatMessage[]; think?: boolean } = {}): Promise<unknown> {
  const url = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434'
  const response = await fetch(new URL('/api/chat', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: process.env.OLLAMA_MODEL ?? 'qwen3.5:9b',
      stream: false,
      format,
      think: options.think,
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
  return JSON.parse(result.message.content)
}
