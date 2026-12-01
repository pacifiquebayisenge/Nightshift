import { executeTicket } from './shared/developer.ts'
import { activity } from './shared/activity.ts'
import { hasBriefBody } from './shared/brief.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { db, log, transaction } from './shared/db.ts'
import { ask, unloadCurrent } from './shared/model.ts'
import { gpuLimit, installGpuSafety } from './shared/gpu-limit.ts'
import { loadConfig } from './shared/config.ts'
import { syncPullRequests } from './shared/pr-gate.ts'
import { resumeQueue } from './shared/resume.ts'

const ticketSchema = {
  type: 'array', minItems: 1, maxItems: 30,
  items: {
    type: 'object', required: ['title', 'criteria'],
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 160 },
      criteria: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
    },
  },
}

async function plan(build: { id: string; project_id: string; brief: string }) {
  const trace = { agent: 'Project Manager', projectId: build.project_id }
  activity(trace.agent, trace.projectId, 'Pakt goedgekeurde brief op voor ticketplanning.')
  try {
    if (!hasBriefBody(build.brief)) throw new Error('Deze productbrief heeft geen uitgewerkte inhoud. Heropen de brief en vul de eisen aan.')
    const tickets = await ask(
      'Je bent de Project Manager van Night Shift. Zet de goedgekeurde brief om in concrete tickets, in uitvoeringsvolgorde. Maak de tickets klein: één ticket is één samenhangend onderdeel dat een ontwikkelaar met een klein taalmodel in 1 tot 3 korte bestanden (elk maximaal 150 regels) kan bouwen, zoals één component, één store, één API-route of één dunne pagina. Eén ticket bevat nooit een pagina én een store én meerdere componenten tegelijk: begin met de store of logica, bouw daarna de componenten en pas daarna de pagina die ze samenbrengt, elk als eigen ticket. Splits grote onderdelen liever in meerdere tickets. Maak liever 10 kleine tickets dan 4 grote. De app gebruikt Nuxt file-based routing: elk scherm is een eigen pagina in app/pages, dus plan elke pagina als apart ticket. Geef per ticket een titel en maximaal 4 toetsbare acceptatiecriteria. Schrijf in de taal van de productbrief.',
      { brief: build.brief }, ticketSchema, { trace },
    )
    if (!Array.isArray(tickets) || !tickets.length || tickets.length > 30 || !tickets.every(
      ticket => typeof ticket?.title === 'string' && ticket.title.trim() && Array.isArray(ticket.criteria)
        && ticket.criteria.length > 0 && ticket.criteria.every((criterion: unknown) => typeof criterion === 'string' && criterion.trim()),
    )) throw new Error('De planner gaf ongeldige tickets terug.')
    transaction(() => {
      const updated = db.prepare("UPDATE builds SET status = 'planned', tickets = ? WHERE id = ? AND status = 'queued'")
        .run(JSON.stringify(tickets), build.id)
      if (updated.changes) {
        log(build.project_id, 'Project Manager maakte ' + tickets.length + ' tickets.')
        activity(trace.agent, trace.projectId, tickets.length + ' tickets opgeslagen op het bord.')
      } else {
        activity(trace.agent, trace.projectId, 'Planning is heropend. Resultaat vervallen.')
      }
    })
  } catch (error) {
    transaction(() => {
      const updated = db.prepare("UPDATE builds SET status = 'failed', error = ? WHERE id = ? AND status = 'queued'")
        .run(error instanceof Error ? error.message : 'Onbekende planningsfout', build.id)
      if (updated.changes) {
        log(build.project_id, 'Planning mislukt.')
        activity(trace.agent, trace.projectId, 'Planning mislukt. Zie het ticketbord voor de foutmelding.')
      }
    })
  }
}

if (process.argv.includes('--retry-failed')) {
  db.prepare("UPDATE builds SET status = 'queued', error = NULL WHERE status = 'failed'").run()
}
// De GPU-limiet gaat bij elk einde van de worker terug naar de macOS-standaard. Een crash van een vorige run herstellen we nu.
await gpuLimit.resetIfStale()
installGpuSafety(gpuLimit, process, undefined, unloadCurrent)
let stopping = false
process.on('SIGINT', () => { stopping = true })
process.on('SIGTERM', () => { stopping = true })
const config = loadConfig()
console.log('Night Shift luistert naar goedgekeurde bouwopdrachten.')
console.log('Ollama: ' + (process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434') + ' · modelladder: ' + config.ladder.steps.map(step => step.model + '@' + step.contextTokens + (step.raisedGpuLimit ? '+GPU' : '')).join(' → '))
console.log('GPU-limiet: ' + (gpuLimit.active ? 'actief (max ' + config.gpuLimit.limitMb + ' MB, wordt altijd teruggezet)' : 'uit') + ' · Stop met Ctrl+C.')
// Na een herstart eerst de volgorde van de tickets herstellen: mislukte tickets komen weer vooraan.
for (const resumed of resumeQueue(db, (projectId, message) => { log(projectId, message); activity('Developer', projectId, message) })) {
  console.log('Hervat: tickets ' + resumed.tickets.join(', ') + ' staan weer in de wachtrij, in volgorde.')
}
let idleSince = Date.now()
let lastIdleNotice = 0
let lastPrCheck = 0
let waitingOn: { ticket: number; url: string }[] = []

while (!stopping) {
  // A queued brief stays queued until the result is saved. An interrupted request can be repeated.
  // Een ticket in Review wacht op de merge van zijn PR in master. Pas daarna start het volgende ticket.
  if (Date.now() - lastPrCheck >= 20_000) { lastPrCheck = Date.now(); waitingOn = await syncPullRequests() }
  const build = db.prepare("SELECT id, project_id, brief FROM builds WHERE status = 'queued' ORDER BY rowid LIMIT 1").get()
  if (build) await plan({ id: String(build.id), project_id: String(build.project_id), brief: String(build.brief) })
  else if (await executeTicket()) idleSince = Date.now()
  else {
    // Zonder werk meldt de worker elke minuut dat hij nog wacht.
    if (Date.now() - lastIdleNotice >= 60_000) {
      const since = Math.round((Date.now() - idleSince) / 1000)
      console.log('[' + new Date().toISOString() + '] ' + (waitingOn.length
        ? 'Wacht op merge in master: ' + waitingOn.map(entry => 'ticket ' + entry.ticket + ' ' + entry.url).join(', ') + ' (al ' + since + ' s). Daarna start het volgende ticket.'
        : 'Wacht op werk: geen goedgekeurde brief of ticket in de wachtrij (al ' + since + ' s).'))
      lastIdleNotice = Date.now()
    }
    await delay(1000)
  }
}
