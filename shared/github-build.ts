import { stripTypeScriptTypes } from 'node:module'
import { existsSync } from "node:fs"
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ask, developerModel } from './model.ts'
import { activity } from './activity.ts'
import { db } from './db.ts'

const exec = promisify(execFile)
const image = 'nightshift-nuxt:4.7.0'
const dependencies = JSON.stringify({
  private: true, type: 'module',
  scripts: { dev: 'nuxt dev', build: 'nuxt build', test: 'node --test' },
  dependencies: { nuxt: '4.7.0', vue: '3.5.46', 'vue-router': '4.6.4' },
}, null, 2)
const filePattern = /^(?:app|tests|lib)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/
const allowed = (path: string) => filePattern.test(path) && /\.(vue|[cm]?js|ts|css)$/.test(path)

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
    await writeFile(join(workspace, 'nuxt.config.ts'), 'export default defineNuxtConfig({})\n')
    await writeFile(join(workspace, '.gitignore'), 'node_modules/\n.nuxt/\n.output/\n')
    await writeFile(join(workspace, 'README.md'), '# ' + target.name + '\n\n' + brief + '\n\n## Lokaal starten\n\n`npm install` gevolgd door `npm run dev`.\nTests draaien met `npm test`.\n')
    await mkdir(join(workspace, 'app'), { recursive: true })
    await writeFile(join(workspace, 'app/app.vue'), '<template><main>Project in opbouw</main></template>\n')
    await git('add', '--', 'package.json', 'nuxt.config.ts', '.gitignore', 'README.md', 'app/app.vue')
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
  const context = await sourceContext(workspace)
  const priorFailure = db.prepare('SELECT result FROM ticket_runs WHERE build_id = ? AND ticket_index = ?').get(buildId, ticketIndex)?.result
  let feedback = typeof priorFailure === 'string' ? priorFailure : ''
  let repairing = /TAP version |SyntaxError:|ERR_MODULE_NOT_FOUND/.test(feedback)
  let verified = false
  if (feedback.includes('SyntaxError: Unexpected identifier')) {
    let repaired = false
    for (const path of Object.keys(context)) {
      if (!path.startsWith('tests/') || !path.endsWith('.mjs')) continue
      const source = await readFile(join(workspace, path), 'utf8')
      const fixed = normalizeTest(source)
      if (fixed === source) continue
      await writeFile(join(workspace, path), fixed)
      repaired = true
    }
    if (repaired) {
      activity(trace.agent, projectId, 'TypeScript-syntax uit .mjs-tests gehaald. Hertest zonder Ollama.')
      const check = await verifyAttempt(workspace)
      verified = check.passed
      feedback = check.output
      repairing = !check.passed
    }
  }
  for (let attempt = 1; !verified && attempt <= 3; attempt++) {
    const result = await ask(
      'Bouw dit ticket in de gedeelde Nuxt 4-app. Gebruik de bestaande code en behoud eerder gedrag. Geef alleen gewijzigde volledige bestanden als {files:[{path,content}]}. Gebruik app/ voor Nuxt, lib/ voor gedeelde logica en tests/ voor Node-tests met node:test en bestandsnamen eindigend op .test.mjs. Schrijf .mjs-tests in JavaScript en gebruik alleen imports van waarden. Voeg minstens één echte test toe of pas een bestaande toetsbare test aan. Gebruik geen nieuwe dependencies. Herstel de fout uit feedback indien aanwezig.',
      { brief, ticket, tickets, files: await sourceContext(workspace), feedback },
      { type: 'object', required: ['files'], properties: { files: {
        type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', required: ['path', 'content'], properties: {
          path: { type: 'string' }, content: { type: 'string' },
        } },
      } } }, { trace, think: false, model: developerModel(repairing), keepAlive: 0 },
    ) as { files?: { path: string; content: string }[] }
    const files = result?.files
    if (!Array.isArray(files) || !files.length || files.length > 12 || !files.every(file =>
      typeof file?.path === 'string' && allowed(file.path) && typeof file.content === 'string' && file.content.length <= 50_000)) {
      repairing = true
      feedback = 'Gebruik volledige bestanden met een geldig relatief pad in app/, lib/ of tests/.'
      continue
    }
    for (const file of files) {
      const destination = join(workspace, file.path)
      await mkdir(resolve(destination, '..'), { recursive: true })
      await writeFile(destination, file.path.startsWith('tests/') && file.path.endsWith('.mjs') ? normalizeTest(file.content) : file.content)
    }
    activity(trace.agent, projectId, 'Nuxt-build en projecttests draaien in Docker.')
    const check = await verifyAttempt(workspace)
    verified = check.passed
    feedback = check.output
    repairing = !check.passed
  }
  if (!verified) throw new Error(feedback || 'Geen geslaagde verificatie.')
  await git('add', '--', 'app', ...['lib', 'tests'].filter(dir => existsSync(join(workspace, dir))))
  const changed = (await git('diff', '--cached', '--name-only')).stdout.trim()
  if (!changed) throw new Error('Dit ticket leverde geen codewijziging op.')
  await git('-c', 'user.name=Night Shift', '-c', 'user.email=nightshift@users.noreply.github.com', 'commit', '-m', 'Ticket ' + (ticketIndex + 1) + ': ' + ticket.title)
  await push(branch)
  await git('checkout', integration)
  await git('merge', '--ff-only', branch)
  await push(integration)
  const completed = Number(db.prepare("SELECT count(*) AS total FROM ticket_runs WHERE build_id = ? AND status IN ('review', 'done')").get(buildId)?.total)
  if (completed + 1 === tickets.length) {
    const old = await gh('pr', 'list', '--repo', repo, '--head', integration, '--base', 'master', '--json', 'url', '--jq', '.[0].url // empty')
    const pr = old.stdout.trim() || (await gh('pr', 'create', '--repo', repo, '--head', integration, '--base', 'master',
      '--draft', '--title', 'Night Shift: eerste werkende versie', '--body', 'Tickets zijn geïntegreerd. Bekijk de README om de Nuxt-app lokaal te starten en te testen.')).stdout.trim()
    db.prepare('UPDATE github_builds SET pr = ? WHERE build_id = ?').run(pr, buildId)
    feedback += '\nDraft PR: ' + pr
  }
  return { workspace, result: feedback.slice(-8000) + '\nBranch: ' + url + '/tree/' + branch }
}

