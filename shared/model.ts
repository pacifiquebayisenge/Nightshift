export async function ask(role: string, context: unknown, format: object): Promise<unknown> {
  const url = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434'
  const response = await fetch(new URL('/api/chat', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: process.env.OLLAMA_MODEL ?? 'qwen3.5:9b',
      stream: false,
      format,
      messages: [
        { role: 'system', content: role },
        { role: 'user', content: JSON.stringify(context) },
      ],
    }),
    signal: AbortSignal.timeout(300_000),
  })
  if (!response.ok) throw new Error('Ollama returned HTTP ' + response.status)
  const result = await response.json()
  return JSON.parse(result.message.content)
}
