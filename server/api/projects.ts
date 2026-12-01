import { activity } from '../../shared/activity'
import { hasBriefBody } from '../../shared/brief'
import { randomUUID } from 'node:crypto'
import { db, log, project, transaction } from '../../shared/db'
import { ask, type ChatMessage } from '../../shared/model'
import { setControl } from '../../shared/control'

// Een lopend ticket blokkeert altijd. Wachtende tickets blokkeren alleen als een draaiende, niet-gepauzeerde worker ze zo oppakt.
// Bij een gepauzeerde of afwezige worker zijn ze niet bezig: ze gaan dan terug naar Te doen.
function executionBusy(projectId: string, build: { id: string; runs: { status: unknown }[] }) {
  if (build.runs.some(run => run.status === 'running')) return true
  const worker = project(projectId)?.worker
  if (build.runs.some(run => run.status === 'queued') && worker?.online && !worker.paused) return true
  db.prepare("DELETE FROM ticket_runs WHERE build_id = ? AND status = 'queued'").run(build.id)
  return false
}

export default defineEventHandler(async (event) => {
  if (event.method === 'GET') {
    const { id } = getQuery(event)
    if (typeof id !== 'string') return db.prepare('SELECT id, title FROM projects ORDER BY rowid DESC').all()
    return project(id) ?? fail(404, 'Project bestaat niet.')
  }

  if (event.method !== 'POST') fail(405, 'Methode niet ondersteund.')
  const body = await readBody(event)
  if (body?.action === 'create') {
    const title = requiredText(body.title, 120)
    const id = randomUUID()
    transaction(() => {
      db.prepare('INSERT INTO projects (id, title) VALUES (?, ?)').run(id, title)
      log(id, 'Project aangemaakt.')
    })
    return project(id)
  }

  const id = requiredText(body?.id, 100)
  const current = project(id) ?? fail(404, 'Project bestaat niet.')
  if (body.action === 'delete-project') {
    return transaction(() => {
      const latest = project(id) ?? fail(404, 'Project bestaat niet.')
      if (latest.build?.runs.some(run => run.status === 'queued' || run.status === 'running')) {
        fail(409, 'Wacht tot de ticketuitvoering is gestopt.')
      }
      if (latest.build) {
        db.prepare('DELETE FROM ticket_runs WHERE build_id = ?').run(latest.build.id)
        db.prepare('DELETE FROM github_builds WHERE build_id = ?').run(latest.build.id)
        db.prepare('DELETE FROM builds WHERE id = ?').run(latest.build.id)
      }
      db.prepare('DELETE FROM events WHERE project_id = ?').run(id)
      db.prepare('DELETE FROM projects WHERE id = ?').run(id)
      return { deleted: true }
    })
  }
  if (['worker-start', 'worker-pause', 'worker-abort'].includes(body.action)) {
    if (body.action === 'worker-start') { setControl('paused', '0'); log(id, 'Worker gestart via het dashboard.') }
    else if (body.action === 'worker-pause') { setControl('paused', '1'); log(id, 'Worker gepauzeerd: het lopende ticket wordt nog afgemaakt.') }
    else { setControl('paused', '1'); setControl('abort', String(Date.now())); log(id, 'Afbreken aangevraagd: het lopende ticket stopt en gaat terug naar de wachtrij.') }
    return project(id)
  }
  if (['execute-ticket', 'execute-all', 'edit-ticket', 'accept-ticket'].includes(body.action)) {
    return transaction(() => {
      const latest = project(id)?.build
      if (!latest || latest.id !== body.buildId || latest.status !== 'planned') fail(409, 'De planning is intussen gewijzigd.')
      if (executionBusy(id, latest)) fail(409, 'Wacht tot de uitvoering is gestopt.')
      latest.runs = latest.runs.filter(run => run.status !== 'queued')
      const index = body.ticketIndex
      if (body.action === 'execute-all' && body.github && !latest.github) {
        const name = requiredText(body.github.name, 80)
        const description = requiredText(body.github.description, 300)
        if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) fail(400, 'Gebruik letters, cijfers en streepjes voor de reponaam.')
        db.prepare('INSERT INTO github_builds (build_id, name, description) VALUES (?, ?, ?)').run(latest.id, name, description)
        db.prepare("DELETE FROM ticket_runs WHERE build_id = ?").run(latest.id)
        log(id, 'GitHub-oplevering gekozen. Alle tickets worden in één Nuxt-project gebouwd.')
        latest.runs.length = 0
      }
      const all = body.action === 'execute-all'
      if (!all && (!Number.isInteger(index) || !latest.tickets[index])) fail(400, 'Ongeldig ticket.')
      const existing = latest.runs.find(run => run.ticket_index === index)

      if (body.action === 'edit-ticket') {
        const title = requiredText(body.title, 160)
        const criteria = requiredText(body.criteria, 12_000).split('\n').map(line => line.trim()).filter(Boolean)
        const previous = latest.tickets[index]
        if (title !== previous.title || JSON.stringify(criteria) !== JSON.stringify(previous.criteria)) {
          latest.tickets[index] = { ...previous, title, criteria }
          db.prepare('UPDATE builds SET tickets = ? WHERE id = ?').run(JSON.stringify(latest.tickets), latest.id)
          db.prepare('DELETE FROM ticket_runs WHERE build_id = ? AND ticket_index = ?').run(latest.id, index)
          log(id, 'Ticket aangepast: ' + title)
        }
      } else if (body.action === 'accept-ticket') {
        if (existing?.status !== 'review') fail(409, 'Dit ticket ligt nog niet ter review.')
        if (existing.pr_url) fail(409, 'Merge de PR op GitHub. Night Shift ziet dat vanzelf.')
        db.prepare("UPDATE ticket_runs SET status = 'done' WHERE id = ?").run(existing.id)
        log(id, 'Ticket goedgekeurd: ' + latest.tickets[index].title)
      } else {
        const pending = all ? latest.tickets.map((_: unknown, number: number) => number) : [index]
        const runnable = pending.filter((number: number) =>
          !latest.runs.some(run => run.ticket_index === number && !['failed', 'needs-human', 'blocked-infra', 'aborted'].includes(String(run.status))))
        if (!runnable.length) fail(409, 'Er zijn geen open tickets om uit te voeren.')
        const queue = db.prepare(`INSERT INTO ticket_runs (id, build_id, ticket_index, status) VALUES (?, ?, ?, 'queued')
          ON CONFLICT (build_id, ticket_index) DO UPDATE SET id = excluded.id, status = 'queued'`)
        for (const number of runnable) queue.run(randomUUID(), latest.id, number)
        // Een expliciete keuze om te starten of te hervatten heft de pauze op.
        setControl('paused', '0')
        log(id, runnable.length + ' ticket(s) klaargezet voor de Developer.')
      }
      return project(id)
    })
  }
  if (body.action === 'reopen') {
    return transaction(() => {
      const latest = project(id)
      if (!latest?.build || latest.build.id !== body.buildId) fail(409, 'De planning is intussen gewijzigd.')
      if (executionBusy(id, latest.build)) fail(409, 'Wacht tot het ticket is uitgevoerd, of druk op Afbreken.')
      db.prepare('DELETE FROM ticket_runs WHERE build_id = ?').run(latest.build.id)
      db.prepare('DELETE FROM github_builds WHERE build_id = ?').run(latest.build.id)
      db.prepare('DELETE FROM builds WHERE id = ?').run(latest.build.id)
      db.prepare('UPDATE projects SET brief = ?, revision = revision + 1 WHERE id = ?')
        .run(latest.build.brief, id)
      log(id, 'Productbrief heropend. De vorige planning is vervallen.')
      return project(id)
    })
  }
  if (current.build) fail(409, 'Voor dit project staat al een bouwopdracht klaar.')

  if (body.action === 'approve') {
    const brief = requiredText(body.brief, 24000)
    if (!hasBriefBody(brief)) fail(400, 'Vul de productbrief aan met de gewenste functies en acceptatiecriteria.')
    if (!current.brief) fail(409, 'Bespreek eerst een productbrief met de PM.')
    return transaction(() => {
      if (project(id)?.revision !== body.revision || project(id)?.build) fail(409, 'Het project is intussen gewijzigd.')
      db.prepare('INSERT INTO builds (id, project_id, brief) VALUES (?, ?, ?)').run(randomUUID(), id, brief)
      log(id, 'Productbrief goedgekeurd. Planning staat klaar.')
      return project(id)
    })
  }

  if (body.action !== 'chat') fail(400, 'Onbekende actie.')
  const message = requiredText(body.message, 8000)
  const messages: ChatMessage[] = [...current.messages, { role: 'user', content: message }]
  // Keep legacy incomplete replies visible in the UI, but out of the model conversation.
  const history = messages.filter(entry => entry.role !== 'assistant' || !entry.content.trimEnd().endsWith(':'))
  const result = await getProductReply(id, { title: current.title, brief: current.brief }, history)
  const text = result.text.trim()
  return transaction(() => {
    if (project(id)?.revision !== current.revision || project(id)?.build) fail(409, 'Het project is intussen gewijzigd.')
    db.prepare('UPDATE projects SET messages = ?, brief = ?, revision = revision + 1 WHERE id = ?')
      .run(JSON.stringify([...messages, { role: 'assistant', content: text }]), result.kind === 'brief' ? text : null, id)
    const detail = result.kind === 'brief' ? 'Productbrief opgeslagen.' : 'Vraag opgeslagen.'
    log(id, result.kind === 'brief' ? 'Product Manager stelde een brief voor.' : 'Product Manager stelde een vraag.')
    activity('Product Manager', id, detail)
    return project(id)
  })
})

