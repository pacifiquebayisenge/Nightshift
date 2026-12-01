import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from "node:fs"
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve, posix } from 'node:path'
import { promisify } from 'node:util'
import { ask, contextTokens } from './model.ts'
import { activity } from './activity.ts'
import { db } from './db.ts'

const exec = promisify(execFile)
const pnpmVersion = '10.34.9'
const packageJson = {
  private: true, type: 'module', packageManager: 'pnpm@' + pnpmVersion,
  scripts: { dev: 'nuxt dev', build: 'nuxt build', test: 'vitest run --config vitest.config.ts' },
  // De testpakketten laten Vue-componenten in Vitest draaien: @vitejs/plugin-vue leest .vue-bestanden en happy-dom levert de DOM.
  devDependencies: { vitest: '4.1.0', typescript: '5.9.3', '@vue/test-utils': '2.6.0', '@vitejs/plugin-vue': '6.0.11', 'happy-dom': '21.0.4', sass: '1.108.2' },
  dependencies: { nuxt: '4.7.0', vue: '3.5.46', 'vue-router': '4.6.4', zod: '4.6.7' },
}
const dependencies = JSON.stringify(packageJson, null, 2)
// De tag volgt de inhoud van package.json, zodat een gewijzigde pakketlijst vanzelf een nieuwe image bouwt.
const image = 'nightshift-nuxt:' + createHash('sha256').update(dependencies).digest('hex').slice(0, 12)
// Onder pnpm kun je alleen directe dependencies importeren. Dit zijn de pakketten die het model mag gebruiken.
// sass wordt alleen door Vite gebruikt voor <style lang="scss"> en wordt nooit geïmporteerd.
const availablePackages = [...Object.keys(packageJson.dependencies), ...Object.keys(packageJson.devDependencies)].filter(name => name !== 'sass')
const vitestConfig = "import { defineConfig } from 'vitest/config'\nimport vue from '@vitejs/plugin-vue'\nexport default defineConfig({ plugins: [vue()], test: { environment: 'happy-dom', globals: true, include: ['tests/**/*.test.ts'] } })\n"
const startInstructions = '`pnpm install` gevolgd door `pnpm dev`. De app draait op http://localhost:3000.\nTests draaien met `pnpm test`.\nInstalleer pnpm ' + pnpmVersion + ' met `corepack enable` of `npm install -g pnpm@' + pnpmVersion + '`.\n'
const segment = '\\[?[a-zA-Z0-9_-]+\\]?'
const filePattern = new RegExp('^(?:app|tests|lib)/(?:' + segment + '/)*' + segment + '(?:\\.[a-zA-Z0-9_-]+)+$')
const allowed = (path: string) => filePattern.test(path) && (path.startsWith('tests/') ? path.endsWith('.test.ts') : /\.(vue|ts|css)$/.test(path))

