import tailwindcss from '@tailwindcss/vite'

export default defineNuxtConfig({
  css: ['~/assets/night-shift.css'],
  devtools: { enabled: false },
  // Night Shift zelf draait op 1997 zodat gegenereerde apps poort 3000 vrij hebben.
  devServer: { host: '127.0.0.1', port: 1997 },
  app: { head: { title: 'Night Shift', htmlAttrs: { lang: 'nl' } } },
  vite: { plugins: [tailwindcss()], ssr: { external: ['node:sqlite'] } },
  nitro: { rollupConfig: { external: ['node:sqlite'] } },
})
