import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

const alias = { '@shared': resolve(import.meta.dirname, 'src/shared') }

export default defineConfig({
  main: {
    resolve: { alias },
    // `mcp` is a program of its own: agents run it with our exe as plain Node.
    build: { rollupOptions: { input: { index: 'src/main/shell/index.ts', mcp: 'src/mcp/index.ts' }, output: { entryFileNames: '[name].js' } } }
  },
  preload: {
    resolve: { alias },
    // Sandboxed preloads must be CommonJS.
    build: { rollupOptions: { input: 'src/preload/index.ts', output: { format: 'cjs', entryFileNames: 'index.cjs' } } }
  },
  renderer: { root: 'src/renderer', resolve: { alias }, plugins: [react()], build: { rollupOptions: { input: 'src/renderer/index.html' } } }
})
