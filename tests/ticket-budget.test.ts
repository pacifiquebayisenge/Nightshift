import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { abortSignal, wasAborted } from '../shared/abort.ts'
import { ticketBudgetSignal, withTicketBudget, TicketBudgetExceeded } from '../shared/ticket-budget.ts'

it('cancels work on budget expiry without signalling a manual abort to the worker', async () => {
  await expect(withTicketBudget(() => sleep(1000, undefined, { signal: abortSignal() }), 10))
    .rejects.toBeInstanceOf(TicketBudgetExceeded)
  expect(wasAborted()).toBe(false)
  expect(abortSignal().aborted).toBe(false)
  expect(ticketBudgetSignal()).toBeUndefined()
})

it('preserves the original error while there is time remaining', async () => {
  const failure = new Error('test failed')
  await expect(withTicketBudget(() => Promise.reject(failure), 1000)).rejects.toBe(failure)
})
