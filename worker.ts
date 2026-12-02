import { executeTicket } from './shared/developer.ts'
import { activity } from './shared/activity.ts'
import { hasBriefBody } from './shared/brief.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { db, log, transaction } from './shared/db.ts'
import { ask, unloadCurrent } from './shared/model.ts'
import { gpuLimit, installGpuSafety } from './shared/gpu-limit.ts'
import { loadConfig } from './shared/config.ts'
import { syncWorkerPullRequests } from './shared/pr-gate.ts'
import { resumeQueue } from './shared/resume.ts'
import { AbortedError, requestAbort, resetAbort, wasAborted } from './shared/abort.ts'
import { getControl, setControl } from './shared/control.ts'
import { isTicketList, lintAll, normalizeTicket } from './shared/ticket-quality.ts'

const ticketSchema = {
  type: 'array', minItems: 1, maxItems: 30,
  items: {
    type: 'object', required: ['title', 'criteria', 'files'],
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 160 },
      criteria: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', minLength: 1, maxLength: 240 } },
      files: {
        type: 'array', minItems: 1, maxItems: 3,
        items: { type: 'object', required: ['path', 'purpose'], properties: {
          path: { type: 'string' }, purpose: { type: 'string' }, exports: { type: 'array', items: { type: 'string' } },
        } },
      },
    },
  },
}

const pmRules = 'Projectstructuur (Nuxt 4, TypeScript, Pinia, Vitest): app/pages/<naam>.vue (een scherm, dun, maximaal 60 regels), app/components/<Naam>.vue, app/stores/<naam>.ts (Pinia, export const useNaamStore), app/composables/useNaam.ts, lib/<naam>.ts (pure functies), shared/<naam>.ts (types die app en server delen), server/api/<naam>.get.ts. Paden beginnen altijd met app/, lib/, shared/ of server/. Nooit store/ of pages/ aan de reporoot. ' +
  'Schrijf elk acceptatiecriterium waar mogelijk als een voorbeeldaanroep met verwachte uitkomst, bijvoorbeeld “readTasks() geeft [] als localStorage leeg is” of “addTask(tasks, titel) geeft een nieuwe lijst met de taak achteraan”. Een ticket met één functie per criterium is beter dan een ticket met veel functies. Regels voor elk ticket: (1) het ticket levert één onderdeel en 1 tot 3 bestanden, elk maximaal 150 regels; (2) een pagina, een store en een component horen in aparte tickets, in die volgorde: eerst shared types en lib/store, dan componenten, als laatste de pagina die ze gebruikt; (3) geef in files elk bestand met exact pad, een doel van één zin en de exportnamen die andere bestanden gebruiken (een type dat meerdere bestanden delen wordt geëxporteerd door het bestand dat het definieert); (4) noem bestanden en namen die vorige tickets al maakten en gebruik die opnieuw in plaats van nieuwe te verzinnen; (5) elk acceptatiecriterium is een enkele toetsbare zin over zichtbaar gedrag of een functieresultaat, met concrete namen en waarden, en bevat geen woorden als goed, correct, snel, etc. of bijvoorbeeld; (6) opslag in de browser is localStorage, en omdat Nuxt ook op de server rendert wordt localStorage alleen gelezen en geschreven in de browser (onMounted of import.meta.client), nooit tijdens het opzetten van de store; (7) schrijf geen vage criteria zoals zonder crashen of zonder foutmeldingen; zeg welke tekst of welk resultaat verschijnt; (8) een ticket steunt alleen op tickets die eerder in de lijst staan; (9) elk criterium over gedrag zegt wanneer het gebeurt en waar het resultaat zichtbaar is, bijvoorbeeld “na een klik op Toevoegen met een deadline in het verleden toont het formulier de tekst ‘Deadline kan niet in het verleden staan’ en wordt de taak niet aan de store toegevoegd”; schrijf niet “als de deadline in het verleden ligt” zonder te zeggen of dat bij invoer of bij verzenden is. Maak liever 10 kleine tickets dan 4 grote. Schrijf in de taal van de productbrief.'

