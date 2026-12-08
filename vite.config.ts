// Dev server for the test and spike pages (test/pages) with the generated media served beside them; sirv, which
// Vite uses for these files, answers HTTP range requests, as a media server would. Port 5711 for the demo; the browser tests start their own on EWP_PORT (5712).
// EWP_NO_WATCH=1 turns off file watching and hot reload, so editing the code cannot reload a page in a long test run.
import { defineConfig } from 'vite'

const noWatch = !!process.env.EWP_NO_WATCH

export default defineConfig({
  root: 'test/pages',
  publicDir: '../../media',
  server: { port: Number(process.env.EWP_PORT ?? 5711), strictPort: true, host: '127.0.0.1', ...(noWatch ? { watch: null, hmr: false } : {}) },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@mediabunny/ac3', '@mediabunny/flac-encoder'] },
})
