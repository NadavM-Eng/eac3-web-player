// Library build: the public entry and the light support check as ES modules in dist/. Mediabunny and its codec
// packages stay external (they are dependencies), so the codecs are still loaded only when a film needs them.
import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    minify: false,
    sourcemap: true,
    lib: { entry: { index: 'src/index.ts', support: 'src/support.ts' }, formats: ['es'] },
    rollupOptions: { external: [/^mediabunny(\/|$)/, /^@mediabunny\//] },
  },
})
