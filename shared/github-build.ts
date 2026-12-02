import { isSandboxRepo } from './sandbox-merge.ts'
import { randomUUID } from 'node:crypto'
import { existsSync } from "node:fs"
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ask, contextTokens as defaultContext, unloadCurrent } from './model.ts'
import { InfraFailure, ModelFailure, failureMessage } from './failures.ts'
import { activity, withHeartbeat } from './activity.ts'
import { db } from './db.ts'
import { imageFor, packageJsonFor, readExtra, resolveExtra, availableFor, type Extra } from './packages.ts'
import { abortSignal } from './abort.ts'
import { normalizePath, normalizeTicket } from './ticket-quality.ts'
import { allowed, availablePackages, rootFiles, sourceDirectories, dependencies, tsconfigJson, implementationPrompt, maxFileChars, pnpmVersion, startInstructions, testPrompt, vitestConfig, type PlannedFile } from './build-config.ts'
import {
  assertionSources, cleanDiagnostics, cleanGenerated, cleanOutput, errorSignature, feedbackFor, filesAt, fixRootLibImports, fixTypeImports,
  ensureClearMocks, exportContract, fixAliasImports, precheck, pureTypeScript, repairTargets, sourcePaths,
  stripSelfImports,
} from './build-checks.ts'

// Deze functies leven nu in build-checks.ts en build-config.ts. Ze blijven hier bereikbaar voor bestaande imports.
export { cleanGenerated, errorSignature, feedbackFor, filesAt, fixRootLibImports, precheck, pureTypeScript, repairTargets } from './build-checks.ts'

// Elk Git-, gh- en Docker-proces stopt zodra de gebruiker het ticket afbreekt.
const run = promisify(execFile)
const exec = ((file: string, args: string[], options: object = {}) => run(file, args, { ...options, signal: abortSignal() })) as unknown as typeof run

// De huidige melder van het lopende ticket. De worker voert één ticket tegelijk uit.
let say: (message: string) => void = message => console.log(message)