export async function buildOnGitHub(input: {
  buildId: string; projectId: string; ticketIndex: number; brief: string; tickets: { title: string; criteria: string[] }[]
  target: { name: string; description: string; repo: string | null }
}) {
  const { buildId, projectId, ticketIndex, brief, tickets, target } = input
  const workspace = resolve('.night-shift', 'github', buildId)
  const trace = { agent: 'Developer', projectId }
  await mkdir(workspace, { recursive: true })
  const command = (bin: string, args: string[], timeout = 60_000) =>
    exec(bin, args, { cwd: workspace, timeout, maxBuffer: 512_000 })
  const git = (...args: string[]) => command('git', ['-c', 'core.hooksPath=/dev/null', ...args])
  const gh = (...args: string[]) => command('gh', args)
  const owner = (await gh('api', 'user', '--jq', '.login')).stdout.trim()
  const repo = target.repo ?? owner + '/' + target.name
  if (!target.repo) {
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
  const push = (...refs: string[]) => git('-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push', 'origin', ...refs)
  if (!await git('rev-parse', '--verify', 'master').then(() => true, () => false)) {
    await writeFile(join(workspace, 'package.json'), dependencies + '\n')
    await writeFile(join(workspace, 'nuxt.config.ts'), "export default defineNuxtConfig({\n  devServer: { host: 'localhost', port: 3000 },\n})\n")
    await writeFile(join(workspace, '.gitignore'), 'node_modules/\n.nuxt/\n.output/\n')
    await writeFile(join(workspace, 'README.md'), '# ' + target.name + '\n\n' + brief + '\n\n## Lokaal starten\n\n' + startInstructions)
    await mkdir(join(workspace, 'app'), { recursive: true })
    await mkdir(join(workspace, 'app/pages'), { recursive: true })
    await writeFile(join(workspace, 'app/app.vue'), '<template>\n  <NuxtPage />\n</template>\n')
    await writeFile(join(workspace, 'app/pages/index.vue'), '<template><main>Project in opbouw</main></template>\n')
    await git('add', '--', 'package.json', 'nuxt.config.ts', '.gitignore', 'README.md', 'app/app.vue', 'app/pages/index.vue')
    await git('-c', 'user.name=Night Shift', '-c', 'user.email=nightshift@users.noreply.github.com', 'commit', '-m', 'Initialize Nuxt project')
  }
  await push('master')
  const integration = 'nightshift/integration'
  if (!await git('show-ref', '--verify', 'refs/heads/' + integration).then(() => true, () => false)) await git('branch', integration, 'master')
  const branch = 'nightshift/ticket-' + (ticketIndex + 1)
  await git('checkout', integration)
  // Reuse the same checkout and branch after a retry.
  await git('checkout', '-B', branch, integration)
  const ticket = tickets[ticketIndex]!
  await writeFile(join(workspace, 'package.json'), dependencies + '\n')
  await migrateReadmeToPnpm(workspace)
  await writeFile(join(workspace, 'vitest.config.ts'), vitestConfig)
  const report = (message: string) => activity(trace.agent, projectId, 'Ticket ' + (ticketIndex + 1) + '/' + tickets.length + ' · ' + message)
  // Het antwoord deelt het contextvenster met de prompt. Begrens het zodat een lus niet tot de timeout doorgaat.
  const modelOptions = { trace, think: false, contextTokens, maxTokens: Math.floor(contextTokens / 2) }
  report('Ollama-context ingesteld op ' + contextTokens + ' tokens.')
  report('Bestandspaden en publieke exports plannen.')
  const priorFailure = db.prepare('SELECT result FROM ticket_runs WHERE build_id = ? AND ticket_index = ?').get(buildId, ticketIndex)?.result
  // Een nieuwe start begint met de code van de integratiebranch. Restanten van een mislukte run zijn alleen bedoeld voor een herstelpoging.
  const retrying = typeof priorFailure === 'string' && priorFailure.length > 0
  if (!retrying) {
    await git('reset', '-q').catch(() => undefined)
    await git('checkout', '--', 'app', 'lib', 'tests').catch(() => undefined)
    await git('clean', '-fdq', '--', 'app', 'lib', 'tests').catch(() => undefined)
  }
  // Eerst de bestaande code controleren. Aanpassingen worden gecontroleerd en apart vastgelegd, of teruggedraaid.
  if (!retrying) await reviewExisting(workspace, ticket.title, modelOptions, report,
    async () => {
      await git('add', '--', ...await sourcePaths(workspace))
      if (!(await git('diff', '--cached', '--name-only')).stdout.trim()) return false
      return true
    },
    async () => {
      await git('reset', '-q').catch(() => undefined)
      await git('checkout', '--', 'app', 'lib', 'tests').catch(() => undefined)
      await git('clean', '-fdq', '--', 'app', 'lib', 'tests').catch(() => undefined)
    })
  if ((await git('diff', '--cached', '--name-only')).stdout.trim()) {
    await git('-c', 'user.name=Night Shift', '-c', 'user.email=nightshift@users.noreply.github.com', 'commit', '-m', 'Ticket ' + (ticketIndex + 1) + ': bestaande code gecontroleerd')
  }
  const paths = await sourcePaths(workspace)
  const files = await planImplementation(ticket, paths, modelOptions, report)
  files.push({ path: 'tests/ticket-' + (ticketIndex + 1) + '.test.ts', purpose: 'Test de acceptatiecriteria van dit ticket met Vitest.', exports: [] })
  report('Bestandenplan: ' + files.map(file => file.path).join(', '))
  let feedback = typeof priorFailure === 'string' ? cleanDiagnostics(priorFailure) : ''
  const verified: string[] = []
  for (const phase of ['implementation', 'tests'] as const) {
    const phaseFiles = files.filter(file => file.path.startsWith('tests/') === (phase === 'tests'))
    const checkName = phase === 'implementation' ? 'Nuxt-build' : 'Vitest'
    let passed = false
    let pending = phaseFiles
    if (phase === 'implementation' && feedback.startsWith('tests:') && phaseFiles.every(file => existsSync(join(workspace, file.path)))) {
      pending = []
    }
    if (feedback.startsWith(phase + ':')
      && phaseFiles.every(file => existsSync(join(workspace, file.path)))) {
      pending = await repairTargets(workspace, files, phaseFiles, feedback, phase)
      if (phase === 'implementation' && await fixRootLibImports(workspace, pending, report)) {
        report('Nuxt-build opnieuw gestart na importcorrectie.')
        const check = await verifyAttempt(workspace, phase)
        feedback = check.output
        passed = check.passed
        if (passed) report('Nuxt-build geslaagd.')
        else pending = await repairTargets(workspace, files, phaseFiles, feedback, phase)
      }
    }
    let lastSignature = ''
    const splitDone = new Set<string>()
    for (let attempt = 1; !passed && attempt <= 3; attempt++) {
      const assertionRepair = phase === 'tests' && /\bAssertionError\b/.test(feedback)
      if (assertionRepair) {
        pending = await assertionSources(workspace, files, feedback)
        if (!pending.length) throw new Error('tests: Geen betrokken implementatiebestand gevonden. De falende test blijft behouden.\n' + feedback)
        report('Vitest-assertion · test behouden · herstel: ' + pending.map(file => file.path).join(', '))
      }
      for (const file of pending) {
        report('Schrijft ' + file.path + ' · poging ' + attempt + '/3.')
        const context = await sourceContext(workspace, file.path, files, contextTokens)
        const response = await ask(
          (assertionRepair
            ? 'Herstel de TypeScript-implementatie op basis van het ticket en de falende test. Controleer de argumenten en het verwachte gedrag. Laat de test ongewijzigd.'
            : file.path.startsWith('tests/') ? testPrompt
              : implementationPrompt + (phase === 'tests' ? ' Herstel de fout uit de foutuitvoer en laat de tests ongewijzigd.' : '')) + ' Geef alleen de volledige broncode als platte tekst, zonder uitleg. Volg de geplande exports en bestaande interfaces. Behoud bestaand gedrag. Verwijder of versoepel geen geldige assertions om een test te laten slagen.',
          [
            'Ticket: ' + JSON.stringify(ticket).slice(0, 1800),
            'Te schrijven bestand en exports: ' + JSON.stringify(file).slice(0, 800),
            'Geplande paden: ' + files.map(entry => entry.path).join(', '),
            'Foutuitvoer:\n' + feedbackFor(file.path, feedback).slice(0, 1800),
            context,
          ].join('\n\n'), undefined, modelOptions,
        )
        const cleaned = typeof response === 'string' ? cleanGenerated(response) : ''
        const output = file.path.endsWith('.ts') ? pureTypeScript(cleaned) : cleaned
        if (!output || output.length > 30_000) {
          throw new Error('Qwen gaf geen bruikbare inhoud voor ' + file.path + '.')
        }
        const destination = join(workspace, file.path)
        await mkdir(resolve(destination, '..'), { recursive: true })
        await writeFile(destination, output)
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
      const check = await verifyAttempt(workspace, phase)
      feedback = check.output
      if (check.passed) {
        if (assertionRepair) {
          report('Nuxt-build na herstel van de implementatie.')
          const build = await verifyAttempt(workspace, 'implementation')
          if (!build.passed) throw new Error('implementation: ' + build.output)
          report('Nuxt-build geslaagd.')
        }
        passed = true
        verified.push(checkName + ' geslaagd:\n' + check.output.slice(-2000))
        report(checkName + ' geslaagd.')
        break
      }
      report(checkName + ' mislukt · ' + JSON.stringify(feedback.slice(0, 1000)))
      const signature = errorSignature(feedback)
      if (signature === lastSignature) {
        report('Dezelfde fout als de vorige poging. Automatisch herstel stopt zodat de oorzaak zichtbaar blijft.')
        break
      }
      lastSignature = signature
      pending = await repairTargets(workspace, files, phaseFiles, feedback, phase)
      if (attempt < 3 && !(phase === 'tests' && /\bAssertionError\b/.test(feedback))) report('Herstelbestanden: ' + pending.map(file => file.path).join(', '))
    }
    if (!passed) throw new Error(phase + ': ' + feedback)
    feedback = phase === 'implementation' && typeof priorFailure === 'string' && priorFailure.startsWith('tests:')
      ? priorFailure : ''
  }
  await git('add', '--', 'package.json', 'vitest.config.ts', ...(existsSync(join(workspace, 'README.md')) ? ['README.md'] : []), ...await sourcePaths(workspace))
  const changed = (await git('diff', '--cached', '--name-only')).stdout.trim()
  if (!changed) throw new Error('Dit ticket leverde geen codewijziging op.')
  await git('-c', 'user.name=Night Shift', '-c', 'user.email=nightshift@users.noreply.github.com', 'commit', '-m', 'Ticket ' + (ticketIndex + 1) + ': ' + ticket.title)
  report('Ticketbranch pushen: ' + branch)
  await push(branch)
  await git('checkout', integration)
  report('Ticket integreren in ' + integration + '.')
  await git('merge', '--ff-only', branch)
  await push(integration)
  const completed = Number(db.prepare("SELECT count(*) AS total FROM ticket_runs WHERE build_id = ? AND status IN ('review', 'done')").get(buildId)?.total)
  if (completed + 1 === tickets.length) {
    const old = await gh('pr', 'list', '--repo', repo, '--head', integration, '--base', 'master', '--json', 'url', '--jq', '.[0].url // empty')
    const pr = old.stdout.trim() || (await gh('pr', 'create', '--repo', repo, '--head', integration, '--base', 'master',
      '--draft', '--title', 'Night Shift: eerste werkende versie', '--body', 'Tickets zijn geïntegreerd. Bekijk de README om de Nuxt-app lokaal te starten en te testen.')).stdout.trim()
    db.prepare('UPDATE github_builds SET pr = ? WHERE build_id = ?').run(pr, buildId)
    verified.push('Draft PR: ' + pr)
  }
  return { workspace, result: verified.join('\n\n').slice(-8000) + '\nBranch: ' + url + '/tree/' + branch }
}

// Controleert de bestaande code voordat een ticket begint en past aan waar de regels dat vragen.
export async function reviewExisting(workspace: string, ticketName: string, options: Parameters<typeof ask>[3], report: (message: string) => void, commit: () => Promise<boolean>, restore: () => Promise<void>) {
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
  const splitDone = new Set<string>()
  for (let round = 1; round <= 2; round++) {
    const problems = await precheck(workspace, files, files)
    if (!problems.length) break
    if (round === 1) report('Controle bestaande code · ' + problems.length + ' bestand(en) voldoen niet aan de regels: ' + problems.map(problem => problem.path).join(', '))
    let pending = filesAt(files, problems.map(problem => problem.path))
    for (const big of problems.filter(problem => problem.size && !problem.path.startsWith('tests/') && !splitDone.has(problem.path))) {
      splitDone.add(big.path)
      const added = await splitFile(workspace, big.path, files, options, report)
      if (added.length) pending = [...added, ...pending.filter(file => !added.includes(file))]
    }
    for (const file of pending) {
      const problem = problems.find(entry => entry.path === file.path)?.message ?? ''
      report('Controle bestaande code · herschrijft ' + file.path + ' · ronde ' + round + '/2.')
      const context = await sourceContext(workspace, file.path, files, contextTokens)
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
  const build = await verifyAttempt(workspace, 'implementation')
  const tests = build.passed && (await sourcePaths(workspace)).some(path => path.startsWith('tests/')) ? await verifyAttempt(workspace, 'tests') : build
  if (build.passed && tests.passed) {
    report('Controle bestaande code · aanpassingen geslaagd en vastgelegd.')
    return
  }
  await restore()
  report('Controle bestaande code · aanpassingen verbeterden de build niet en zijn teruggedraaid · ' + JSON.stringify((tests.passed ? build : tests).output.slice(0, 400)))
}

async function sourcePaths(workspace: string) {
  const directories = ['app', 'lib', 'tests'].filter(dir => existsSync(join(workspace, dir)))
  return (await Promise.all(directories.map(async dir =>
    (await readdir(join(workspace, dir), { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(workspace.length + 1)),
  ))).flat().filter(allowed).sort()
}

const maxFileChars = 9000
// Nieuwe bestanden uit een splitsing krijgen de code van het oorspronkelijke bestand als bron.
const splitOrigins = new Map<string, { from: string; text: string }>()

const implementationPrompt = 'Houd het bestand compact en onder ' + maxFileChars + ' tekens. Schrijf Nuxt 4-code in TypeScript. Schrijf elk .vue-bestand met de blokken in deze volgorde, en alleen de blokken die nodig zijn: eerst <template>, dan <script setup lang="ts">, dan <style scoped lang="scss">. <script> bevat altijd setup en <style> altijd scoped en lang="scss" (SCSS is beschikbaar, gebruik genest SCSS en geen losse CSS-bestanden). Schermen zijn pagina’s in app/pages (Nuxt file-based routing: app/pages/index.vue is /, app/pages/tasks/[id].vue is /tasks/:id). Houd pagina’s dun en zet de eigenlijke UI in componenten in app/components. app/app.vue bevat alleen <NuxtPage /> (en eventueel <NuxtLayout>) en nooit paginainhoud. Navigeer met <NuxtLink to="/pad"> of navigateTo. Eén bestand heeft één verantwoordelijkheid en blijft kort. Verplaats extra logica naar een eigen bestand in lib/ of app/composables/. In Nuxt 4 wijst ~ naar de map app/, niet naar de reporoot. Importeer bestanden uit lib/ daarom met een relatief pad zoals ../lib/task en nooit met ~/lib. Importeer ref, computed en andere Vue-functies expliciet uit "vue". Importeer alleen bestanden die bestaan of in de geplande paden staan en verzin geen modules zoals ~/types. Gebruik alleen deze pakketten: ' + availablePackages.join(', ') + '. Begin direct met de code en herhaal het bestandspad niet.'
const testPrompt = 'Houd het bestand compact en onder ' + maxFileChars + ' tekens. Schrijf Vitest-tests voor de bestaande implementatie. De omgeving is happy-dom. describe, it, expect, vi en beforeEach zijn globaal beschikbaar. Test een Vue-component met mount uit @vue/test-utils en zet global: { stubs: { NuxtLink: true } } bij componenten die NuxtLink gebruiken. Test pagina’s niet zelf, maar de componenten en lib-functies erachter. Zet vi.mock bovenaan het bestand. Importeer code met een relatief pad zoals ../lib/task. Gebruik geen ~ of @ in imports. Gebruik alleen deze pakketten: ' + availablePackages.join(', ') + '. Begin direct met de code en herhaal het bestandspad niet.'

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
    snippets.push('--- ' + path + (source.length > limit ? ' (fragment)' : '') + '\n' + snippet)
    remaining -= snippet.length + path.length + 25
  }
  return snippets.join('\n\n')
}

async function verify(workspace: string, phase: 'implementation' | 'tests') {
  const available = await exec('docker', ['image', 'inspect', image], { timeout: 15_000 }).then(() => true, () => false)
  if (!available) {
    // Install only our fixed scaffold dependencies. Generated files are mounted later.
    const dockerfile = 'FROM node:24-alpine\nWORKDIR /app\nRUN npm install -g pnpm@' + pnpmVersion + ' --no-audit --no-fund\nRUN echo ' + "'" + dependencies.replace(/\n/g, '') + "'" + ' > package.json && pnpm install\n'
    const directory = resolve('.night-shift', 'docker-nuxt')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'Dockerfile'), dockerfile)
    await exec('docker', ['build', '-t', image, directory], { timeout: 600_000, maxBuffer: 512_000 })
  }
  const container = 'nightshift-check-' + randomUUID()
  const { stdout } = await exec('docker', [
    'run', '--rm', '--name', container, '--network', 'none', '-e', 'NO_COLOR=1', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--pids-limit', '128', '--memory', '1536m', '--cpus', '2',
    '--mount', 'type=bind,src=' + workspace + ',dst=/source,readonly', image,
    'sh', '-ec', 'cp -r /source/app /app; for dir in lib tests; do if [ -d /source/$dir ]; then cp -r /source/$dir /app; fi; done; cp /source/nuxt.config.ts /source/vitest.config.ts /app; ' +
      (phase === 'implementation' ? 'pnpm run build' : 'pnpm test'),
  ], { timeout: 300_000, maxBuffer: 256_000 }).catch(async failure => {
    if (failure.killed || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      await exec('docker', ['rm', '-f', container], { timeout: 10_000 }).catch(() => {})
    }
    throw failure
  })
  return stdout
}

async function verifyAttempt(workspace: string, phase: 'implementation' | 'tests') {
  try {
    return { passed: true, output: await verify(workspace, phase) }
  } catch (failure) {
    const error = failure as { code?: unknown; stderr?: string; stdout?: string; message?: string }
    if (error.code !== 1) throw failure
    return { passed: false, output: cleanOutput(cleanDiagnostics([error.stderr, error.stdout, error.message].filter(Boolean).join('\n'))).slice(0, 8000) }
  }
}

// Laat waarschuwingen, pnpm-regels en node_modules-stacktraces weg en begin bij de eerste echte fout.
function cleanOutput(output: string) {
  const noise = [/^\s*WARN\b/, /^\s+at\s.*node_modules/, /^Command failed:/, /^\s*ELIFECYCLE\b/, /^>\s+(?:@\s+)?(?:build|test)\b/, /^>\s+(?:nuxt build|vitest run\b)/]
  const lines = output.split('\n').filter(line => !noise.some(pattern => pattern.test(line)))
  const first = lines.findIndex(line => /\bERROR\b|\bError\b|\bFAIL\b|✗|×/.test(line))
  return lines.slice(Math.max(first, 0)).join('\n').replace(/\n{3,}/g, '\n\n').trim()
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

type PlannedFile = { path: string; purpose: string; exports: string[] }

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
  options: Parameters<typeof ask>[3],
  report: (message: string) => void,
): Promise<PlannedFile[]> {
  let feedback = ''
  const schema = { type: 'object', required: ['files'], properties: { files: {
    type: 'array', minItems: 1, maxItems: 5, items: { type: 'object', required: ['path', 'purpose'], properties: {
      path: { type: 'string' }, purpose: { type: 'string' }, exports: { type: 'array', items: { type: 'string' } },
    } },
  } } }
  for (let attempt = 1; attempt <= 3; attempt++) {
    const answer = await ask(
      'Plan alleen implementatiebestanden voor dit ticket in afhankelijkheidsvolgorde. Gebruik paden zoals lib/task.ts, app/components/TaskList.vue of app/pages/index.vue. Elk scherm is een pagina in app/pages (Nuxt file-based routing); app/app.vue blijft <NuxtPage /> en krijgt nooit paginainhoud. Maak kleine bestanden met één verantwoordelijkheid: maximaal 150 regels per bestand en liefst 2 tot 4 bestanden per ticket. Splits grotere onderdelen in meerdere bestanden (lib/, app/composables/, app/components/). Hergebruik bestaande paden. Geef elk bestand een doel en, indien van toepassing, de namen van publieke exports. Geef geen code of testbestanden.',
      { ticket, paths, feedback }, schema, options,
    ) as { files?: Partial<PlannedFile>[] } | null
    const files = answer?.files
    if (!Array.isArray(files) || files.length < 1 || files.length > 5) {
      feedback = 'Geef een lijst met 1 tot 5 kleine implementatiebestanden. Is het ticket te groot, plan dan alleen het eerste samenhangende deel.'
    } else if (files.some(file => typeof file?.path !== 'string' || !allowed(file.path) || file.path.startsWith('tests/'))) {
      feedback = 'Gebruik alleen .ts-, .vue- of .css-paden in app/ of lib/, zonder ./ ervoor.'
    } else if (new Set(files.map(file => file.path)).size !== files.length) {
      feedback = 'Elk bestandspad mag maar één keer voorkomen.'
    } else if (files.some(file => typeof file.purpose !== 'string' || !file.purpose.trim()
      || (file.exports !== undefined && (!Array.isArray(file.exports) || file.exports.some(name => typeof name !== 'string'))))) {
      feedback = 'Geef voor elk bestand een doel en eventueel een lijst met exportnamen.'
    } else {
      return files.map(file => ({ path: file.path!, purpose: file.purpose!, exports: file.exports ?? [] }))
    }
    report('Bestandenplan afgekeurd · poging ' + attempt + '/3 · ' + feedback)
  }
  throw new Error('Ongeldig bestandenplan na drie pogingen. ' + feedback)
}

const locationPattern = /(?:^|[\s('"`])(?:file:\/\/)?(?:\/app\/)?((?:app|lib|tests)\/[\w./\[\]-]+\.(?:vue|ts|css))(?:\?[^\s\]]+?)?(?::\d+|\s*\(\d+[:,])/gm
const locatedPaths = (output: string) => Array.from(output.matchAll(locationPattern), match => match[1]!)

function repairFiles(files: PlannedFile[], output: string) {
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
  let text = response.trim().replace(/^```[^\n]*\n([\s\S]*?)\n```$/, '$1').trim()
  const header = /^(?:---\s*)?(?:(?:file|bestand)\s*:\s*)?(?:app|lib|tests)\/[\w./-]+\.(?:vue|ts|css)(?:\s*\([^)]*\))?\s*(?:\n|$)/i
  for (let step = 0; step < 2 && header.test(text); step++) text = text.replace(header, '').trimStart()
  return text
}

// Vertaal een import naar een pad in de repo. Pakketten en Nuxt-interne modules geven null.
function localTarget(from: string, specifier: string) {
  if (specifier.startsWith('./') || specifier.startsWith('../')) return posix.normalize(posix.join(posix.dirname(from), specifier))
  if (/^[~@]\//.test(specifier)) return 'app/' + specifier.slice(2)
  if (/^(?:~~|@@)\//.test(specifier)) return specifier.slice(3)
  return null
}

function packageAllowed(specifier: string) {
  // Nuxt-interne modules (#imports, #app) en Node-modules zijn altijd beschikbaar.
  if (specifier.startsWith('#') || specifier.startsWith('node:') || builtinModules.includes(specifier.split('/')[0]!)) return true
  const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]!
  return availablePackages.includes(name)
}

function importExists(known: Set<string>, target: string) {
  const extension = posix.extname(target)
  // Afbeeldingen en JSON worden hier niet gecontroleerd.
  if (extension && !['.ts', '.vue', '.css', '.js', '.mjs'].includes(extension)) return true
  const base = target.replace(/\.m?js$/, '')
  return [target, base + '.ts', base + '.vue', target + '.ts', target + '.vue', target + '/index.ts', target + '/index.vue']
    .some(candidate => known.has(candidate))
}

export async function precheck(workspace: string, written: PlannedFile[], planned: PlannedFile[]) {
  const known = new Set([...await sourcePaths(workspace), ...planned.map(file => file.path)])
  const problems: { path: string; message: string; size?: boolean }[] = []
  for (const { path } of written) {
    const destination = join(workspace, path)
    if (!existsSync(destination)) continue
    const source = await readFile(destination, 'utf8')
    const fail = (message: string, size = false) => {
      if (!problems.some(problem => problem.path === path && problem.message === path + ': ' + message)) problems.push({ path, message: path + ': ' + message, size })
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
    if (path === 'app/app.vue' && (source.length > 1500 || !/<(?:NuxtPage|RouterView)\b/.test(source))) {
      fail('moet een korte shell zijn met <NuxtPage />. Zet schermen en paginainhoud in app/pages/*.vue en componenten in app/components.')
      continue
    }
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"\n]+)\1/g)) {
      const specifier = match[2]!
      const target = localTarget(path, specifier)
      if (target === null && !packageAllowed(specifier)) {
        fail("import '" + specifier + "' is geen beschikbaar pakket. Gebruik alleen: " + availablePackages.join(', ') + '. Schrijf andere functionaliteit zelf.')
      }
      if (target !== null && !importExists(known, target)) {
        const options = [...known].filter(file => !file.startsWith('tests/') && file !== path).slice(0, 15).join(', ')
        fail("import '" + specifier + "' verwijst naar " + target + ', dat niet bestaat. Importeer alleen bestaande of geplande bestanden (' + (options || 'geen') + ') en definieer ontbrekende types in dit bestand. Gebruik een relatief pad vanaf dit bestand.')
      }
    }
    for (const missing of await missingNamedImports(workspace, path, source)) fail(missing)
  }
  return problems
}

// Controleert of benoemde imports uit lokale .ts-bestanden daar ook echt geëxporteerd worden.
async function missingNamedImports(workspace: string, path: string, source: string) {
  const messages: string[] = []
  for (const match of source.matchAll(/\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*(['"])([^'"\n]+)\2/g)) {
    const target = localTarget(path, match[3]!)
    if (target === null) continue
    const base = target.replace(/\.(?:m?js|ts)$/, '')
    const file = [base + '.ts', base + '/index.ts'].find(candidate => existsSync(join(workspace, candidate)))
    if (!file) continue
    const text = await readFile(join(workspace, file), 'utf8')
    if (/\bexport\s*\*\s*from\b/.test(text)) continue
    const exported = new Set<string>()
    for (const found of text.matchAll(/\bexport\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g)) exported.add(found[1]!)
    for (const found of text.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
      for (const part of found[1]!.split(',')) { const name = part.trim().split(/\s+as\s+/).pop()?.trim(); if (name) exported.add(name) }
    }
    const wanted = match[1]!.split(',').map(part => part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]!.trim()).filter(Boolean)
    const absent = wanted.filter(name => !exported.has(name))
    if (absent.length) {
      messages.push("'" + match[3] + "' exporteert " + absent.join(', ') + ' niet. Dit bestand exporteert: ' + ([...exported].join(', ') || 'niets') + '. Gebruik alleen die namen.')
    }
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

function cleanDiagnostics(output: string) {
  return output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
}

async function assertionSources(workspace: string, files: PlannedFile[], output: string) {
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

// Bestaande repo's kregen eerder npm-instructies. Werk die bij zodat de README bij de pakketmanager past.
async function migrateReadmeToPnpm(workspace: string) {
  const path = join(workspace, 'README.md')
  if (!existsSync(path)) return
  const source = await readFile(path, 'utf8')
  const migrated = source.replace('`npm install` gevolgd door `npm run dev`.\nTests draaien met `npm test`.\n', startInstructions)
  if (migrated !== source) await writeFile(path, migrated)
}
