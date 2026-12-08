// A film on another origin (review 6, B1): every read must be a simple CORS request (only a Range header), so a server
// that answers ranges with Access-Control-Allow-Origin, and nothing more, is enough. If-Range is not a safelisted
// request header: sent cross-origin it would make every read wait for a preflight.
import { expect, test } from '@playwright/test'

test('a film on another origin plays without any CORS preflight', async ({ page }) => {
  await page.goto('/player.html')
  await page.waitForSelector('body[data-ready="1"]')
  // the page is on 127.0.0.1; the same server under the name localhost is another origin
  const other = page.url().replace('127.0.0.1', 'localhost').replace(/\/player\.html.*$/, '')
  const seen: Array<{ method: string; ifRange: string | null }> = []
  page.on('request', (r) => {
    if (r.url().includes('/h264-eac3-51.mkv')) seen.push({ method: r.method(), ifRange: r.headers()['if-range'] ?? null })
  })
  await page.evaluate(async (url) => {
    const w = window as unknown as { ewp: { open: (u: string) => Promise<unknown> } }
    await w.ewp.open(url)
    await (document.getElementById('v') as HTMLVideoElement).play()
  }, `${other}/h264-eac3-51.mkv`)
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).currentTime > 3, null, { timeout: 30_000 })
  // a seek far ahead makes more reads after the first ones
  await page.evaluate(() => {
    ;(document.getElementById('v') as HTMLVideoElement).currentTime = 20
  })
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).currentTime > 21, null, { timeout: 30_000 })
  expect(await page.evaluate(() => (window as unknown as { ewp: { errors: string[] } }).ewp.errors)).toEqual([])
  expect(seen.length).toBeGreaterThan(2)
  expect(seen.filter((r) => r.method === 'OPTIONS')).toEqual([])
  expect(seen.filter((r) => r.ifRange !== null)).toEqual([])
})
