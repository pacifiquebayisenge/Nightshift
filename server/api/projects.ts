import { activity } from '../../shared/activity'
import { hasBriefBody } from '../../shared/brief'
import { randomUUID } from 'node:crypto'
import { db, log, project, transaction } from '../../shared/db'
import { ask, type ChatMessage } from '../../shared/model'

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
  if (body.action === 'reopen') {
    return transaction(() => {
      const latest = project(id)
      if (!latest?.build || latest.build.id !== body.buildId) fail(409, 'De planning is intussen gewijzigd.')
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
  const instructions = 'Je bent de Product Manager in Night Shift. Bespreek de app uit de projectgegevens en het gesprek. Antwoord in de taal van de gebruiker. Stel bij een open productkeuze meteen één concrete vraag die eindigt op een vraagteken. Zet de volledige vraag in text, zonder begroeting of voorwoord. Gebruik kind question voor een vraag. Zodra de kern duidelijk is, gebruik kind brief en zet de volledige productbrief in text. Schrijf het doel, concrete gebruikersflows en toetsbare acceptatiecriteria. Een titel alleen is onvoldoende. Werk de brief bij op basis van feedback. Bouw nog niets.'
  const schema = {
    type: 'object',
    required: ['kind', 'text'],
    properties: {
      kind: { enum: ['question', 'brief'] },
      text: { type: 'string', minLength: 1, maxLength: 24000 },
    },
  }

  const trace = { agent: 'Product Manager', projectId }
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) activity(trace.agent, projectId, 'Antwoord was onvolledig. Nieuwe poging.')
    let reply: unknown
    try {
      const prompt = attempt === 0 ? instructions : instructions + ' Je vorige antwoord was onbruikbaar. Schrijf de concrete vraag of de volledige productbrief uit. Voeg bij een brief de inhoud en acceptatiecriteria toe.'
      reply = await ask(prompt, context, schema, { history, think: false, trace })
    } catch {
      fail(502, 'Ollama gaf geen bruikbaar antwoord. Controleer de server en het model en probeer opnieuw.')
    }

    const result = reply as { kind?: string; text?: string } | null
    if (typeof result?.text !== 'string' || !result.text.trim() || result.text.length > 24000) continue
    if ((result.kind === 'brief' && hasBriefBody(result.text)) || (result.kind === 'question' && result.text.trim().endsWith('?'))) {
      return { kind: result.kind, text: result.text }
    }
  }

  activity(trace.agent, projectId, 'Geen bruikbare vraag of brief ontvangen.')
  fail(502, 'De PM formuleerde geen volledige vraag of productbrief. Probeer opnieuw.')
}
