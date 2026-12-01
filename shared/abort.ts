// Eén afbreekschakelaar voor het lopende ticket. De worker voert één ticket tegelijk uit.
export class AbortedError extends Error {
  override name = 'AbortedError'
}

let controller = new AbortController()

export const abortSignal = () => controller.signal
export const wasAborted = () => controller.signal.aborted
export const requestAbort = () => controller.abort(new AbortedError('Afgebroken door de gebruiker.'))
export const resetAbort = () => { controller = new AbortController() }
