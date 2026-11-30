import { randomUUID } from 'node:crypto'
import { db, log, project, transaction } from '../../shared/db'
import { ask } from '../../shared/model'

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
  if (current.build) fail(409, 'Voor dit project staat al een bouwopdracht klaar.')

  if (body.action === 'approve') {
    const brief = requiredText(body.brief, 24000)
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
  const messages = [...current.messages, { role: 'user', content: message }]
  let reply: unknown
  try {
    reply = await ask(
      'Je bent de Product Manager van Night Shift. Bespreek de app in de taal van de gebruiker. Stel gerichte vragen over beslissingen die gedrag of scope beïnvloeden. Stel een productbrief voor zodra de kern duidelijk is, met flows en toetsbare acceptatiecriteria. Werk een bestaande brief bij wanneer de gebruiker feedback geeft. Geef in text de vraag of de volledige brief. Bouw nog niets.',
      { title: current.title, messages, brief: current.brief },
      { type: 'object', required: ['kind', 'text'], properties: {
        kind: { enum: ['question', 'brief'] }, text: { type: 'string', minLength: 1, maxLength: 24000 },
      } },
    )
  } catch {
    fail(502, 'Ollama gaf geen antwoord. Controleer of de server en het ingestelde model beschikbaar zijn en probeer opnieuw.')
  }
  const result = reply as { kind?: string; text?: string } | null
  if (!result || !['question', 'brief'].includes(result.kind ?? '') || typeof result.text !== 'string' || !result.text.trim() || result.text.length > 24000) {
    return fail(502, 'De PM gaf een antwoord met een onverwacht formaat. Probeer opnieuw.')
  }
  const text = result.text.trim()
  return transaction(() => {
    if (project(id)?.revision !== current.revision || project(id)?.build) fail(409, 'Het project is intussen gewijzigd.')
    db.prepare('UPDATE projects SET messages = ?, brief = ?, revision = revision + 1 WHERE id = ?')
      .run(JSON.stringify([...messages, { role: 'assistant', content: text }]), result.kind === 'brief' ? text : null, id)
    log(id, result.kind === 'brief' ? 'Product Manager stelde een brief voor.' : 'Product Manager stelde een vraag.')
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