export async function buildOnGitHub(input: {
  buildId: string; projectId: string; ticketIndex: number; brief: string; tickets: { title: string; criteria: string[] }[]
  target: { name: string; description: string; repo: string | null }
  // Stap van de modelladder en, vanaf stap 2, de mislukte vorige poging (diff en exacte checkuitvoer).
  step?: { model: string; contextTokens: number }
  previous?: { diff: string; output: string }
  // De laatste stap van de ladder: bij falen wordt de poging als WIP-branch gepusht, zodat een mens verder kan.
  finalAttempt?: boolean
}) {
  const { buildId, projectId, ticketIndex, brief, tickets, target, previous } = input
  const contextTokens = input.step?.contextTokens ?? defaultContext
  const workspace = resolve('.night-shift', 'github', buildId)
  const trace = { agent: 'Developer', projectId }
  const report = (message: string) => activity(trace.agent, projectId, 'Ticket ' + (ticketIndex + 1) + '/' + tickets.length + ' · ' + message)
  say = report
  await mkdir(workspace, { recursive: true })
  // Git- en gh-opdrachten die tijd kosten melden zichzelf. Kleine leesopdrachten blijven stil.
  const command = (bin: string, args: string[], timeout = 60_000) => {
    const run = () => exec(bin, args, { cwd: workspace, timeout, maxBuffer: 512_000 })
    const options = bin === 'git' ? args.filter((_, index) => args[index] !== '-c' && args[index - 1] !== '-c') : args
    if (bin === 'git' && ['rev-parse', 'show-ref', 'remote', 'symbolic-ref', 'diff', 'add', 'reset', 'config'].includes(options[0] ?? '')) return run()
    return withHeartbeat('Opdracht: ' + [bin, ...options].join(' ').slice(0, 90), message => say(message), run, 5000)
  }
  const git = (...args: string[]) => command('git', ['-c', 'core.hooksPath=/dev/null', ...args])
  const gh = (...args: string[]) => command('gh', args)
  // Zet app/, lib/ en tests/ terug naar de laatste commit. Elke map apart: git weigert alles als één pad niet bestaat.
  const resetSource = async () => {
    await git('reset', '-q').catch(() => undefined)
    for (const directory of [...sourceDirectories, ...rootFiles]) {
      await exec('git', ['-C', workspace, 'checkout', '--', directory]).catch(() => undefined)
      await exec('git', ['-C', workspace, 'clean', '-fdq', '--', directory]).catch(() => undefined)
    }
  }
  const owner = (await gh('api', 'user', '--jq', '.login')).stdout.trim()
  // `target` komt uit het begin van de run. Een eerdere poging van dit ticket kan de repo al gemaakt en opgeslagen hebben.
  const stored = db.prepare('SELECT repo FROM github_builds WHERE build_id = ?').get(buildId)?.repo
  const existing = typeof stored === 'string' && stored ? stored : target.repo
  const repo = existing ?? owner + '/' + target.name
  if (!existing) {
    // Never adopt a pre-existing repository after a name collision.
    await gh('repo', 'create', repo, '--private', '--description', target.description)
    db.prepare('UPDATE github_builds SET repo = ? WHERE build_id = ?').run(repo, buildId)
  }
  const url = 'https://github.com/' + repo
  activity(trace.agent, projectId, 'GitHub-project: ' + url)
  const exists = existsSync(join(workspace, '.git'))
  if (!exists) {
    await git('init')
    await git('symbolic-ref', 'HEAD', 'refs/heads/master')
  }
  const origin = await git('remote', 'get-url', 'origin').then(r => r.stdout.trim(), () => '')
  if (!origin) await git('remote', 'add', 'origin', url + '.git')
  else if (origin !== url + '.git') throw new Error('De GitHub-origin wijkt af van de gekozen repo.')
  const network = (...args: string[]) => git('-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args)
  const push = (...refs: string[]) => network('push', 'origin', ...refs)
  if (!await git('rev-parse', '--verify', 'master').then(() => true, () => false)) {
    await writeFile(join(workspace, 'package.json'), dependencies + '\n')
    await writeFile(join(workspace, 'nuxt.config.ts'), baseNuxtConfig)
    await writeFile(join(workspace, '.gitignore'), 'node_modules/\n.nuxt/\n.output/\n')
    await writeFile(join(workspace, 'README.md'), '# ' + target.name + '\n\n' + brief + '\n\n## Lokaal starten\n\n' + startInstructions)
    await mkdir(join(workspace, 'app'), { recursive: true })
    await mkdir(join(workspace, 'app/pages'), { recursive: true })
    await writeFile(join(workspace, 'app/app.vue'), '<template>\n  <NuxtPage />\n</template>\n')
    await writeFile(join(workspace, 'app/pages/index.vue'), placeholderPage)
    await git('add', '--', 'package.json', 'nuxt.config.ts', '.gitignore', 'README.md', 'app/app.vue', 'app/pages/index.vue')
    await git('-c', 'user.name=Night Shift', '-c', 'user.email=nightshift@users.noreply.github.com', 'commit', '-m', 'Initialize Nuxt project')
  }
  const branch = 'nightshift/ticket-' + (ticketIndex + 1)
  // Elke ticketbranch vertrekt vanaf de laatste master. Gemerge PR's van eerdere tickets zitten daar al in.
  const branchExists = await git('show-ref', '--verify', 'refs/heads/' + branch).then(() => true, () => false)
  // Ook een volgende stap begint vanaf master: tussentijds gepushte commits van een vorige stap blijven niet hangen.
  if (previous && branchExists) await git('checkout', '-f', '-B', branch, 'master')
  else {
    await git('checkout', '-f', 'master')
    const remoteMaster = await git('ls-remote', '--exit-code', '--heads', 'origin', 'master').then(() => true, () => false)
    if (remoteMaster) {
      report('Laatste master van GitHub ophalen.')
      await network('fetch', 'origin', 'master')
      if (!await git('merge', '--ff-only', 'FETCH_HEAD').then(() => true, () => false)) {
        report('Lokale master wijkt af van GitHub. Night Shift neemt de master van GitHub over.')
        await git('reset', '--hard', 'FETCH_HEAD')
      }
    } else await push('master')
    await git('checkout', '-f', '-B', branch, 'master')
  }
  const ticket = tickets[ticketIndex]!
  // De extra pakketten van eerdere tickets staan al in package.json van master. Behoud die.
  let extra: Extra = await readExtra(workspace)
  const manifest = join(workspace, 'package.json')
  const lockPath = join(workspace, 'pnpm-lock.yaml')
  const sandbox = isSandboxRepo(repo)
  const nextManifest = packageJsonFor(extra) + '\n'
  if (sandbox && (await readFile(manifest, 'utf8')).trim() !== nextManifest.trim()) await rm(lockPath, { force: true })
  await writeFile(manifest, nextManifest)
  await migrateReadmeToPnpm(workspace)
  await writeFile(join(workspace, 'vitest.config.ts'), vitestConfig)
  await writeFile(join(workspace, 'tsconfig.json'), tsconfigJson)
  // Het antwoord deelt het contextvenster met de prompt. Begrens het zodat een lus niet tot de timeout doorgaat.
  const modelOptions = { trace, think: false, contextTokens, maxTokens: Math.floor(contextTokens / 2), ...(input.step ? { model: input.step.model } : {}) }
  report('Model ' + (input.step?.model ?? 'standaard') + ' · Ollama-context ingesteld op ' + contextTokens + ' tokens.')
  report('Bestandspaden en publieke exports plannen.')
  // Alleen een volgende stap van de ladder krijgt de vorige poging mee. Een nieuw ticket begint altijd schoon.
  const priorFailure = previous?.output
  // Een nieuwe start begint met de code van de integratiebranch. Restanten van een mislukte run zijn alleen bedoeld voor een herstelpoging.
  const retrying = typeof priorFailure === 'string' && priorFailure.length > 0
  // Ook bij een volgende stap van de ladder: bestanden van het vorige model horen niet bij het nieuwe plan en blijven anders in de build hangen.
  // De vorige poging blijft als diff beschikbaar in `previous`.
  report(retrying ? 'Werkmap schoonmaken: bestanden van de vorige stap weghalen.' : 'Werkmap schoonmaken: restanten van eerdere runs weghalen.')
  await resetSource()
  // Eerst de bestaande code controleren. Aanpassingen worden gecontroleerd en apart vastgelegd, of teruggedraaid.
  if (!retrying) await reviewExisting(workspace, ticket.title, modelOptions, report,
    async () => {
      await git('add', '--', ...await sourcePaths(workspace))
      if (!(await git('diff', '--cached', '--name-only')).stdout.trim()) return false
      return true
    },
    async () => {
      await resetSource()
    }, sandbox)
  if ((await git('diff', '--cached', '--name-only')).stdout.trim()) {
    await git('-c', 'user.name=Night Shift', '-c', 'user.email=nightshift@users.noreply.github.com', 'commit', '-m', 'Ticket ' + (ticketIndex + 1) + ': bestaande code gecontroleerd')
  }
  // Pinia hoort bij elke app. Voeg de module toe aan nuxt.config.ts, ook in repo's van vóór Pinia. Dit staat na de reset en de review.
  const configPath = join(workspace, 'nuxt.config.ts')
  const currentConfig = existsSync(configPath) ? await readFile(configPath, 'utf8') : ''
  const withModule = currentConfig ? withPinia(currentConfig) : baseNuxtConfig
  if (withModule !== currentConfig) await writeFile(configPath, withModule)
  const paths = await sourcePaths(workspace)
  const planned = await planImplementation(ticket, paths, extra, modelOptions, report)
  const files = planned.files
  const newPackages = planned.added
  if (Object.keys(newPackages).length) {
    extra = { ...extra, ...newPackages }
    if (sandbox) await rm(lockPath, { force: true })
    await writeFile(manifest, packageJsonFor(extra) + '\n')
    report('Pakketten toegevoegd aan package.json: ' + Object.entries(newPackages).map(([name, version]) => name + '@' + version).join(', ') + '. De Docker-image wordt opnieuw gebouwd.')
  }
  files.push({ path: 'tests/ticket-' + (ticketIndex + 1) + '.test.ts', purpose: 'Test de acceptatiecriteria van dit ticket met Vitest.', exports: [] })
  report('Bestandenplan: ' + files.map(file => file.path).join(', '))
  let feedback = typeof priorFailure === 'string' ? cleanDiagnostics(priorFailure) : ''
  const verified: string[] = []
  const commit = (message: string) => git('-c', 'user.name=Night Shift', '-c', 'user.email=nightshift@users.noreply.github.com', 'commit', '-m', message)
  const stage = async () => {
    await git('add', '--', 'package.json', 'vitest.config.ts', 'tsconfig.json', ...(sandbox && existsSync(lockPath) ? ['pnpm-lock.yaml'] : []), ...(existsSync(join(workspace, 'README.md')) ? ['README.md'] : []), ...await sourcePaths(workspace))
    return (await git('diff', '--cached', '--name-only')).stdout.trim()
  }
  // Geslaagde onderdelen gaan meteen als eigen commit naar GitHub. Zo staat het werk in stukken op de ticketbranch en gaat het niet verloren.
  const checkpoint = async (message: string) => {
    if (!await stage()) return
    await commit(message)
    await push('--force', branch)
    report('Tussentijds naar GitHub gepusht: ' + message)
  }
  // Test eerst: het model schrijft uit het ticket een korte test, nog zonder implementatie. Die test is daarna de specificatie voor de code.
  const testTarget = files.find(file => file.path.startsWith('tests/'))
  let specTest = ''
  let fallbackSpec = ''
  if (testTarget) {
    report('Schrijft eerst de testspecificatie ' + testTarget.path + ' uit het ticket.')
    let hint = ''
    for (let round = 1; round <= 2 && !specTest; round++) {
      const answer = await ask(
        testPrompt + ' De implementatie bestaat nog niet. Schrijf de test uitsluitend op basis van de acceptatiecriteria en de geplande exports. Maximaal 5 korte tests, elk met een concrete aanroep en een concrete verwachte uitkomst.' + hint + ' Geef alleen de volledige broncode als platte tekst, zonder uitleg.',
        [
          'Ticket: ' + JSON.stringify(ticket).slice(0, 1800),
          'Te schrijven bestand: ' + testTarget.path,
          'Geplande bestanden en exports (importeer exact deze paden en namen):\n' + await exportContract(workspace, testTarget.path, files),
          await existingCodeForSpec(workspace, files),
        ].filter(Boolean).join('\n\n'), undefined, modelOptions,
      )
      const cleaned = typeof answer === 'string' ? cleanGenerated(answer as string) : ''
      if (cleaned.trim().length < 20) { hint = ' Het vorige antwoord was leeg.'; report('Testspecificatie leeg na opschonen.'); continue }
      const destination = join(workspace, testTarget.path)
      await mkdir(resolve(destination, '..'), { recursive: true })
      const knownPaths = new Set([...await sourcePaths(workspace), ...files.map(file => file.path)])
      await writeFile(destination, ensureClearMocks(testTarget.path, fixAliasImports(testTarget.path, stripSelfImports(testTarget.path, cleaned), knownPaths)))
      const problems = await precheck(workspace, [testTarget], files)
      await rm(destination, { force: true })
      if (problems.length) { hint = ' Los dit op: ' + problems.map(problem => problem.message).join(' ').slice(0, 600); report('Testspecificatie afgewezen · ' + JSON.stringify(problems.map(problem => problem.message).join(' ').slice(0, 400))); continue }
      const candidate = ensureClearMocks(testTarget.path, fixAliasImports(testTarget.path, stripSelfImports(testTarget.path, cleaned), knownPaths))
      if (!fallbackSpec) fallbackSpec = candidate
      // Dekt de test elk criterium van het ticket? Een criterium zonder test wordt nooit gecontroleerd.
      const coverage = await ask(
        'Je controleert of een test alle acceptatiecriteria van een ticket dekt. Geef in uncovered de criteria (in de woorden van het ticket) waarvoor geen enkele test een concrete controle bevat. Een criterium is gedekt als een test het gedrag aanroept en het resultaat controleert. Geef een lege lijst als alles gedekt is.',
        'Criteria:\n' + JSON.stringify((ticket as { criteria?: unknown }).criteria ?? ticket).slice(0, 1800) + '\n\nTest:\n' + candidate.slice(0, 5000),
        { type: 'object', properties: { uncovered: { type: 'array', items: { type: 'string' } } }, required: ['uncovered'] },
        modelOptions,
      ).catch(() => ({ uncovered: [] as string[] }))
      const uncovered = Array.isArray((coverage as { uncovered?: unknown }).uncovered) ? (coverage as { uncovered: unknown[] }).uncovered.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 5) : []
      if (uncovered.length && round < 2) {
        hint = ' Deze criteria hebben nog geen test: ' + uncovered.join(' | ').slice(0, 500) + '. Voeg per criterium een test toe, binnen het maximum van 5.'
        report('Testspecificatie dekt niet alle criteria · ontbreekt: ' + JSON.stringify(uncovered).slice(0, 300))
        continue
      }
      if (uncovered.length) report('Testspecificatie mist nog criteria (doorgaan): ' + JSON.stringify(uncovered).slice(0, 300))
      specTest = candidate
    }
    // Een eerdere, geldige maar onvolledige versie is beter dan geen specificatie.
    if (!specTest && fallbackSpec) { specTest = fallbackSpec; report('Eerste geldige testspecificatie gebruikt.') }
    report(specTest ? 'Testspecificatie klaar (' + specTest.length + ' tekens).' : 'Geen bruikbare testspecificatie. De code wordt zonder specificatie geschreven.')
  }
  try {
  for (const phase of ['implementation', 'tests'] as const) {
    const phaseFiles = files.filter(file => file.path.startsWith('tests/') === (phase === 'tests'))
    const checkName = phase === 'implementation' ? 'Typecheck en Nuxt-build' : 'Vitest'
    let passed = false
    let pending = phaseFiles
    if (phase === 'implementation' && feedback.startsWith('tests:') && phaseFiles.every(file => existsSync(join(workspace, file.path)))) {
      pending = []
    }
    if (feedback.startsWith(phase + ':')
      && phaseFiles.every(file => existsSync(join(workspace, file.path)))) {
      pending = await repairTargets(workspace, files, phaseFiles, feedback, phase)
      if (phase === 'implementation' && await fixRootLibImports(workspace, pending, report)) {
        report('Typecheck en Nuxt-build opnieuw gestart na importcorrectie.')
        const check = await verifyAttempt(workspace, phase, false, sandbox)
        feedback = check.output
        passed = check.passed
        if (passed) report('Typecheck en Nuxt-build geslaagd.')
        else pending = await repairTargets(workspace, files, phaseFiles, feedback, phase)
      }
    }
    let lastSignature = ''
    const sidesTried = new Set<string>()
    const splitDone = new Set<string>()
    for (let attempt = 1; !passed && attempt <= 3; attempt++) {
      const assertionRepair = phase === 'tests' && /\bAssertionError\b/.test(feedback) && phaseFiles.every(file => existsSync(join(workspace, file.path)))
      if (assertionRepair) {
        // Beurtelings de test (1e en 3e poging) en de implementatie (2e poging) herstellen: een assertion kan aan beide kanten fout zijn.
        // Een resultaat van undefined of een ontbrekende functie wijst op de implementatie; begin daar.
        const implementationFirst = Boolean(specTest) || /(?:Received|expected)[:\s+]*undefined|is not a function/.test(feedback)
        // Poging 1 is het eerste schrijven; het eerste herstel is dus poging 2.
        const repairTest = implementationFirst ? attempt % 2 === 1 : attempt % 2 === 0
        sidesTried.add(repairTest ? 'test' : 'implementation')
        const sources = await assertionSources(workspace, files, feedback)
        const testFiles = phaseFiles.filter(file => file.path.startsWith('tests/'))
        pending = repairTest && testFiles.length ? testFiles : sources
        if (!pending.length) throw new ModelFailure('tests: Geen betrokken bestand gevonden om te herstellen.\n' + feedback)
        report('Vitest-assertion · herstel van ' + (repairTest && testFiles.length ? 'de test' : 'de implementatie') + ': ' + pending.map(file => file.path).join(', '))
      }
      for (const file of pending) {
        if (specTest && file.path.startsWith('tests/') && phase === 'tests' && !existsSync(join(workspace, file.path))) {
          await mkdir(resolve(join(workspace, file.path), '..'), { recursive: true })
          await writeFile(join(workspace, file.path), specTest)
          report(file.path + ' uit de testspecificatie geplaatst (' + specTest.length + ' tekens).')
          continue
        }
        report('Schrijft ' + file.path + ' · poging ' + attempt + '/3.')
        const context = await sourceContext(workspace, file.path, files, contextTokens)
        const response = await ask(
          (assertionRepair
            ? (file.path.startsWith('tests/')
              ? testPrompt + ' De vorige test faalde. Schrijf de test opnieuw, korter en eenvoudiger: maximaal 5 tests, alleen gedrag uit het ticket. Controleer of je mocks en verwachte waarden kloppen met de implementatie hieronder.'
              : 'Herstel de TypeScript-implementatie op basis van het ticket en de falende test. Controleer de argumenten en het verwachte gedrag. Laat de test ongewijzigd.')
            : file.path.startsWith('tests/') ? testPrompt
              : implementationPrompt + (phase === 'tests' ? ' Herstel de fout uit de foutuitvoer en laat de tests ongewijzigd.' : '')) + (previous ? ' Deze vorige poging is mislukt. Herhaal haar niet; herstel de oorzaak.' : '') + ' Geef alleen de volledige broncode als platte tekst, zonder uitleg. Volg de geplande exports en bestaande interfaces. Behoud bestaand gedrag. Verwijder of versoepel geen geldige assertions om een test te laten slagen.' + (Object.keys(extra).length ? ' Extra pakketten in dit project: ' + Object.keys(extra).join(', ') + '.' : ''),
          [
            'Ticket: ' + JSON.stringify(ticket).slice(0, 1800),
            'Je schrijft NU alleen dit bestand: ' + file.path + '. Andere bestanden hieronder zijn alleen ter referentie en mogen niet gekopieerd worden.\nTe schrijven bestand en exports: ' + JSON.stringify(file).slice(0, 800),
            'Imports en exports (gebruik exact deze importpaden en namen, verzin niets anders):\n' + await exportContract(workspace, file.path, files),
            'Foutuitvoer:\n' + feedbackFor(file.path, feedback).slice(0, 1800),
            ...(previous && diffFor(previous.diff, file.path) ? ['Vorige poging voor ' + file.path + ' (diff, alleen ter informatie):\n' + diffFor(previous.diff, file.path).slice(0, Math.min(6000, Math.floor(contextTokens * 0.5)))] : []),
            ...(!file.path.startsWith('tests/') ? [await existingCodeForSpec(workspace, files)].filter(Boolean) : []),
            ...(specTest && !file.path.startsWith('tests/') ? ['Test die deze code moet laten slagen (specificatie, niet wijzigen). Geef exact dit gedrag terug, ook bij lege of ongeldige invoer:\n' + specTest.slice(0, 4000)] : []),
            context,
          ].join('\n\n'), undefined, modelOptions,
        )
        const cleaned = typeof response === 'string' ? cleanGenerated(response) : ''
        const output = file.path.endsWith('.ts') ? pureTypeScript(cleaned) : cleaned
        if (output.trim().length < 20) {
          // Een leeg of bijna leeg antwoord telt als fout van dit bestand, zodat de herstelronde het opnieuw probeert.
          report(file.path + ' bijna leeg na opschonen (ruw antwoord ' + (typeof response === 'string' ? response.length : 0) + ' tekens: ' + JSON.stringify(typeof response === 'string' ? response.slice(0, 80) : response) + ').')
          if (!existsSync(join(workspace, file.path))) await writeFile(join(workspace, file.path), '')
          continue
        }
        if (output.length > 30_000) {
          throw new ModelFailure('Het model gaf geen bruikbare inhoud voor ' + file.path + '.')
        }
        const destination = join(workspace, file.path)
        await mkdir(resolve(destination, '..'), { recursive: true })
        const withoutSelf = ensureClearMocks(file.path, fixAliasImports(file.path, stripSelfImports(file.path, output), new Set([...await sourcePaths(workspace), ...files.map(entry => entry.path)])))
        if (withoutSelf !== output) report(file.path + ' · import van het bestand zelf verwijderd.')
        await writeFile(destination, withoutSelf)
        report(file.path + ' geschreven (' + output.length + ' tekens).')
      }
      await fixRootLibImports(workspace, pending, report)
      // Snelle controle vóór Docker: kapotte bestanden en ontbrekende imports kosten hier geen buildtijd.
      const problems = await precheck(workspace, pending, files)
      if (problems.length) {
        feedback = problems.map(problem => problem.message).join('\n')
        report('Snelle controle mislukt · ' + JSON.stringify(feedback.slice(0, 600)))
        const signature = errorSignature(feedback)
        if (signature === lastSignature) {
          report('Dezelfde fout als de vorige poging. Automatisch herstel stopt zodat de oorzaak zichtbaar blijft.')
          break
        }
        lastSignature = signature
        pending = filesAt(files, problems.map(problem => problem.path))
        // Een te groot bestand wordt eerst in kleinere bestanden verdeeld. Compacter vragen volstaat niet voor een klein model.
        for (const big of problems.filter(problem => problem.size && !problem.path.startsWith('tests/') && !splitDone.has(problem.path))) {
          splitDone.add(big.path)
          const added = await splitFile(workspace, big.path, files, modelOptions, report)
          for (const file of added) { phaseFiles.push(file) }
          if (added.length) {
            pending = [...added, ...pending.filter(file => !added.includes(file))]
            lastSignature = ''
          }
        }
        if (attempt < 3) report('Herstelbestanden: ' + pending.map(file => file.path).join(', '))
        continue
      }
      report(checkName + ' gestart in Docker.')
      const check = await verifyAttempt(workspace, phase, false, sandbox)
      feedback = check.output
      if (check.passed) {
        if (assertionRepair) {
          report('Typecheck en Nuxt-build na herstel van de implementatie.')
          const build = await verifyAttempt(workspace, 'implementation', false, sandbox)
          if (!build.passed) throw new ModelFailure('implementation: ' + build.output)
          report('Typecheck en Nuxt-build geslaagd.')
        }
        passed = true
        verified.push(checkName + ' geslaagd:\n' + check.output.slice(-2000))
        report(checkName + ' geslaagd.')
        break
      }
      report(checkName + ' mislukt · ' + JSON.stringify(feedback.slice(0, 1000)))
      // Een ontbrekend `type` in een import is mechanisch te herstellen, ook in bestanden uit eerdere tickets die het model nooit herziet.
      const autoFixed = phase === 'implementation' ? await fixTypeImports(workspace, feedback) : []
      if (autoFixed.length) {
        report('Type-imports automatisch hersteld in ' + autoFixed.join(', ') + '. Controle opnieuw.')
        const again = await verifyAttempt(workspace, phase, false, sandbox)
        feedback = again.output
        if (again.passed) {
          passed = true
          verified.push(checkName + ' geslaagd:\n' + again.output.slice(-2000))
          report(checkName + ' geslaagd.')
          break
        }
        report(checkName + ' mislukt · ' + JSON.stringify(feedback.slice(0, 1000)))
      }
      const signature = errorSignature(feedback)
      if (signature === lastSignature && !(assertionRepair && sidesTried.size < 2 && attempt < 3)) {
        report('Dezelfde fout als de vorige poging. Automatisch herstel stopt zodat de oorzaak zichtbaar blijft.')
        break
      }
      lastSignature = signature
      pending = await repairTargets(workspace, files, phaseFiles, feedback, phase)
      if (attempt < 3 && !(phase === 'tests' && /\bAssertionError\b/.test(feedback))) report('Herstelbestanden: ' + pending.map(file => file.path).join(', '))
    }
    if (!passed) throw new ModelFailure(phase + ': ' + feedback)
    await checkpoint('Ticket ' + (ticketIndex + 1) + ': ' + (phase === 'implementation' ? 'implementatie (typecheck en build geslaagd)' : 'tests (Vitest geslaagd)'))
    // De falende test van een vorige stap bestaat na het schoonmaken niet meer. Alleen als het testbestand er nog staat, is de fout nog van toepassing.
    const testsPresent = files.filter(file => file.path.startsWith('tests/')).every(file => existsSync(join(workspace, file.path)))
    feedback = phase === 'implementation' && typeof priorFailure === 'string' && priorFailure.startsWith('tests:') && testsPresent
      ? priorFailure : ''
  }
  } catch (failure) {
    if (input.finalAttempt && failure instanceof ModelFailure) {
      // Laat de laatste, mislukte poging zien op GitHub in een aparte branch, zodat een mens verder kan zonder master te raken.
      try {
        if (await stage()) await commit('Ticket ' + (ticketIndex + 1) + ': WIP (laatste poging, checks mislukt)')
        await push('--force', branch + ':refs/heads/' + branch + '-wip')
        report('Laatste poging gepusht naar ' + branch + '-wip om te bekijken: ' + url + '/tree/' + branch + '-wip')
      } catch (pushFailure) {
        report('WIP-branch pushen mislukt: ' + (pushFailure instanceof Error ? pushFailure.message.slice(0, 200) : String(pushFailure)))
      }
    }
    throw failure
  }
  if (await stage()) await commit('Ticket ' + (ticketIndex + 1) + ': ' + ticket.title)
  const ahead = Number((await git('rev-list', '--count', 'master..' + branch)).stdout.trim())
  if (!ahead) throw new ModelFailure('Dit ticket leverde geen codewijziging op.')
  // Controleer ook de definitieve combinatie; tijdens testherstel kan de implementatie zijn veranderd.
  // Een mislukte controle mag nooit een geverifieerde commit opleveren.
  if (sandbox) {
    const finalCheck = await verifyAttempt(workspace, 'implementation', true, true)
    if (!finalCheck.passed) throw new ModelFailure('Definitieve build of smokecheck mislukt:\n' + finalCheck.output)
    verified.push('Definitieve Nuxt-build en HTTP-smokecheck geslaagd.')
  }
  const verifiedSha = sandbox ? (await git('rev-parse', branch)).stdout.trim() : null
  report('Ticketbranch pushen: ' + branch)
  await push('--force', branch)
  await git('checkout', '-f', 'master')
  report('Pull request naar master maken.')
  const open = await gh('pr', 'list', '--repo', repo, '--head', branch, '--base', 'master', '--state', 'open', '--json', 'url', '--jq', '.[0].url // empty')
  const body = 'Night Shift bouwde dit ticket.\n\n## Acceptatiecriteria\n' + ticket.criteria.map(criterion => '- ' + criterion).join('\n')
    + (Object.keys(newPackages).length ? '\n\n## Nieuwe pakketten\n' + Object.entries(newPackages).map(([name, version]) => '- `' + name + '@' + version + '`').join('\n') + '\n\nControleer deze pakketten voordat je merget.' : '')
    + (isSandboxRepo(repo)
      ? '\n\nNight Shift probeert deze proef-PR automatisch te mergen nadat GitHub de exacte geteste commit vrijgeeft.'
      : '\n\nMerge deze PR in master. Night Shift start daarna automatisch het volgende ticket vanaf de nieuwe master.')
  const pr = open.stdout.trim() || (await gh('pr', 'create', '--repo', repo, '--head', branch, '--base', 'master',
    '--title', 'Ticket ' + (ticketIndex + 1) + ': ' + ticket.title, '--body', body)).stdout.trim().split('\n').pop()!
  db.prepare('UPDATE github_builds SET pr = ? WHERE build_id = ?').run(pr, buildId)
  verified.push('Pull request: ' + pr)
  return { workspace, pr, verifiedSha, result: verified.join('\n\n').slice(-8000) + '\nBranch: ' + url + '/tree/' + branch }
}

