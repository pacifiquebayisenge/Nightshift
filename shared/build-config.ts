import { createHash } from 'node:crypto'

// Vaste instellingen van de gegenereerde Nuxt-apps: pakketten, Vitest-config, bestandsregels en prompts.
export const pnpmVersion = '10.34.9'
export const packageJson = {
  private: true, type: 'module', packageManager: 'pnpm@' + pnpmVersion,
  scripts: { dev: 'nuxt dev', build: 'nuxt build', test: 'vitest run --config vitest.config.ts' },
  // De testpakketten laten Vue-componenten in Vitest draaien: @vitejs/plugin-vue leest .vue-bestanden en happy-dom levert de DOM.
  devDependencies: { vitest: '4.1.0', typescript: '5.9.3', '@vue/test-utils': '2.6.0', '@vitejs/plugin-vue': '6.0.11', 'happy-dom': '21.0.4', sass: '1.108.2', 'vue-tsc': '3.2.8' },
  dependencies: { nuxt: '4.7.0', vue: '3.5.46', 'vue-router': '4.6.4', zod: '4.6.7', pinia: '4.1.0', '@pinia/nuxt': '1.0.3' },
}
export const dependencies = JSON.stringify(packageJson, null, 2)
// De tag volgt de inhoud van package.json, zodat een gewijzigde pakketlijst vanzelf een nieuwe image bouwt.
export const image = 'nightshift-nuxt:' + createHash('sha256').update(dependencies).digest('hex').slice(0, 12)
// Onder pnpm kun je alleen directe dependencies importeren. Dit zijn de pakketten die het model mag gebruiken.
// sass (voor <style lang="scss">) en vue-tsc (nuxi typecheck) worden alleen door tooling gebruikt en nooit geïmporteerd.
export const availablePackages = [...Object.keys(packageJson.dependencies), ...Object.keys(packageJson.devDependencies)].filter(name => !['sass', 'vue-tsc'].includes(name))
export const vitestConfig = "import { defineConfig } from 'vitest/config'\nimport vue from '@vitejs/plugin-vue'\nexport default defineConfig({ plugins: [vue()], test: { environment: 'happy-dom', globals: true, include: ['tests/**/*.test.ts'] } })\n"
export const startInstructions = '`pnpm install` gevolgd door `pnpm dev`. De app draait op http://localhost:3000.\nTests draaien met `pnpm test`.\nInstalleer pnpm ' + pnpmVersion + ' met `corepack enable` of `npm install -g pnpm@' + pnpmVersion + '`.\n'
// Mappen waarin het model bestanden mag plannen. server/ is voor API-routes en public/ voor statische bestanden.
export const sourceDirectories = ['app', 'lib', 'tests', 'server', 'shared', 'public']
// Configuratiebestanden in de root die het model mag aanpassen. package.json, tsconfig.json en vitest.config.ts beheert Night Shift zelf.
export const rootFiles = ['nuxt.config.ts', 'app.config.ts']
export const segment = '\\[?[a-zA-Z0-9_-]+\\]?'
export const filePattern = new RegExp('^(?:' + sourceDirectories.join('|') + ')/(?:' + segment + '/)*' + segment + '(?:\\.[a-zA-Z0-9_-]+)+$')
export const allowed = (path: string) => rootFiles.includes(path) || filePattern.test(path) && (path.startsWith('tests/') ? path.endsWith('.test.ts')
  : path.startsWith('server/') || path.startsWith('shared/') ? /\.(ts|json)$/.test(path)
    : path.startsWith('public/') ? /\.(svg|json|txt|css)$/.test(path)
      : /\.(vue|ts|css|scss|json|svg)$/.test(path))
