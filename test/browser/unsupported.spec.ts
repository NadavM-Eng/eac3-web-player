// A browser without Media Source Extensions (Playwright's WebKit on Windows) must get a clean, typed 'unsupported'
// error at once, so the host app can fall back (for example to server conversion), never a hang.
import { expect, test } from '@playwright/test'

test('without MSE: ready rejects with kind "unsupported" and one error event', async ({ page, browserName }) => {
  test.skip(browserName !== 'webkit', 'only WebKit here lacks Media Source Extensions')
  await page.goto('/player.html')
  await page.waitForSelector('body[data-ready="1"]', { state: 'attached' })
  const r = await page.evaluate(async () => {
    const w = window as unknown as { ewp: { open(u: string): Promise<unknown>; errors: string[] }; player: { state: string } }
    const t0 = performance.now()
    const outcome = await w.ewp.open('/h264-eac3-51.mkv').then(() => 'resolved', (e: { kind?: string }) => `rejected:${e?.kind}`)
    return { outcome, ms: Math.round(performance.now() - t0), errors: w.ewp.errors, state: w.player.state }
  })
  expect(r.outcome).toBe('rejected:unsupported')
  expect(r.errors).toEqual([expect.stringMatching(/^unsupported/)])
  expect(r.state).toBe('error')
  expect(r.ms).toBeLessThan(5000)
})
