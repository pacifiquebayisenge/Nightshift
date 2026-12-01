import { defineConfig } from 'vitest/config'

// Alleen de eigen tests. De werkmappen van gegenereerde apps in .night-shift hebben hun eigen tests.
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], exclude: ['.night-shift/**', 'node_modules/**'] } })
