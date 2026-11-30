export function hasBriefBody(text: string) {
  const body = text.split('\n').map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .join(' ')
  return body.split(/\s+/).length >= 8
}
