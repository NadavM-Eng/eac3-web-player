// Browser tests and spikes. Every launch is headless and muted (also enforced by tools/quiet-browsers.mjs). At most
// two workers by default, so the tests leave room on a machine that is in use; raise it with --workers.
import { defineConfig } from '@playwright/test'
// puts the guard in place before any browser starts (it survives a reinstall of Playwright this way)
import './tools/quiet-browsers.mjs'

const quiet = { headless: true, launchOptions: { args: ['--mute-audio'] } }
// the tests' own dev server, so a demo running on 5711 can stay open
const PORT = Number(process.env.EWP_TEST_PORT ?? 5712)

export default defineConfig({
  testDir: 'test/browser',
  outputDir: '.output/test-results',
  reporter: [['line']],
  workers: 2,
  fullyParallel: false,
  timeout: 120_000,
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: 'off' },
  webServer: { command: 'npx vite', env: { EWP_PORT: String(PORT), EWP_NO_WATCH: process.env.EWP_NO_WATCH ?? '' }, url: `http://127.0.0.1:${PORT}/index.html`, reuseExistingServer: false, timeout: 60_000 },
  projects: [
    // Edge has the proprietary codecs (H.264, AAC); Playwright's own Chromium does not
    { name: 'edge', use: { ...quiet, browserName: 'chromium', channel: 'msedge' } },
    { name: 'chrome', use: { ...quiet, browserName: 'chromium', channel: 'chrome' } },
    { name: 'firefox', use: { browserName: 'firefox', headless: true, launchOptions: { firefoxUserPrefs: { 'media.volume_scale': '0.0' } } } },
    { name: 'webkit', use: { browserName: 'webkit', headless: true } },
  ],
})
