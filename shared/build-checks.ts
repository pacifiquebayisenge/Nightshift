import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import { dirname, join, relative, posix } from 'node:path'
import { allowed, availablePackages, maxFileChars, rootFiles, sourceDirectories, type PlannedFile } from './build-config.ts'
import { availableFor, readExtra } from './packages.ts'

// Controles en herstelhulp op bestanden. Geen model, Docker of Git.
export async function sourcePaths(workspace: string) {
  const directories = sourceDirectories.filter(dir => existsSync(join(workspace, dir)))
  return (await Promise.all(directories.map(async dir =>
    (await readdir(join(workspace, dir), { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(workspace.length + 1)),
  ))).flat().concat(rootFiles.filter(file => existsSync(join(workspace, file)))).filter(allowed).sort()
}

// Laat waarschuwingen, pnpm-regels en node_modules-stacktraces weg en begin bij de eerste echte fout.
export function cleanOutput(output: string) {
  const noise = [/^\[Vue\] Resolve plugin path failed/, /^\s*code: 'ERR_PACKAGE_PATH_NOT_EXPORTED'/, /UNDICI-EHPA|--trace-warnings/, /^\s*WARN\b/, /^\s+at\s/, /^Command failed:/, /^\s*ELIFECYCLE\b/, /^>\s+(?:@\s+)?(?:build|test)\b/, /^>\s+(?:nuxt build|vitest run\b)/]
  const lines = output.split('\n').filter(line => !noise.some(pattern => pattern.test(line)))
  const first = lines.findIndex(line => /\bERROR\b|\bError\b|\bFAIL\b|✗|×|\berror TS\d+/.test(line))
  return lines.slice(Math.max(first, 0)).join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n\}\s*$/, '').trim()
}

// Zelfde fout = dezelfde foutkop in hetzelfde bestand, ook als regelnummers, tijden of containernamen verschillen.
export function errorSignature(output: string) {
  const normalize = (text: string) => text
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b\d{1,2}:\d{2}:\d{2}\b/g, '')
    .replace(/\b\d+(?:\.\d+)?\s?m?s\b/g, '')
    .replace(/\s+/g, ' ').trim()
  const lines = output.split('\n').filter(line => !/^\s*(?:Start at|Duration)\b/.test(line) && !/^Command failed:/.test(line))
  const headlines = [...new Set(lines.filter(line => /^\s*(?:[A-Za-z]*Error\b|ERROR\b|\[[\w:-]+\])/.test(line)).map(normalize))]
  if (!headlines.length) return normalize(lines.join('\n')).slice(0, 600)
  return (headlines.join(' | ') + ' @ ' + (locatedPaths(output)[0] ?? '')).slice(0, 600)
}