function fail(statusCode: number, statusMessage: string): never {
  throw createError({ statusCode, statusMessage })
}

function requiredText(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(400, 'Vul een geldige tekst in.')
  return value.trim()
}

async function getProductReply(projectId: string, context: object, history: ChatMessage[]) {
  const instructions = [
    'Je bent de Product Manager voor de app in de projectgegevens. Gebruik de taal van de gebruiker.',
    'Als een belangrijke keuze nog openstaat, kies question en zet één concrete vraag in question.',
    'Zodra de kern duidelijk is, kies brief. Zet het doel in goal, de gebruikersflows in flows en de toetsbare acceptatiecriteria in criteria.',
    'Gebruik korte afzonderlijke zinnen. Bij question mogen goal, flows en criteria leeg zijn. Bij brief mag question leeg zijn.',
    'Behoud de reeds afgesproken eisen en verwerk nieuwe feedback.',
  ].join(' ')
  const list = { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 600 } }
  const schema = {
    type: 'object',
    required: ['kind', 'question', 'goal', 'flows', 'criteria'],
    properties: {
      kind: { enum: ['question', 'brief'] },
      question: { type: 'string', maxLength: 500 },
      goal: { type: 'string', maxLength: 600 },
      flows: list,
      criteria: list,
    },
  }

  const trace = { agent: 'Product Manager', projectId }
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) activity(trace.agent, projectId, 'Antwoord was onvolledig. Nieuwe poging.')
    let reply: unknown
    try {
      const prompt = attempt === 0 ? instructions : instructions + ' Vul de velden voor het gekozen type in. Gebruik minstens één flow en één acceptatiecriterium bij een brief.'
      reply = await ask(prompt, context, schema, { history, think: false, trace })
    } catch {
      fail(502, 'Ollama gaf geen bruikbaar antwoord. Controleer de server en het model en probeer opnieuw.')
    }

    const result = reply as { kind?: unknown; question?: unknown; goal?: unknown; flows?: unknown; criteria?: unknown } | null
    const question = cleanLine(result?.question, 500)
    if (result?.kind === 'question' && question.split(/\s+/).length >= 4) {
      return { kind: 'question' as const, text: question.endsWith('?') ? question : question.replace(/[.!]+$/, '') + '?' }
    }
    const goal = cleanLine(result?.goal, 600)
    const flows = cleanList(result?.flows)
    const criteria = cleanList(result?.criteria)
    if (result?.kind === 'brief' && goal && flows.length && criteria.length) {
      const text = ['## Doel', goal, '', '## Gebruikersflows', ...flows.map(item => '- ' + item),
        '', '## Acceptatiecriteria', ...criteria.map(item => '- ' + item)].join('\n')
      if (hasBriefBody(text)) return { kind: 'brief' as const, text }
    }
  }

  activity(trace.agent, projectId, 'Geen bruikbare vraag of brief ontvangen.')
  fail(502, 'De PM formuleerde geen volledige vraag of productbrief. Probeer opnieuw.')
}

function cleanLine(value: unknown, limit: number) {
  return typeof value === 'string' && value.length <= limit ? value.trim().replace(/\s+/g, ' ') : ''
}

function cleanList(value: unknown) {
  if (!Array.isArray(value) || value.length > 12) return []
  return value.map(item => cleanLine(item, 600)).filter(Boolean)
}