export const maxFileChars = 12000
export const implementationPrompt = 'Houd het bestand compact en onder ' + maxFileChars + ' tekens. Schrijf Nuxt 4-code in TypeScript. Schrijf elk .vue-bestand met de blokken in deze volgorde, en alleen de blokken die nodig zijn: eerst <template>, dan <script setup lang="ts">, dan <style scoped lang="scss">. <script> bevat altijd setup en <style> altijd scoped en lang="scss" (SCSS is beschikbaar, gebruik genest SCSS en geen losse CSS-bestanden). Schermen zijn pagina’s in app/pages (Nuxt file-based routing: app/pages/index.vue is /, app/pages/tasks/[id].vue is /tasks/:id). Houd pagina’s dun en zet de eigenlijke UI in componenten in app/components. app/app.vue bevat alleen <NuxtPage /> (en eventueel <NuxtLayout>) en nooit paginainhoud. Navigeer met <NuxtLink to="/pad"> of navigateTo. Eén bestand heeft één verantwoordelijkheid en blijft kort. Verplaats extra logica naar een eigen bestand in lib/ of app/composables/. Gebruik de Nuxt-mappen waar ze bij horen: app/layouts, app/middleware, app/plugins, app/stores, app/assets (SCSS), server/api voor API-routes (defineEventHandler) en shared/ voor types die app en server delen. Gedeelde state doe je met een Pinia-store in app/stores (importeer defineStore uit “pinia”, schrijf de store in setup-stijl met ref en computed en exporteer hem met export const useXStore = defineStore(…). Het store-bestand importeert zichzelf nooit; alleen pagina’s en componenten importeren de store met een relatief pad). Pinia is al geïnstalleerd en actief via @pinia/nuxt. Gebruik een store als object: const store = useTasksStore(), en haal state met storeToRefs (import uit “pinia”) in een component, zoals const { tasks } = storeToRefs(store). Behandel de store zelf nooit als lijst of array. nuxt.config.ts houdt altijd devServer op localhost:3000 en behoudt de module @pinia/nuxt in modules. In Nuxt 4 wijst ~ naar de map app/, niet naar de reporoot. Importeer bestanden uit lib/ daarom met een relatief pad zoals ../lib/task en nooit met ~/lib. Importeer ref, computed en andere Vue-functies expliciet uit "vue". Importeer alleen bestanden die bestaan of in de geplande paden staan en verzin geen modules zoals ~/types. Gebruik alleen deze pakketten: ' + availablePackages.join(', ') + '. TypeScript staat strikt (noUncheckedIndexedAccess): een array-element kan undefined zijn, controleer dat vóór gebruik. Geef geen Partial terug waar een volledig type wordt verwacht. Schrijf alleen de inhoud van het bestand dat je nu schrijft en kopieer nooit de inhoud van een ander bestand. Begin direct met de code en herhaal het bestandspad niet.'
export const testPrompt = 'Houd het bestand compact en onder ' + maxFileChars + ' tekens. Schrijf Vitest-tests voor de bestaande implementatie. De omgeving is happy-dom. describe, it, expect, vi en beforeEach zijn globaal beschikbaar. Test een Vue-component met mount uit @vue/test-utils en zet global: { stubs: { NuxtLink: true } } bij componenten die NuxtLink gebruiken. Test pagina’s niet zelf, maar de componenten en lib-functies erachter. Test een Pinia-store door in beforeEach setActivePinia(createPinia()) aan te roepen (import uit “pinia”). Zet vi.mock bovenaan het bestand. Importeer code met een relatief pad zoals ../lib/task. Gebruik geen ~ of @ in imports. Gebruik alleen deze pakketten: ' + availablePackages.join(', ') + '. Begin direct met de code en herhaal het bestandspad niet.'
export type PlannedFile = { path: string; purpose: string; exports: string[] }

// Nuxt 4 verwacht een tsconfig.json in de root die naar de gegenereerde configs verwijst. nuxi typecheck gebruikt die.
export const tsconfigJson = JSON.stringify({ files: [], references: ['app', 'server', 'shared', 'node'].map(name => ({ path: './.nuxt/tsconfig.' + name + '.json' })) }, null, 2) + '\n'
