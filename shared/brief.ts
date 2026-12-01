export function hasBriefBody(text: string) {
  const body = text.split('\n').map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .join(' ')
  return body.split(/\s+/).length >= 8
}

export type BriefFields = { goal: string; dataModel: string[]; screens: string[]; flows: string[]; rules: string[]; criteria: string[]; outOfScope: string[] }

// De brief heeft vaste kopjes zodat de Project Manager er concrete tickets uit kan halen.
export function composeBrief(fields: BriefFields) {
  const section = (title: string, items: string[]) => items.length ? ['', '## ' + title, ...items.map(item => '- ' + item)] : []
  return ['## Doel', fields.goal, ...section('Gegevensmodel', fields.dataModel), ...section('Schermen', fields.screens),
    ...section('Gebruikersflows', fields.flows), ...section('Regels en randgevallen', fields.rules),
    ...section('Acceptatiecriteria', fields.criteria), ...section('Buiten scope', fields.outOfScope)].join('\n')
}

const vagueBrief = /\b(?:visueel|omringd|mogelijk|eventueel|zo nodig|passend|duidelijk(?:e)?|eenvoudig|overzichtelijk|mooi|netjes|gebruiksvriendelijk|intuïtief|snel|goed|correct|etc|bijvoorbeeld|bied functionaliteit)\b|\.\.\./i

// Geeft de gebreken die een brief te vaag maken voor een klein model dat er tickets uit moet halen.
export function lintBrief(fields: BriefFields) {
  const problems: string[] = []
  if (fields.dataModel.length < 1) problems.push('Het gegevensmodel ontbreekt: noem elke entiteit met veldnamen en types, bijvoorbeeld "Task: id (string), title (string), deadline (ISO-datum of null)".')
  if (fields.screens.length < 1) problems.push('De schermen ontbreken: noem per scherm de route en wat er staat (bijvoorbeeld "/ : lijst met taken en de knop Nieuwe taak").')
  if (fields.rules.length < 2) problems.push('Beschrijf regels en randgevallen: opslag (localStorage-sleutel), validatie met de exacte foutteksten, lege toestand en de definitie van "verlopen".')
  if (fields.criteria.length < 4) problems.push('Geef minstens 4 acceptatiecriteria.')
  if (fields.flows.some(flow => flow.includes('->'))) problems.push('Schrijf flows als korte genummerde zinnen met een gebruikersactie en het zichtbare resultaat, niet als een pijlenketen.')
  for (const line of [fields.goal, ...fields.flows, ...fields.rules, ...fields.criteria]) {
    if (vagueBrief.test(line)) problems.push('Vage formulering: "' + line.slice(0, 90) + '". Maak het concreet met namen, waarden of teksten.')
  }
  for (const criterion of fields.criteria) {
    if (!/["“'`]|\d|[A-Z][a-z]+[A-Z]/.test(criterion)) problems.push('Criterium zonder concrete waarde of tekst: "' + criterion.slice(0, 90) + '". Voeg een exacte tekst, waarde of voorbeeld toe.')
  }
  return problems.slice(0, 12)
}