export const locationPattern = /(?:^|[\s('"`])(?:file:\/\/)?(?:\/app\/)?((?:app|lib|tests)\/[\w./\[\]-]+\.(?:vue|ts|css))(?:\?[^\s\]]+?)?(?::\d+|\s*\(\d+[:,])/gm

export const locatedPaths = (output: string) => Array.from(output.matchAll(locationPattern), match => match[1]!)

export function repairFiles(files: PlannedFile[], output: string) {
  const mentioned = new Set(locatedPaths(output))
  const relevant = files.filter(file => mentioned.has(file.path))
  return relevant.length ? relevant : files
}

export function filesAt(files: PlannedFile[], paths: string[]): PlannedFile[] {
  return [...new Set(paths)].map(path => files.find(file => file.path === path) ?? { path, purpose: 'Herstel dit bestand.', exports: [] })
}

// Een fout die in een implementatiebestand optreedt, hoort daar hersteld te worden en niet in de test.
export async function repairTargets(workspace: string, files: PlannedFile[], phaseFiles: PlannedFile[], output: string, phase: 'implementation' | 'tests') {
  if (phase === 'tests') {
    const first = locatedPaths(output)[0]
    if (first && !first.startsWith('tests/') && existsSync(join(workspace, first))) return filesAt(files, [first])
  }
  return repairFiles(phaseFiles, output)
}

// Haal de code uit het modelantwoord. Het model herhaalt soms de bestandskop uit de context. Dat is geen code.
// Een .ts-bestand is pure TypeScript. Zet het model er toch een Vue-bestand in, dan blijft alleen de TypeScript over.
export function pureTypeScript(source: string) {
  const script = source.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)
  if (script) return script[1]!.trim() + '\n'
  const index = source.search(/^\s*<(?:template|style)\b/m)
  return index > 0 ? source.slice(0, index).trim() + '\n' : source
}

// Bij een snelle controle hoort bij elk bestand alleen zijn eigen melding. Meldingen over andere bestanden verwarren het model.
export function feedbackFor(path: string, feedback: string) {
  const own = feedback.split('\n').filter(line => line.startsWith(path + ':'))
  return own.length ? own.join('\n') : feedback
}

export function cleanGenerated(response: string) {
  const header = /^(?:---\s*)?(?:(?:file|bestand)\s*:\s*)?(?:app|lib|tests|server|shared|public)\/[\w./-]+\.(?:vue|ts|css|scss|json|svg|txt)(?:\s*\([^)]*\))?\s*(?:\n|$)/i
  const stripHeader = (value: string) => { let text = value; for (let step = 0; step < 2 && header.test(text); step++) text = text.replace(header, '').trimStart(); return text }
  // Het model zet de bestandsnaam soms vóór het codeblok. Haal eerst de kop weg, dan het eerste codeblok.
  let text = stripHeader(response.trim())
  const fenced = text.match(/^```[^\n]*\n([\s\S]*?)\n```/)
  if (fenced) text = fenced[1]!.trim()
  return stripHeader(text)
}

// Vertaal een import naar een pad in de repo. Pakketten en Nuxt-interne modules geven null.
export function localTarget(from: string, specifier: string) {
  if (specifier.startsWith('./') || specifier.startsWith('../')) return posix.normalize(posix.join(posix.dirname(from), specifier))
  if (/^[~@]\//.test(specifier)) return 'app/' + specifier.slice(2)
  if (/^(?:~~|@@)\//.test(specifier)) return specifier.slice(3)
  return null
}

export function packageAllowed(specifier: string, available: string[] = availablePackages) {
  // Nuxt-interne modules (#imports, #app) en Node-modules zijn altijd beschikbaar.
  if (specifier.startsWith('#') || specifier.startsWith('node:') || builtinModules.includes(specifier.split('/')[0]!)) return true
  const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]!
  return available.includes(name)
}

export function importExists(known: Set<string>, target: string) {
  const extension = posix.extname(target)
  // Afbeeldingen en JSON worden hier niet gecontroleerd.
  if (extension && !['.ts', '.vue', '.css', '.js', '.mjs'].includes(extension)) return true
  const base = target.replace(/\.m?js$/, '')
  return [target, base + '.ts', base + '.vue', target + '.ts', target + '.vue', target + '/index.ts', target + '/index.vue']
    .some(candidate => known.has(candidate))
}

export async function precheck(workspace: string, written: PlannedFile[], planned: PlannedFile[]) {
  const known = new Set([...await sourcePaths(workspace), ...planned.map(file => file.path)])
  const available = availableFor(await readExtra(workspace))
  const problems: { path: string; message: string; size?: boolean }[] = []
  for (const { path } of written) {
    const destination = join(workspace, path)
    if (!existsSync(destination)) continue
    const source = await readFile(destination, 'utf8')
    const fail = (message: string, size = false) => {
      if (!problems.some(problem => problem.path === path && problem.message === path + ': ' + message)) problems.push({ path, message: path + ': ' + message, size })
    }
    if (source.trim().length < 20) {
      fail('is leeg of bijna leeg. Schrijf de volledige inhoud van dit bestand.')
      continue
    }
    if (path.startsWith('tests/') && source.length > 6000) {
      fail('is te groot (' + source.length + ' tekens). Schrijf maximaal 5 korte tests, onder 3000 tekens.', true)
    }
    if (path.endsWith('.ts') && /^\s*<(?:script|template|style)\b/m.test(source)) {
      fail('bevat Vue-code (<script>, <template> of <style>). Zet Vue-code alleen in .vue-bestanden en schrijf hier pure TypeScript.')
      continue
    }
    if (path.endsWith('.vue')) {
      const count = (pattern: RegExp) => source.match(pattern)?.length ?? 0
      if (!/<(?:template|script)[\s>]/.test(source)) fail('bevat geen <template> of <script> en begint met: ' + JSON.stringify(source.trim().slice(0, 80)) + '. Schrijf een volledig Vue-bestand dat begint met <template>.')
      else if (count(/<style[\s>]/g) !== count(/<\/style>/g)) fail('heeft een niet-gesloten <style>. Sluit alle blokken.')
      else if (count(/<template[\s>]/g) !== count(/<\/template>/g) || count(/<script[\s>]/g) !== count(/<\/script>/g)) fail('heeft een niet-gesloten <template> of <script>. Sluit alle blokken.')
    }
    // import.meta.client bestaat alleen binnen Nuxt. In Vitest is het undefined, dus de client-code draait daar nooit.
    if (/^(?:lib|shared|app\/stores|app\/composables)\//.test(path) && /import\.meta\.(?:client|server)/.test(source)) {
      fail('gebruikt import.meta.client of import.meta.server. Dat bestaat niet in Vitest, waardoor de code daar niets doet en undefined teruggeeft. Gebruik typeof window !== "undefined" en geef altijd een waarde terug.')
      continue
    }
    if (path.startsWith('tests/')) {
      const testedModules = planned.filter(file => !file.path.startsWith('tests/')).map(file => file.path.replace(/\.\w+$/, '').split('/').pop())
      const mockedTested = [...source.matchAll(/vi\.mock\(\s*['"]([^'"]+)['"]/g)].map(match => match[1]!).find(name => testedModules.includes(name.replace(/\.\w+$/, '').split('/').pop()))
      const mocksTested = Boolean(mockedTested)
      const banned = [/vi\.mockedModule/, /__NITRO_CONTEXT__/, /import\.meta\.(?:client|server)/].find(pattern => pattern.test(source)) ?? (mocksTested ? /vi\.mock van de geteste module/ : undefined)
      if (banned) { fail('bevat ' + banned.source.replace(/\\/g, '') + (mockedTested ? ' (' + mockedTested + ')' : '') + '. Dat bestaat niet of mockt de code die je moet testen. Importeer de echte functies, gebruik de echte localStorage van happy-dom (localStorage.clear() in beforeEach) en test alleen gedrag.'); continue }
    }
    // Mocks bewaren hun aanroepen tussen tests. Zonder wissen slaagt een test vals omdat een eerdere test de mock al aanriep.
    if (path.startsWith('tests/') && /\bvi\.(?:mock|fn|spyOn)\(/.test(source) && !/\b(?:vi\.(?:clearAllMocks|resetAllMocks|restoreAllMocks)|mockClear|mockReset|mockRestore)\b/.test(source)) {
      fail('gebruikt mocks maar wist ze nergens. Zet vi.clearAllMocks() in beforeEach, anders telt een aanroep uit een eerdere test mee en slaagt een test vals.')
      continue
    }
    // Een CSS-selector als tekst zoeken in html() of text() kan nooit slagen. Een klasse die niet in het ticket staat is verzonnen.
    if (path.startsWith('tests/')) {
      const selectorText = /\.(?:toContain|toBe|toEqual)\(\s*['"`](?:[a-z][\w-]*)?(?:\[[\w-]+(?:=[^\]]*)?\]|[.#][\w-]+)['"`]\s*\)/.exec(source)
      if (selectorText && /\.(?:html|text)\(\)/.test(source)) {
        fail('zoekt de selector ' + selectorText[0].slice(selectorText[0].indexOf('(') + 1, -1).trim() + ' als tekst in html() of text(). Dat slaagt nooit. Gebruik wrapper.find(selector).exists() of toBe(true), en test alleen tekst die het ticket noemt.')
        continue
      }
    }
    // Interfaces en types bestaan niet tijdens het draaien. Een test die ze als waarde gebruikt faalt altijd.
    if (path.startsWith('tests/')) {
      const types = await typeOnlyExports(workspace)
      const used = [...types.keys()].find(name => new RegExp('(?:\\.\\s*' + name + '\\b(?!\\s*\\())|(?:expect\\(\\s*' + name + '\\s*\\))|(?:typeof\\s+' + name + '\\b)').test(source))
      if (used) { fail('"' + used + '" is een TypeScript-type uit ' + types.get(used) + ' en bestaat niet tijdens het draaien van de tests. Test geen interfaces of types met toBeDefined of typeof. Test alleen functies, stores en componenten (hun gedrag), en importeer types alleen met import type.'); continue }
    }
    // Een klein model kopieert soms de inhoud van een ander bestand uit de context. Het latere bestand in het plan is dan fout.
    const body = (text: string) => text.replace(/^\s*import\b.*$/gm, '').replace(/\s+/g, ' ').trim()
    if (!path.startsWith('tests/') && body(source).length >= 60 && planned.some(file => file.path === path)) {
      const duplicate = planned.slice(0, planned.findIndex(file => file.path === path)).find(other => other.path !== path
        && existsSync(join(workspace, other.path)) && body(readFileSync(join(workspace, other.path), 'utf8')) === body(source))
      if (duplicate) { fail('heeft precies dezelfde inhoud als ' + duplicate.path + '. Schrijf alleen de inhoud die bij ' + path + ' hoort (zie het doel in het plan).'); continue }
    }
    if (source.length > maxFileChars) {
      fail('is te groot (' + source.length + ' tekens, maximaal ' + maxFileChars + '). Schrijf compacter: minder helpers, geen dubbele code, geen lange commentaren. Houd alle bestaande exports.', true)
      continue
    }
    if (path.endsWith('.vue')) {
      const at = (pattern: RegExp) => source.search(pattern)
      const order = [at(/<template[\s>]/), at(/<script[\s>]/), at(/<style[\s>]/)].filter(index => index >= 0)
      if (order.some((index, position) => position > 0 && index < order[position - 1]!)) {
        fail('heeft de blokken in de verkeerde volgorde. Gebruik eerst <template>, dan <script setup lang="ts">, dan <style scoped lang="scss">.')
        continue
      }
      const scripts = source.match(/<script\b[^>]*>/g) ?? []
      if (scripts.some(tag => !/\bsetup\b/.test(tag) || !/\blang=(["'])ts\1/.test(tag))) { fail('<script> moet setup en lang="ts" bevatten: <script setup lang="ts">.'); continue }
      const styles = source.match(/<style\b[^>]*>/g) ?? []
      if (styles.some(tag => !/\bscoped\b/.test(tag) || !/\blang=(["'])scss\1/.test(tag))) { fail('<style> moet scoped en lang="scss" hebben: <style scoped lang="scss">.'); continue }
    }
    if (path === 'nuxt.config.ts') {
      if (!/\bdevServer\b[\s\S]*\bport\s*:\s*3000\b/.test(source)) { fail("moet devServer: { host: 'localhost', port: 3000 } behouden."); continue }
      const modules = source.match(/\bmodules\s*:\s*\[([^\]]*)\]/)
      if (/\bmodules\s*:/.test(source) && !modules) { fail('moet modules schrijven als een lijst met tekst: modules: [\'naam\'].'); continue }
      const unknown = [...(modules?.[1] ?? '').matchAll(/(['"])([^'"]+)\1/g)].map(match => match[2]!).filter(name => !available.includes(name))
      if (unknown.length) { fail('gebruikt modules die niet in package.json staan: ' + unknown.join(', ') + '. Gebruik alleen geïnstalleerde modules of verwijder ze.'); continue }
    }
    if (path === 'app/app.vue' && (source.length > 1500 || !/<(?:NuxtPage|RouterView)\b/.test(source))) {
      fail('moet een korte shell zijn met <NuxtPage />. Zet schermen en paginainhoud in app/pages/*.vue en componenten in app/components.')
      continue
    }
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"\n]+)\1/g)) {
      const specifier = match[2]!
      const target = localTarget(path, specifier)
      if (target === null && !packageAllowed(specifier, available)) {
        fail("import '" + specifier + "' is geen beschikbaar pakket. Gebruik alleen: " + available.join(', ') + '. Heeft het ticket een extra pakket nodig, dan moet het in het bestandenplan staan. Schrijf anders de functionaliteit zelf.')
      }
      if (target !== null && !importExists(known, target)) {
        const options = [...known].filter(file => !file.startsWith('tests/') && file !== path).slice(0, 15).join(', ')
        fail("import '" + specifier + "' verwijst naar " + target + ', dat niet bestaat. Importeer alleen bestaande of geplande bestanden (' + (options || 'geen') + ') en definieer ontbrekende types in dit bestand. Gebruik een relatief pad vanaf dit bestand.')
      }
    }
    for (const missing of await missingNamedImports(workspace, path, source)) {
      if (!missing.exporter) { fail(missing.message); continue }
      // Het bestand dat zou moeten exporteren wordt hersteld, niet het bestand dat het importeert.
      const owner = missing.exporter
      const message = owner + ': moet ' + missing.names.join(', ') + ' exporteren met het woord export (' + path + " importeert dit). Voeg 'export' toe of definieer en exporteer deze namen."
      if (!problems.some(problem => problem.path === owner && problem.message === message)) problems.push({ path: owner, message })
    }
  }
  return problems
}

// Controleert of benoemde imports uit lokale .ts-bestanden daar ook echt geëxporteerd worden.
export async function missingNamedImports(workspace: string, path: string, source: string) {
  const messages: { message: string; exporter?: string; names: string[] }[] = []
  for (const match of source.matchAll(/\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*(['"])([^'"\n]+)\2/g)) {
    const target = localTarget(path, match[3]!)
    if (target === null) continue
    const base = target.replace(/\.(?:m?js|ts)$/, '')
    const file = [base + '.ts', base + '/index.ts'].find(candidate => existsSync(join(workspace, candidate)))
    if (!file) continue
    if (file === path) {
      messages.push({ message: "importeert zichzelf via '" + match[3] + "'. Definieer " + match[1]!.trim() + ' in dit bestand en importeer het niet.', names: [] })
      continue
    }
    const text = await readFile(join(workspace, file), 'utf8')
    if (/\bexport\s*\*\s*from\b/.test(text)) continue
    const exported = new Set<string>()
    for (const found of text.matchAll(/\bexport\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) exported.add(found[1]!)
    if (/\bexport\s+default\b/.test(text)) exported.add('default')
    for (const found of text.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}/g)) {
      for (const part of found[1]!.split(',')) { const name = part.trim().split(/\s+as\s+/).pop()?.trim(); if (name) exported.add(name) }
    }
    const wanted = match[1]!.split(',').map(part => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim()).filter(Boolean)
    const absent = wanted.filter(name => !exported.has(name))
    if (!absent.length) continue
    // Een bestand zonder enige export is het probleem van dat bestand zelf, niet van de importeur.
    if (!exported.size) messages.push({ message: '', exporter: file, names: absent })
    else messages.push({ message: "'" + match[3] + "' exporteert " + absent.join(', ') + ' niet. Dit bestand exporteert: ' + [...exported].join(', ') + '. Gebruik alleen die namen.', names: absent })
  }
  return messages
}

export async function fixRootLibImports(workspace: string, files: PlannedFile[], report: (message: string) => void) {
  const present = new Set(await sourcePaths(workspace))
  let changed = false
  for (const { path } of files) {
    if (!/\.(ts|vue)$/.test(path) || !present.has(path)) continue
    const destination = join(workspace, path)
    const source = await readFile(destination, 'utf8')
    const fixed = (path.startsWith('app/') ? source.replace(/(\bfrom\s*|^\s*import\s*)(['"])([~@]\/lib\/[\w./-]+)\2/gm,
      (original, prefix: string, quote: string, specifier: string) => {
        const rootPath = specifier.slice(2)
        if (!/^lib\/(?:[\w-]+\/)*[\w.-]+$/.test(rootPath)) return original
        const candidates = [rootPath, rootPath + '.ts', rootPath + '/index.ts']
        if (candidates.some(file => present.has('app/' + file)) || !candidates.some(file => present.has(file))) return original
        const local = relative(dirname(path), rootPath)
        return prefix + quote + (local.startsWith('.') ? local : './' + local) + quote
      }) : source).replace(/(\bfrom\s*|^\s*import\s*)(['"])(\.\.?\/[\w./\[\]-]+)\2/gm,
      (original, prefix: string, quote: string, specifier: string) => {
        // Het model telt soms één map te veel of te weinig in een relatief pad. Herstel het als er één duidelijke kandidaat is.
        if (importExists(present, localTarget(path, specifier)!)) return original
        const tail = specifier.replace(/^(?:\.\.?\/)+/, '').replace(/\.(?:m?js|ts)$/, '')
        const matches = [...present].filter(file => !file.startsWith('tests/') && file !== path && file.replace(/\.ts$/, '').endsWith(tail) && (file.replace(/\.ts$/, '') === tail || file.replace(/\.ts$/, '').endsWith('/' + tail)))
        if (matches.length !== 1) return original
        const local = relative(dirname(path), matches[0]!.replace(/\.ts$/, ''))
        return prefix + quote + (local.startsWith('.') ? local : './' + local) + quote
      })
    if (fixed === source) continue
    await writeFile(destination, fixed)
    report('Import naar lib/ aan de reporoot gecorrigeerd in ' + path + '.')
    changed = true
  }
  return changed
}

export function cleanDiagnostics(output: string) {
  return output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
}

export async function assertionSources(workspace: string, files: PlannedFile[], output: string) {
  const candidates = files.filter(file => !file.path.startsWith('tests/'))
  const testPaths = (await sourcePaths(workspace)).filter(path => path.startsWith('tests/') && output.includes(path))
  const imported = new Set<string>()
  for (const path of testPaths) {
    const text = await readFile(join(workspace, path), 'utf8')
    for (const match of text.matchAll(/\bfrom\s*['"](\.[^'"]+)['"]/g)) {
      if (match[1]) imported.add(posix.normalize(posix.join(posix.dirname(path), match[1])))
    }
  }
  return candidates.filter(({ path }) => [...imported].some(specifier =>
    [specifier, specifier + '.ts', specifier + '/index.ts', specifier.replace(/\.js$/, '.ts')].includes(path)))
}

// Een bestand dat zichzelf importeert is altijd fout. Haal die imports weg, zodat de ontbrekende export zichtbaar wordt.
export function stripSelfImports(path: string, source: string) {
  const own = path.replace(/\.(?:m?js|ts|vue)$/, '')
  const ownParts = own.split('/')
  return source.replace(/^[ \t]*import\s+(?:type\s+)?[^'"\n;]*?\s*from\s*(['"])([^'"\n]+)\1;?[ \t]*\n?/gm, (line, _quote: string, specifier: string) => {
    const target = localTarget(path, specifier)
    if (target === null) return line
    const bare = target.replace(/\.(?:m?js|ts|vue)$/, '')
    if (bare === own) return ''
    // Het model telt soms een map te veel (../../stores/tasks vanuit app/stores/tasks.ts). Het pad eindigt dan op het eigen pad.
    const tail = specifier.replace(/^(?:\.\.?\/|[~@]+\/)+/, '').replace(/\.(?:m?js|ts|vue)$/, '').split('/')
    return tail.length >= 2 && tail.length < ownParts.length && ownParts.slice(-tail.length).join('/') === tail.join('/') ? '' : line
  })
}

// Namen die een bestand exporteert. Een .vue-bestand exporteert zijn component als default.
export function exportNames(path: string, source: string) {
  const names = new Set<string>()
  for (const match of source.matchAll(/^\s*export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm)) names.add(match[1]!)
  for (const match of source.matchAll(/^\s*export\s+(?:type\s+)?\{([^}]*)\}/gm)) {
    for (const part of match[1]!.split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim()
      if (name) names.add(name)
    }
  }
  if (path.endsWith('.vue') || /^\s*export\s+default\b/m.test(source)) names.add('default')
  return [...names]
}

// Vertelt het model per bestand hoe het geïmporteerd wordt en wat het exporteert. Bestaande bestanden tonen hun echte exports,
// geplande bestanden die nog niet geschreven zijn tonen de geplande exports. Zo verzint het model geen paden of namen.
export async function exportContract(workspace: string, target: string, plan: PlannedFile[]) {
  const lines: string[] = []
  const seen = new Set<string>([target])
  const candidates = [...plan.map(file => file.path), ...(await sourcePaths(workspace)).filter(path => !path.startsWith('tests/'))]
  for (const path of candidates) {
    if (seen.has(path) || !/\.(?:ts|vue)$/.test(path)) continue
    seen.add(path)
    const planned = plan.find(file => file.path === path)
    const destination = join(workspace, path)
    const written = existsSync(destination) ? await readFile(destination, 'utf8') : ''
    const actual = written.trim().length >= 20 ? exportNames(path, written) : []
    const names = actual.length ? actual : (planned?.exports ?? [])
    if (!names.length && !path.endsWith('.vue')) continue
    const relativePath = relative(dirname(target), path.replace(/\.ts$/, ''))
    const specifier = relativePath.startsWith('.') ? relativePath : './' + relativePath
    const named = names.filter(name => name !== 'default')
    lines.push('- ' + path + ': import ' + (path.endsWith('.vue') ? 'Naam from ' : named.length ? '{ ' + named.join(', ') + ' } from ' : '') + "'" + specifier + "'"
      + (named.length && path.endsWith('.vue') ? ' · exports: ' + named.join(', ') : '') + (planned && !written.trim() ? ' (nog te schrijven)' : '') + (planned?.purpose ? ' · ' + planned.purpose.slice(0, 100) : ''))
    if (lines.length >= 14) break
  }
  // De echte typedefinities: een klein model gokt anders velden en typen (string of number, optioneel of verplicht).
  const declarations: string[] = []
  for (const path of candidates) {
    if (!/\.ts$/.test(path) || path === target) continue
    const destination = join(workspace, path)
    if (!existsSync(destination)) continue
    const source = readFileSync(destination, 'utf8')
    for (const match of source.matchAll(/^export\s+(?:interface\s+\w+[^{]*\{[^}]*\}|type\s+\w+[^\n]*)/gm)) declarations.push(match[0].trim())
  }
  const declared = declarations.join('\n').slice(0, 1500)
  if (declared) lines.push('Typen die al bestaan (volg exact, wijzig of verzin geen velden en typen):\n' + declared)
  const own = plan.find(file => file.path === target)
  return (lines.length ? lines.join('\n') : 'Er zijn geen andere bestanden om te importeren.')
    + (own?.exports?.length ? '\nDit bestand moet exporteren: ' + own.exports.join(', ') + '.' : '')
}

// Namen die alleen als interface of type geëxporteerd worden, met het bestand dat ze exporteert.
export async function typeOnlyExports(workspace: string) {
  const types = new Map<string, string>()
  const values = new Set<string>()
  for (const path of await sourcePaths(workspace)) {
    if (path.startsWith('tests/') || !/\.(?:ts|vue)$/.test(path)) continue
    const source = await readFile(join(workspace, path), 'utf8')
    for (const match of source.matchAll(/^\s*export\s+(?:declare\s+)?(interface|type)\s+([A-Za-z_$][\w$]*)/gm)) types.set(match[2]!, path)
    for (const name of exportNames(path, source)) if (!new RegExp('^\\s*export\\s+(?:declare\\s+)?(?:interface|type)\\s+' + name + '\\b', 'm').test(source)) values.add(name)
  }
  for (const name of values) types.delete(name)
  return types
}

// TS1484: een type moet met `type` geïmporteerd worden (verbatimModuleSyntax). Dit is mechanisch te herstellen, ook in bestanden uit eerdere tickets.
export async function fixTypeImports(workspace: string, output: string) {
  const found = [...output.matchAll(/^([^\s(]+)\(\d+,\d+\): error TS1484: '(\w+)' is a type/gm)]
  const changed: string[] = []
  for (const [, path, name] of found) {
    if (!path || !name || path.includes('..')) continue
    const destination = join(workspace, path)
    if (!existsSync(destination)) continue
    const source = readFileSync(destination, 'utf8')
    const fixed = source.replace(/^(import\s*)\{([^}]*)\}(\s*from\b.*)$/gm, (line, head: string, names: string, tail: string) => {
      const list = names.split(',').map(item => item.trim()).filter(Boolean)
      if (!list.includes(name)) return line
      return head + '{ ' + list.map(item => item === name ? 'type ' + item : item).join(', ') + ' }' + tail
    })
    if (fixed !== source) { writeFileSync(destination, fixed); changed.push(path) }
  }
  return [...new Set(changed)]
}

// Nuxt-aliassen (~/, @/, ~~/, @@/) werken niet in Vitest en een klein model gebruikt ze vaak verkeerd (~/app/...). Zet ze om naar een relatief pad.
export function fixAliasImports(path: string, source: string, known: Set<string>) {
  return source.replace(/(from\s+|import\s*\(\s*|vi\.mock\(\s*)(['"])(?:~~|@@|~|@)\/([^'"]+)\2/g, (match: string, head: string, quote: string, rest: string) => {
    const candidates = [rest, 'app/' + rest]
    const target = candidates.find(candidate => importExists(known, candidate.replace(/\.m?js$/, '')) || importExists(known, candidate))
    if (!target) return match
    const relativePath = relative(dirname(path), target)
    return head + quote + (relativePath.startsWith('.') ? relativePath : './' + relativePath) + quote
  })
}

// Een test met mocks die nergens gewist worden slaagt soms vals. Dit is mechanisch te herstellen, dus laat het model er niet twee rondes aan kwijt zijn.
export function ensureClearMocks(path: string, source: string) {
  if (!path.startsWith('tests/') || !/\bvi\.(?:mock|fn|spyOn)\(/.test(source)) return source
  if (/\b(?:vi\.(?:clearAllMocks|resetAllMocks|restoreAllMocks)|mockClear|mockReset|mockRestore)\b/.test(source)) return source
  let out = source
  const hook = /beforeEach\(\s*(?:async\s*)?\(\s*\)\s*=>\s*\{/
  if (hook.test(out)) out = out.replace(hook, match => match + '\n    vi.clearAllMocks()')
  else {
    const imports = [...out.matchAll(/^import\b[^\n]*$/gm)]
    const last = imports.at(-1)
    const insertAt = last ? (last.index ?? 0) + last[0].length : 0
    out = out.slice(0, insertAt) + '\n\nbeforeEach(() => {\n  vi.clearAllMocks()\n})\n' + out.slice(insertAt)
  }
  // Staat er een import uit vitest, zorg dan dat beforeEach en vi daarin zitten.
  out = out.replace(/import\s*\{([^}]*)\}\s*from\s*(['"])vitest\2/, (match, names: string, quote: string) => {
    const list = names.split(',').map(name => name.trim()).filter(Boolean)
    for (const needed of ['beforeEach', 'vi']) if (!list.includes(needed)) list.push(needed)
    return 'import { ' + list.join(', ') + ' } from ' + quote + 'vitest' + quote
  })
  return out
}
