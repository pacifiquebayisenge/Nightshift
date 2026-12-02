import { AsyncLocalStorage } from 'node:async_hooks'

type Budget = { signal: AbortSignal; milliseconds: number }
const scope = new AsyncLocalStorage<Budget>()

export class TicketBudgetExceeded extends Error {
  override name = 'TicketBudgetExceeded'
}

export function ticketBudgetSignal() { return scope.getStore()?.signal }

export function checkTicketBudget() {
  const budget = scope.getStore()
  if (budget?.signal.aborted) {
    throw new TicketBudgetExceeded('Tijdslimiet bereikt (' + budget.milliseconds / 1000 +
      ' seconden). Het ticket en de volgende afhankelijke tickets blijven staan; lokale werkbestanden en bestaande commits zijn behouden.')
  }
}

export function withTicketBudget<T>(fn: () => Promise<T>, milliseconds = 15 * 60_000): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), milliseconds)
  timer.unref()
  return scope.run({ signal: controller.signal, milliseconds }, async () => {
    try {
      return await fn()
    } catch (error) {
      checkTicketBudget()
      throw error
    } finally { clearTimeout(timer) }
  })
}
