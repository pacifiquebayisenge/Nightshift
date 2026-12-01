import { allowed } from './build-config.ts'

export type TicketFile = { path: string; purpose: string; exports?: string[] }
export type PlannedTicket = { title: string; criteria: string[]; files?: TicketFile[] }

// Volgorde waarin bestanden geschreven worden: wat anderen importeren komt eerst.
const layers = [/^shared\//, /^server\//, /^lib\//, /^app\/stores\//, /^app\/composables\//, /^app\/components\//, /^app\/layouts\//, /^app\/pages\//, /^app\//]
const layerOf = (path: string) => { const index = layers.findIndex(layer => layer.test(path)); return index < 0 ? layers.length : index }

// De PM schrijft soms Nuxt 3-paden of paden zonder app/. Herstel ze deterministisch.
export function normalizePath(path: string) {
  let value = path.trim().replace(/^\.?\//, '').replace(/^`|`$/g, '')
  value = value.replace(/^(?:src\/)/, 'app/')
  value = value.replace(/^(?:store|stores)\//, 'app/stores/')
  if (/^(?:pages|components|composables|layouts|middleware|plugins|assets)\//.test(value)) value = 'app/' + value
  return value
}

// Pad in lopende tekst (titel en criteria) herstellen zonder de rest van de zin aan te raken.
export function normalizeText(text: string) {
  return text
    .replace(/(^|[\s`'"(])(?:store|stores)\/([\w./-]+)/g, '$1app/stores/$2')
    .replace(/(^|[\s`'"(])(pages|components|composables|layouts|middleware|plugins)\/([\w./-]+)/g, '$1app/$2/$3')
}

const vague = [
  [/zonder (?:crash|fout|error)/i, 'Noem geen "zonder crashen of fouten": beschrijf wat de gebruiker ziet of wat een functie teruggeeft.'],
  [/foutmelding(?:en)?\b/i, 'Noem geen algemene "foutmeldingen": zeg welke tekst bij welke invoer verschijnt.'],
  [/lokale (?:omgeving|opslag)|lokaal opgeslagen/i, 'Zeg expliciet "localStorage in de browser" in plaats van "lokale omgeving".'],
  [/\b(?:goed|correct|juist|netjes|mooi|snel|vlot|gebruiksvriendelijk|intuïtief|responsive|robuust)\s+(?:werk|functioneer|laden|weergeven|werkt)/i, 'Vermijd vage woorden zoals goed, correct of snel: maak het toetsbaar met een concreet gedrag.'],
  [/\betc\b\.?|enzovoort|en zo verder|bijvoorbeeld|bijv\./i, 'Vermijd "etc." en "bijvoorbeeld": noem exact wat er moet gebeuren.'],
] as const

export function normalizeTicket(ticket: PlannedTicket): PlannedTicket {
  const files = ticket.files?.map(file => ({ ...file, path: normalizePath(file.path) }))
    .filter((file, index, all) => all.findIndex(other => other.path === file.path) === index)
    .sort((a, b) => layerOf(a.path) - layerOf(b.path))
  return {
    title: normalizeText(ticket.title).trim(),
    criteria: ticket.criteria.map(criterion => normalizeText(criterion).trim()).filter(Boolean),
    ...(files?.length ? { files } : {}),
  }
}

// Geeft alle problemen die de PM moet oplossen. Een leeg resultaat betekent: goed genoeg voor een klein model.
export function lintTicket(ticket: PlannedTicket): string[] {
  const problems: string[] = []
  const files = ticket.files ?? []
  if (ticket.title.length > 80) problems.push('Titel is langer dan 80 tekens.')
  if (ticket.criteria.length < 1 || ticket.criteria.length > 4) problems.push('Geef 1 tot 4 acceptatiecriteria (nu ' + ticket.criteria.length + ').')
  for (const criterion of ticket.criteria) {
    if (criterion.length > 220) problems.push('Criterium is te lang (maximaal 220 tekens): "' + criterion.slice(0, 50) + '…"')
    for (const [pattern, advice] of vague) if (pattern.test(criterion)) { problems.push(advice + ' Criterium: "' + criterion.slice(0, 80) + '"'); break }
  }
  if (!files.length) problems.push('Geef de bestanden van dit ticket in files, met exacte paden, doel en exports.')
  if (files.length > 3) problems.push('Maximaal 3 bestanden per ticket (nu ' + files.length + '). Splits het ticket.')
  for (const file of files) {
    if (!allowed(file.path) || file.path.startsWith('tests/')) problems.push('Pad ' + file.path + ' is niet toegestaan. Gebruik app/, server/, shared/ of lib/ in de Nuxt 4-structuur, geen tests.')
    if (!file.purpose?.trim()) problems.push('Bestand ' + file.path + ' heeft geen doel.')
  }
  if (files.length && files.every(file => /(?:^|\/)types?\.ts$|^shared\/[\w-]*types?[\w-]*\.ts$/.test(file.path))) problems.push('Een ticket met alleen types heeft niets om te testen. Voeg de eerste functie of store toe die de types gebruikt, of neem de types op in dat ticket.')
  const has = (pattern: RegExp) => files.some(file => pattern.test(file.path))
  if (has(/^app\/pages\//) && has(/^app\/stores\//)) problems.push('Een pagina en een store horen in aparte tickets: bouw eerst de store, dan de pagina.')
  if (files.filter(file => /^app\/pages\//.test(file.path)).length > 1) problems.push('Maximaal één pagina per ticket.')
  if (files.filter(file => /^app\/components\//.test(file.path)).length > 2) problems.push('Maximaal twee componenten per ticket.')
  return problems
}

// Een brief met veel eisen kan niet in één ticket. Elk ticket mag ongeveer drie eisen dekken.
export function minimumTickets(brief: string) {
  // Tel de eisen in flows, schermen en criteria. Zonder kopjes telt elke opsomming.
  let counting = false
  let sections = false
  let items = 0
  let all = 0
  for (const line of brief.split('\n')) {
    if (/^#+\s/.test(line)) { sections = true; counting = /flows|schermen|acceptatie/i.test(line); continue }
    if (/^\s*(?:[-*•]|\d+[.)])\s+\S/.test(line)) { all++; if (counting) items++ }
  }
  const count = sections && items ? items : all
  return count >= 4 ? Math.max(2, Math.ceil(count / 3)) : 1
}

export function lintAll(tickets: PlannedTicket[], brief = '') {
  const minimum = minimumTickets(brief)
  const count = tickets.length < minimum
    ? ['Te weinig tickets: de brief heeft veel eisen en flows, maar je maakte ' + tickets.length + ' ticket(s). Maak minstens ' + minimum + ' kleine tickets, elk met één onderdeel, en laat geen eis weg.']
    : []
  return [...count, ...tickets.flatMap((ticket, index) => lintTicket(ticket).map(problem => 'Ticket ' + (index + 1) + ' (' + ticket.title.slice(0, 50) + '): ' + problem))]
}

export function isTicketList(value: unknown): value is PlannedTicket[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 30 && value.every(ticket =>
    typeof ticket?.title === 'string' && ticket.title.trim() && Array.isArray(ticket.criteria) && ticket.criteria.length > 0
    && ticket.criteria.every((criterion: unknown) => typeof criterion === 'string' && criterion.trim())
    && (ticket.files === undefined || (Array.isArray(ticket.files) && ticket.files.every((file: unknown) => typeof (file as TicketFile)?.path === 'string' && typeof (file as TicketFile).purpose === 'string'))))
}

// Een ticket met een store, component, pagina of composable vraagt meer van een model dan een type of pure functie.
export function isHeavyTicket(files?: { path: string }[]) {
  return (files ?? []).some(file => /^app\/(?:stores|components|pages|composables|layouts)\//.test(file.path) || file.path.endsWith('.vue'))
}
