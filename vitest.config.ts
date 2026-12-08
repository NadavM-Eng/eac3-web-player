// Unit tests: pure logic under src/, run in Node (browser behaviour is tested by Playwright in test/browser).
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['test/unit/**/*.test.ts'], environment: 'node' },
})
