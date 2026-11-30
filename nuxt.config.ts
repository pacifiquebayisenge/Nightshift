export default defineNuxtConfig({
  devtools: { enabled: false },
  app: { head: { title: 'Night Shift', htmlAttrs: { lang: 'nl' } } },
  vite: { ssr: { external: ['node:sqlite'] } },
  nitro: { rollupConfig: { external: ['node:sqlite'] } },
})