async function plan(build: { id: string; project_id: string; brief: string }) {
  const trace = { agent: 'Project Manager', projectId: build.project_id }
  activity(trace.agent, trace.projectId, 'Pakt goedgekeurde brief op voor ticketplanning.')
  try {
    if (!hasBriefBody(build.brief)) throw new Error('Deze productbrief heeft geen uitgewerkte inhoud. Heropen de brief en vul de eisen aan.')
    // Zonder denkproces en met een begrensd antwoord: een planning van twaalf tickets past ruim in 6000 tokens. Een lus kan niet eindeloos doorgaan.
    const trace0 = { trace, think: false, maxTokens: 6000, timeoutMs: 600_000 }
    const draft: unknown = await ask(
      'Je bent de Project Manager van Night Shift. Zet de goedgekeurde brief om in concrete tickets, in uitvoeringsvolgorde. De tickets worden uitgevoerd door een klein taalmodel van 9 miljard parameters dat één bestand tegelijk schrijft en maar een klein contextvenster heeft. Alles wat het moet weten staat dus in het ticket. ' + pmRules,
      { brief: build.brief }, ticketSchema, trace0,
    )
    if (!isTicketList(draft)) throw new Error('De planner gaf ongeldige tickets terug.')
    let current = draft.map(normalizeTicket)
    // Kritische ronde: de PM beoordeelt zijn eigen plan met de regels en de gevonden problemen en verbetert het. Maximaal drie rondes.
    for (let round = 1; round <= 3; round++) {
      const problems = lintAll(current, build.brief)
      if (!problems.length) break
      activity(trace.agent, trace.projectId, 'Kritische controle ronde ' + round + ': ' + problems.length + ' punt(en) om te verbeteren.')
      const revised = await ask(
        'Je bent de kritische reviewer van de Project Manager. Verbeter de ticketlijst. Los elk gevonden probleem op: splits te grote tickets, corrigeer paden, maak criteria concreet en toetsbaar, en houd de volgorde zo dat een ticket alleen op eerdere tickets steunt. Behoud wat goed is en voeg niets toe dat niet in de brief staat. ' + pmRules,
        { brief: build.brief, tickets: current, problemen: problems }, ticketSchema, trace0,
      )
      // Een verbetering mag splitsen, maar nooit samenvoegen of eisen laten vallen.
      if (!isTicketList(revised) || revised.length < current.length) { activity(trace.agent, trace.projectId, 'Verbeterde lijst afgewezen (' + (isTicketList(revised) ? revised.length + ' in plaats van ' + current.length + ' tickets' : 'ongeldig') + ').'); continue }
      current = revised.map(normalizeTicket)
    }
    const remaining = lintAll(current, build.brief)
    if (remaining.length) activity(trace.agent, trace.projectId, 'Na de kritische controle blijven ' + remaining.length + ' opmerking(en) staan: ' + remaining.slice(0, 3).join(' | ').slice(0, 400))
    const tickets = current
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
    // Een afgebroken planning blijft in de wachtrij en wordt na Start opnieuw opgepakt.
    if (error instanceof AbortedError || wasAborted()) { activity(trace.agent, trace.projectId, 'Planning afgebroken door de gebruiker.'); return }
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
// Na een herstart begint de worker gepauzeerd. Het dashboard heeft een Start-knop; met --start of NIGHTSHIFT_AUTOSTART=1 begint hij meteen.
const autoStart = process.argv.includes('--start') || process.env.NIGHTSHIFT_AUTOSTART === '1'
setControl('paused', autoStart ? '0' : '1')
setControl('abort', '')
setControl('alive', String(Date.now()))
console.log(autoStart ? 'Autostart: de worker begint meteen.' : 'Gepauzeerd: druk op Start in het dashboard (of start met pnpm worker --start).')
let working = false
// Elke seconde: laat zien dat de worker leeft en luister naar de Afbreken-knop.
const control = setInterval(() => {
  setControl('alive', String(Date.now()))
  if (getControl('abort')) {
    setControl('abort', '')
    setControl('paused', '1')
    if (working) { console.log('[' + new Date().toISOString() + '] Afbreken aangevraagd door de gebruiker.'); requestAbort() }
  }
}, 1000)
let lastPausedNotice = 0
let idleSince = Date.now()
let lastIdleNotice = 0
let lastPrCheck = 0
let waitingOn: { ticket: number; url: string }[] = []

while (!stopping) {
  // A queued brief stays queued until the result is saved. An interrupted request can be repeated.
  // Een ticket in Review wacht op de merge van zijn PR in master. Pas daarna start het volgende ticket.
  if (Date.now() - lastPrCheck >= 20_000) { lastPrCheck = Date.now(); waitingOn = await syncWorkerPullRequests(getControl('paused') === '1') }
  const build = db.prepare("SELECT id, project_id, brief FROM builds WHERE status = 'queued' ORDER BY rowid LIMIT 1").get()
  // Planning mag altijd door. Tickets uitvoeren gebeurt pas na Start.
  if (!build && getControl('paused') === '1') {
    if (Date.now() - lastPausedNotice >= 60_000) { console.log('[' + new Date().toISOString() + '] Gepauzeerd. Druk op Start in het dashboard.'); lastPausedNotice = Date.now() }
    await delay(1000)
    continue
  }
  working = true
  try {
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
  } finally {
    working = false
    if (wasAborted()) { resetAbort(); console.log('[' + new Date().toISOString() + '] Afgebroken. Druk op Start om verder te gaan.') }
  }
}
clearInterval(control)