// Controleert de bestaande code voordat een ticket begint en past aan waar de regels dat vragen.
const baseNuxtConfig = "export default defineNuxtConfig({\n  modules: ['@pinia/nuxt'],\n  devServer: { host: 'localhost', port: 3000 },\n})\n"

// Zorgt dat nuxt.config.ts de Pinia-module bevat, ook in repo's die vóór Pinia zijn gemaakt.
export function withPinia(source: string) {
  if (source.includes('@pinia/nuxt')) return source
  const modules = source.match(/\bmodules\s*:\s*\[/)
  if (modules?.index !== undefined) return source.replace(/\bmodules\s*:\s*\[/, "modules: ['@pinia/nuxt', ")
  if (/defineNuxtConfig\(\{/.test(source)) return source.replace(/defineNuxtConfig\(\{/, "defineNuxtConfig({\n  modules: ['@pinia/nuxt'],")
  return baseNuxtConfig
}

const placeholderPage = '<template>\n  <main>Project in opbouw</main>\n</template>\n'

export async function reviewExisting(workspace: string, ticketName: string, options: Parameters<typeof ask>[3], report: (message: string) => void, commit: () => Promise<boolean>, restore: () => Promise<void>, sandbox = false) {
  const paths = await sourcePaths(workspace)
  if (!paths.length) return
  const files: PlannedFile[] = paths.map(path => ({ path, purpose: 'Bestaand bestand. Behoud gedrag en exports.', exports: [] }))
  // Een app.vue met paginainhoud wordt een pagina. app.vue zelf wordt de NuxtPage-shell.
  const appPath = join(workspace, 'app/app.vue')
  if (existsSync(appPath)) {
    const source = await readFile(appPath, 'utf8')
    if ((source.length > 1500 || !/<(?:NuxtPage|RouterView)\b/.test(source)) && !existsSync(join(workspace, 'app/pages/index.vue')) && !/Project in opbouw/.test(source)) {
      await mkdir(join(workspace, 'app/pages'), { recursive: true })
      await writeFile(join(workspace, 'app/pages/index.vue'), source)
      await writeFile(appPath, '<template>\n  <NuxtPage />\n</template>\n')
      files.push({ path: 'app/pages/index.vue', purpose: 'Startpagina met de inhoud die eerst in app/app.vue stond. Behoud gedrag en exports.', exports: [] })
      report('Controle bestaande code · inhoud van app/app.vue verplaatst naar app/pages/index.vue.')
    } else if (/Project in opbouw/.test(source) && !/<NuxtPage\b/.test(source)) {
      await mkdir(join(workspace, 'app/pages'), { recursive: true })
      if (!existsSync(join(workspace, 'app/pages/index.vue'))) await writeFile(join(workspace, 'app/pages/index.vue'), source)
      await writeFile(appPath, '<template>\n  <NuxtPage />\n</template>\n')
    }
  }
  // De startpagina van de scaffold is een placeholder. Die herstellen we zonder model, zodat de review geen tijd verspilt.
  const placeholderPath = join(workspace, 'app/pages/index.vue')
  if (existsSync(placeholderPath)) {
    const source = await readFile(placeholderPath, 'utf8')
    if (/Project in opbouw/.test(source) && source.length < 800 && source !== placeholderPage) {
      await writeFile(placeholderPath, placeholderPage)
      report('Controle bestaande code · placeholderpagina hersteld.')
    }
  }
  const splitDone = new Set<string>()
  for (let round = 1; round <= 2; round++) {
    // Bestaande tests zijn al gemerged en slaagden toen. Herschrijven kost tijd en gaf eerder een kapotte test (stijlregels gelden alleen voor nieuwe tests).
    const problems = (await precheck(workspace, files, files)).filter(problem => !problem.path.startsWith('tests/'))
    if (!problems.length) break
    if (round === 1) report('Controle bestaande code · ' + new Set(problems.map(problem => problem.path)).size + ' bestand(en) voldoen niet aan de regels: ' + [...new Set(problems.map(problem => problem.path))].join(', '))
    let pending = filesAt(files, problems.map(problem => problem.path))
    for (const big of problems.filter(problem => problem.size && !problem.path.startsWith('tests/') && !splitDone.has(problem.path))) {
      splitDone.add(big.path)
      const added = await splitFile(workspace, big.path, files, options, report)
      if (added.length) pending = [...added, ...pending.filter(file => !added.includes(file))]
    }
    for (const file of pending) {
      const problem = problems.find(entry => entry.path === file.path)?.message ?? ''
      report('Controle bestaande code · herschrijft ' + file.path + ' · ronde ' + round + '/2.')
      const context = await sourceContext(workspace, file.path, files, options?.contextTokens ?? defaultContext)
      const response = await ask(
        (file.path.startsWith('tests/') ? testPrompt : implementationPrompt) + ' Dit is een controle van bestaande code. Pas het bestand aan zodat het aan de regels voldoet en behoud gedrag, exports en acceptatiecriteria. Geef alleen de volledige broncode als platte tekst, zonder uitleg.',
        ['Huidige ticket: ' + ticketName, 'Te verbeteren bestand: ' + JSON.stringify(file).slice(0, 800), 'Geplande paden: ' + files.map(entry => entry.path).join(', '), 'Gevonden probleem:\n' + problem.slice(0, 1200), context].join('\n\n'),
        undefined, options,
      )
      const cleaned = typeof response === 'string' ? cleanGenerated(response) : ''
      const output = file.path.endsWith('.ts') ? pureTypeScript(cleaned) : cleaned
      if (!output || output.length > 30_000) continue
      await mkdir(resolve(workspace, file.path, '..'), { recursive: true })
      await writeFile(join(workspace, file.path), output)
    }
    await fixRootLibImports(workspace, files, report)
  }
  if (!await commit()) return
  report('Controle bestaande code · aanpassingen controleren met Nuxt-build en Vitest.')
  const build = await verifyAttempt(workspace, 'implementation', false, sandbox)
  const tests = build.passed && (await sourcePaths(workspace)).some(path => path.startsWith('tests/')) ? await verifyAttempt(workspace, 'tests', false, sandbox) : build
  if (build.passed && tests.passed) {
    report('Controle bestaande code · aanpassingen geslaagd en vastgelegd.')
    return
  }
  await restore()
  report('Controle bestaande code · aanpassingen verbeterden de build niet en zijn teruggedraaid · ' + JSON.stringify((tests.passed ? build : tests).output.slice(0, 400)))
}

// Nieuwe bestanden uit een splitsing krijgen de code van het oorspronkelijke bestand als bron.
const splitOrigins = new Map<string, { from: string; text: string }>()

// Alleen het deel van de diff dat bij dit bestand hoort. Een diff van meerdere bestanden werd door het model soms als antwoord gekopieerd.
export function diffFor(diff: string, path: string) {
  return diff.split(/^(?=diff --git )/m).filter(section => section.startsWith('diff --git ') && section.split('\n', 1)[0]!.endsWith(' b/' + path)).join('')
}

async function sourceContext(workspace: string, target: string, plan: PlannedFile[], contextTokens: number) {
  const existing = await sourcePaths(workspace)
  const preferred = [...new Set([target, ...plan.map(file => file.path), ...existing.filter(path => path.startsWith('lib/'))])]
  const present = new Set(existing)
  // Leave room for instructions, the ticket and the generated answer.
  let remaining = Math.min(11_000, Math.max(3000, Math.floor(contextTokens * 1.25)))
  const snippets: string[] = []
  const origin = splitOrigins.get(target)
  if (origin && !present.has(target)) {
    const text = origin.text.slice(0, 12_000)
    snippets.push('--- ' + origin.from + ' (te groot bestand dat verdeeld wordt; neem de onderdelen over die bij ' + target + ' horen)\n' + text)
    remaining -= text.length + 100
  }
  for (const path of preferred) {
    if (origin && path === origin.from) continue
    if (!present.has(path)) continue
    if (target.endsWith('.ts') && path.endsWith('.vue')) continue
    const source = await readFile(join(workspace, path), 'utf8')
    if (path === target) {
      // Het model schrijft het hele bestand terug. Een fragment zou de rest ervan wissen.
      if (source.length > maxFileChars) {
        // Een te groot bestand past niet veilig in de context: toon alleen de exports en laat het compact herschrijven.
        const exported = source.split('\n').filter(line => /^\s*export\b/.test(line)).join('\n').slice(0, 2000)
        snippets.push('--- ' + path + ' (bestaand bestand is te groot: ' + source.length + ' tekens). Schrijf het compact opnieuw, maximaal ' + maxFileChars + ' tekens, en behoud deze exports:\n' + exported)
        remaining -= exported.length + path.length + 150
        continue
      }
      snippets.push('--- ' + path + ' (huidige volledige inhoud)\n' + source)
      remaining -= source.length + path.length + 25
      continue
    }
    if (remaining <= 0) continue
    const limit = Math.min(remaining, 1600)
    const snippet = source.slice(0, limit)
    snippets.push('--- ' + path + (source.length > limit ? ' (fragment' : ' (') + (source.length > limit ? ', ' : '') + 'alleen ter referentie, niet kopiëren)\n' + snippet)
    remaining -= snippet.length + path.length + 25
  }
  return snippets.join('\n\n')
}

// Deze vaste controle komt van de worker; het model mag de opdracht niet wijzigen.
export const smokeCommand = `node --input-type=module -e '
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
const server = spawn(process.execPath, [".output/server/index.mjs"], {
  stdio: "inherit", env: { ...process.env, HOST: "127.0.0.1", PORT: "3100" },
});
try {
  let response;
  for (let attempt = 0; attempt < 30 && server.exitCode === null; attempt++) {
    response = await fetch("http://127.0.0.1:3100/", { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (response) break;
    await sleep(250);
  }
  if (!response?.ok || !response.headers.get("content-type")?.includes("text/html") || !(await response.text()).trim())
    throw new Error("Nuxt start niet of geeft geen geldige HTML op /.");
  console.log("HTTP-smokecheck /: OK");
} finally { server.kill(); }
'`

async function verify(workspace: string, phase: 'implementation' | 'tests', smoke = false, sandbox = false) {
  // Docker deelt het werkgeheugen met het model. Maak het model eerst vrij.
  say('Model uit het geheugen halen vóór Docker.')
  await unloadCurrent()
  const packageText = (await readFile(join(workspace, 'package.json'), 'utf8')).trim()
  const lockPath = join(workspace, 'pnpm-lock.yaml')
  const lock = sandbox && existsSync(lockPath) ? await readFile(lockPath, 'utf8') : ''
  const image = imageFor(sandbox ? 'sandbox-v1\n' + packageText + '\n' + lock : packageText)
  const available = await exec('docker', ['image', 'inspect', image], { timeout: 15_000 }).then(() => true, () => false)
  if (!available) {
    // pnpm voert geen installatiescripts uit van pakketten die niet zijn goedgekeurd. Het bronnen worden later gemount.
    const dockerfile = 'FROM node:24-alpine\nWORKDIR /app\nRUN npm install -g pnpm@' + pnpmVersion + ' --no-audit --no-fund\nCOPY package.json .\n'
      + (sandbox ? (lock ? 'COPY pnpm-lock.yaml .\nRUN pnpm install --frozen-lockfile --ignore-scripts\n'
        : 'RUN pnpm install --no-frozen-lockfile --ignore-scripts\n') : 'RUN pnpm install\n')
    const directory = resolve('.night-shift', 'docker-nuxt', image.split(':')[1]!)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'Dockerfile'), dockerfile)
    await writeFile(join(directory, 'package.json'), packageText + '\n')
    if (lock) await writeFile(join(directory, 'pnpm-lock.yaml'), lock)
    await withHeartbeat('Docker-image ' + image + ' bouwen (eerste keer of na een pakketwijziging, kan enkele minuten duren)', say, () =>
      exec('docker', ['build', '-t', image, directory], { timeout: 600_000, maxBuffer: 512_000 }))
      .catch(error => { throw new InfraFailure('Docker kon de dependencies niet installeren: ' + failureMessage(error)) })
  }
  if (sandbox && !lock) {
    const { stdout } = await exec('docker', ['run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
      image, 'cat', '/app/pnpm-lock.yaml'], { timeout: 15_000, maxBuffer: 2_000_000 })
    if (!stdout.startsWith('lockfileVersion:')) throw new InfraFailure('Docker leverde geen geldige pnpm-lockfile af.')
    await writeFile(lockPath, stdout)
  }
  const container = 'nightshift-check-' + randomUUID()
  const checkLabel = phase === 'implementation' ? 'Typecheck en Nuxt-build in Docker' : 'Vitest in Docker'
  const { stdout } = await withHeartbeat(checkLabel, say, () => exec('docker', [
    'run', '--rm', '--name', container, '--network', 'none', '-e', 'NO_COLOR=1', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--pids-limit', '128', '--memory', '2048m', '--cpus', '2',
    '--mount', 'type=bind,src=' + workspace + ',dst=/source,readonly', image,
    'sh', '-ec', 'cp -r /source/app /app; for dir in ' + sourceDirectories.filter(dir => dir !== 'app').join(' ') + '; do if [ -d /source/$dir ]; then cp -r /source/$dir /app; fi; done; for file in nuxt.config.ts app.config.ts vitest.config.ts tsconfig.json; do if [ -f /source/$file ]; then cp /source/$file /app; fi; done; ' +
      (phase === 'implementation' ? 'pnpm exec nuxi typecheck && pnpm run build' + (smoke ? ' && pnpm test && ' + smokeCommand : '') : 'pnpm exec nuxi prepare && pnpm test'),
  ], { timeout: 300_000, maxBuffer: 256_000 }).catch(async failure => {
    if (failure.killed || failure.code === 'ABORT_ERR' || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      await run('docker', ['rm', '-f', container], { timeout: 10_000 }).catch(() => {})
    }
    throw failure
  }), 1000)
  return stdout
}

async function verifyAttempt(workspace: string, phase: 'implementation' | 'tests', smoke = false, sandbox = false) {
  try {
    return { passed: true, output: await verify(workspace, phase, smoke, sandbox) }
  } catch (failure) {
    const error = failure as { code?: unknown; stderr?: string; stdout?: string; message?: string }
    // Exitcode 1 (build, Vitest) en 2 (nuxi typecheck) zijn controlefouten. Andere codes betekenen dat Docker zelf faalt.
    if (error.code !== 1 && error.code !== 2) throw failure
    return { passed: false, output: cleanOutput(cleanDiagnostics([error.stderr, error.stdout, error.message].filter(Boolean).join('\n'))).slice(0, 8000) }
  }
}

// Vraagt het model een te groot bestand te verdelen. Het oorspronkelijke pad blijft bestaan en gebruikt de nieuwe bestanden.
export async function splitFile(workspace: string, path: string, files: PlannedFile[], options: Parameters<typeof ask>[3], report: (message: string) => void) {
  const original = files.find(file => file.path === path)
  if (!original) return []
  const source = await readFile(join(workspace, path), 'utf8')
  const exported = source.split('\n').filter(line => /^\s*export\b/.test(line)).join('\n').slice(0, 1500)
  const schema = { type: 'object', required: ['files'], properties: { files: {
    type: 'array', minItems: 2, maxItems: 4, items: { type: 'object', required: ['path', 'purpose'], properties: {
      path: { type: 'string' }, purpose: { type: 'string' }, exports: { type: 'array', items: { type: 'string' } },
    } },
  } } }
  report(path + ' is te groot (' + source.length + ' tekens). Verdelen in kleinere bestanden.')
  const taken = new Set([...files.map(file => file.path), ...await sourcePaths(workspace)])
  for (let attempt = 1; attempt <= 2; attempt++) {
    const answer = await ask(
      'Het bestand ' + path + ' is te groot. Bedenk 2 tot 4 NIEUWE kleinere bestanden (andere paden, .ts of .vue, in app/ of lib/) waarin de logica of UI verdeeld wordt, elk met één verantwoordelijkheid en maximaal 150 regels. ' +
      'Het bestand ' + path + ' blijft bestaan als dun bestand dat de nieuwe bestanden gebruikt en zijn huidige exports behoudt. Geef geen code.',
      { path, purpose: original.purpose, currentExports: exported, outline: source.slice(0, 1800), bestaandePaden: [...taken] }, schema, options,
    ) as { files?: Partial<PlannedFile>[] } | null
    const created = answer?.files
    if (Array.isArray(created) && created.length >= 2 && created.length <= 4
      && created.every(file => typeof file?.path === 'string' && typeof file.purpose === 'string' && allowed(file.path) && !file.path.startsWith('tests/') && !taken.has(file.path))
      && new Set(created.map(file => file.path)).size === created.length) {
      const added = created.map(file => ({ path: file.path!, purpose: file.purpose!, exports: Array.isArray(file.exports) ? file.exports.filter(name => typeof name === 'string') : [] }))
      for (const file of added) splitOrigins.set(file.path, { from: path, text: source })
      files.splice(files.indexOf(original), 0, ...added)
      original.purpose = 'Dun bestand dat ' + added.map(file => file.path).join(', ') + ' gebruikt en de bestaande exports behoudt. ' + original.purpose
      report('Nieuwe bestanden: ' + added.map(file => file.path).join(', '))
      return added
    }
  }
  report('Verdelen is niet gelukt. Het bestand wordt compacter herschreven.')
  return []
}

async function planImplementation(
  ticket: { title: string; criteria: string[] },
  paths: string[],
  extra: Extra,
  options: Parameters<typeof ask>[3],
  report: (message: string) => void,
): Promise<{ files: PlannedFile[]; added: Extra }> {
  // De PM heeft de bestanden al bepaald en gecontroleerd. Gebruik die direct: dat is sneller en consistenter dan opnieuw plannen.
  const fromTicket = (ticket as { files?: PlannedFile[] }).files
  if (Array.isArray(fromTicket) && fromTicket.length >= 1 && fromTicket.length <= 3 && fromTicket.every(file => typeof file?.path === 'string' && typeof file.purpose === 'string'
    && allowed(normalizePath(file.path)) && !file.path.startsWith('tests/') && (!rootFiles.includes(normalizePath(file.path)) || /config|instelling|poort|module/i.test(JSON.stringify(ticket))))) {
    const files = normalizeTicket({ title: '', criteria: [], files: fromTicket }).files!.map(file => ({ path: file.path, purpose: file.purpose, exports: Array.isArray(file.exports) ? file.exports.filter(name => typeof name === 'string') : [] }))
    report('Bestandenplan uit het ticket: ' + files.map(file => file.path).join(', '))
    return { files, added: {} }
  }
  let feedback = ''
  const schema = { type: 'object', required: ['files'], properties: { files: {
    type: 'array', minItems: 1, maxItems: 3, items: { type: 'object', required: ['path', 'purpose'], properties: {
      path: { type: 'string' }, purpose: { type: 'string' }, exports: { type: 'array', items: { type: 'string' } },
    } },
  }, packages: { type: 'array', maxItems: 3, items: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, reason: { type: 'string' } } } } } }
  for (let attempt = 1; attempt <= 3; attempt++) {
    const answer = await ask(
      'Plan alleen implementatiebestanden voor dit ticket in afhankelijkheidsvolgorde. Gebruik paden zoals lib/task.ts, app/components/TaskList.vue, app/pages/index.vue, app/composables/useTasks.ts, app/layouts/default.vue, server/api/tasks.get.ts of shared/types.ts. Elk scherm is een pagina in app/pages (Nuxt file-based routing); app/app.vue blijft <NuxtPage /> en krijgt nooit paginainhoud. Gedeelde state doe je met een Pinia-store in app/stores/<naam>.ts (Pinia is al geïnstalleerd). Heeft dit ticket een ander extra npm-pakket nodig, noem het dan in packages met een reden. Kies alleen bekende, goed onderhouden pakketten en geen pakketten die al beschikbaar zijn. Raak nuxt.config.ts en app.config.ts alleen aan als het ticket zelf om configuratie vraagt. Houd het ticket klein: plan alleen wat dit ticket nodig heeft, liefst 1 of 2 bestanden en nooit meer dan 3. Een pagina blijft dun (maximaal 60 regels) en gebruikt componenten en stores die al bestaan of in dit ticket gepland zijn. Maak kleine bestanden met één verantwoordelijkheid, maximaal 150 regels per bestand. Hergebruik bestaande paden. Geef elk bestand een doel en, indien van toepassing, de namen van publieke exports. Geef geen code of testbestanden.',
      { ticket, paths, feedback, beschikbarePakketten: availableFor(extra) }, schema, options,
    ) as { files?: Partial<PlannedFile>[]; packages?: { name?: unknown }[] } | null
    const files = answer?.files
    const requested = (Array.isArray(answer?.packages) ? answer.packages : []).filter(entry => typeof entry?.name === 'string').map(entry => ({ name: String(entry.name).trim() }))
    const lookup = await resolveExtra(requested, extra)
    if (lookup.problems.length) {
      feedback = 'Pakketten geweigerd: ' + lookup.problems.join(' ') + ' Plan zonder deze pakketten.'
    } else if (!Array.isArray(files) || files.length < 1 || files.length > 3) {
      feedback = 'Geef een lijst met 1 tot 3 kleine implementatiebestanden. Is het ticket te groot, plan dan alleen het eerste samenhangende deel.'
    } else if (files.some(file => typeof file?.path !== 'string' || !allowed(file.path) || file.path.startsWith('tests/'))) {
      feedback = 'Gebruik alleen paden in app/, lib/, server/, shared/ of public/ (.ts, .vue, .scss, .css, .json of .svg), of nuxt.config.ts en app.config.ts, zonder ./ ervoor. API-routes zijn .ts-bestanden in server/api.'
    } else if (files.some(file => rootFiles.includes(file.path!)) && !/config|instelling|poort|module/i.test(JSON.stringify(ticket))) {
      feedback = 'Plan nuxt.config.ts en app.config.ts niet: dit ticket vraagt niet om configuratie.'
    } else if (new Set(files.map(file => file.path)).size !== files.length) {
      feedback = 'Elk bestandspad mag maar één keer voorkomen.'
    } else if (files.some(file => typeof file.purpose !== 'string' || !file.purpose.trim()
      || (file.exports !== undefined && (!Array.isArray(file.exports) || file.exports.some(name => typeof name !== 'string'))))) {
      feedback = 'Geef voor elk bestand een doel en eventueel een lijst met exportnamen.'
    } else {
      return { files: files.map(file => ({ path: file.path!, purpose: file.purpose!, exports: file.exports ?? [] })), added: lookup.added }
    }
    report('Bestandenplan afgekeurd · poging ' + attempt + '/3 · ' + feedback)
  }
  throw new ModelFailure('Ongeldig bestandenplan na drie pogingen. ' + feedback)
}

// Bestaande repo's kregen eerder npm-instructies. Werk die bij zodat de README bij de pakketmanager past.
async function migrateReadmeToPnpm(workspace: string) {
  const path = join(workspace, 'README.md')
  if (!existsSync(path)) return
  const source = await readFile(path, 'utf8')
  const migrated = source.replace('`npm install` gevolgd door `npm run dev`.\nTests draaien met `npm test`.\n', startInstructions)
  if (migrated !== source) await writeFile(path, migrated)
}

// De testspecificatie wordt geschreven zonder de nieuwe code, maar de bestaande stores en lib-bestanden bestaan al. Laat het model hun echte vorm zien,
// zodat het niet gokt welke velden, functies en importnamen er zijn.
export async function existingCodeForSpec(workspace: string, plan: PlannedFile[]) {
  const planned = new Set(plan.map(file => file.path))
  const paths = (await sourcePaths(workspace))
    .filter(path => /\.ts$/.test(path) && !path.startsWith('tests/') && !planned.has(path))
    .sort((a, b) => Number(/^app\/stores\//.test(b)) - Number(/^app\/stores\//.test(a)))
  const parts: string[] = []
  let used = 0
  for (const path of paths) {
    if (used >= 3000) break
    const source = (await readFile(join(workspace, path), 'utf8')).slice(0, 1800)
    parts.push('// ' + path + '\n' + source)
    used += source.length
  }
  return parts.length ? 'Bestaande code waar de test mee samenwerkt (alleen lezen, gebruik exact deze namen en velden, niet wijzigen):\n' + parts.join('\n\n') : ''
}
