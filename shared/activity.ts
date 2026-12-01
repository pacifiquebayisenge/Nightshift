export function activity(agent: string, projectId: string, message: string) {
  console.log(`[${new Date().toISOString()}] [${agent}] [${projectId.slice(0, 8)}] ${message}`)
}

// Voert een langzame taak uit en meldt elke 15 s dat het nog bezig is, zodat de terminal nooit stil valt.
export async function withHeartbeat<T>(label: string, say: (message: string) => void, task: () => Promise<T>, quietBelowMs = 3000): Promise<T> {
  const started = Date.now()
  const seconds = () => Math.round((Date.now() - started) / 1000)
  say(label + '…')
  const timer = setInterval(() => say(label + ' · nog bezig (' + seconds() + ' s)'), 15_000)
  try {
    const result = await task()
    if (Date.now() - started >= quietBelowMs) say(label + ' · klaar na ' + seconds() + ' s')
    return result
  } catch (error) {
    say(label + ' · mislukt na ' + seconds() + ' s')
    throw error
  } finally {
    clearInterval(timer)
  }
}