async function sourceContext(workspace: string) {
  const directories = ['app', 'lib', 'tests'].filter(dir => existsSync(join(workspace, dir)))
  const paths = (await Promise.all(directories.map(async dir =>
    (await readdir(join(workspace, dir), { recursive: true, withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(workspace.length + 1)),
  ))).flat().filter(allowed).sort()
  const files: Record<string, string> = {}
  let remaining = 36_000
  for (const path of paths) {
    if (remaining <= 0) break
    const content = (await readFile(join(workspace, path), 'utf8')).slice(0, remaining)
    files[path] = content
    remaining -= content.length
  }
  return files
}

async function verify(workspace: string) {
  const available = await exec('docker', ['image', 'inspect', image], { timeout: 15_000 }).then(() => true, () => false)
  if (!available) {
    // Install only our fixed scaffold dependencies. Generated files are mounted later.
    const dockerfile = 'FROM node:24-alpine\nWORKDIR /app\nRUN echo ' + "'" + dependencies.replace(/\n/g, '') + "'" + ' > package.json && npm install --no-audit --no-fund\n'
    const directory = resolve('.night-shift', 'docker-nuxt')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'Dockerfile'), dockerfile)
    await exec('docker', ['build', '-t', image, directory], { timeout: 600_000, maxBuffer: 512_000 })
  }
  const { stdout } = await exec('docker', [
    'run', '--rm', '--network', 'none', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--pids-limit', '128', '--memory', '1536m', '--cpus', '2',
    '--mount', 'type=bind,src=' + workspace + ',dst=/source,readonly', image,
    'sh', '-ec', 'cp -r /source/app /app; for dir in lib tests; do if [ -d /source/$dir ]; then cp -r /source/$dir /app; fi; done; cp /source/nuxt.config.ts /app; node --test --test-reporter=tap "tests/**/*.test.mjs" > /tmp/tests.tap || { cat /tmp/tests.tap; exit 1; }; cat /tmp/tests.tap; grep -Eq "^# pass [1-9][0-9]*$" /tmp/tests.tap; npm run build',
  ], { timeout: 180_000, maxBuffer: 256_000 })
  return stdout
}

function normalizeTest(source: string) {
  if (!/\bimport\s+type\b|\bimport\s*\{[^}]*\btype\s+[\w$]+/.test(source)) return source
  try {
    return stripTypeScriptTypes(source)
  } catch {
    // Let the test runner report syntax that cannot be stripped.
    return source
  }
}

async function verifyAttempt(workspace: string) {
  try {
    return { passed: true, output: await verify(workspace) }
  } catch (failure) {
    const error = failure as { code?: unknown; stderr?: string; stdout?: string; message?: string }
    if (error.code !== 1) throw failure
    return { passed: false, output: [error.stderr, error.stdout, error.message].filter(Boolean).join('\n').slice(-8000) }
  }
}
