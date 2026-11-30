export function activity(agent: string, projectId: string, message: string) {
  console.log(`[${new Date().toISOString()}] [${agent}] [${projectId.slice(0, 8)}] ${message}`)
}
