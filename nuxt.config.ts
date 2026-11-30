import tailwindcss from '@tailwindcss/vite'

export default defineNuxtConfig({
  css: ['~/assets/night-shift.css'],
  devtools: { enabled: false },
  app: { head: { title: 'Night Shift', htmlAttrs: { lang: 'nl' } } },
  vite: { plugins: [tailwindcss()], ssr: { external: ['node:sqlite'] } },
  nitro: { rollupConfig: { external: ['node:sqlite'] } },
})
