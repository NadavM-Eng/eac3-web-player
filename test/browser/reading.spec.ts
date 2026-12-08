// Reading a film at a real bitrate (about 6 Mbps, 5.1 sound decoded to FLAC): every byte is fetched once, and on a
// link not much faster than the film the feeders never restart. The other test films are 0.1-0.4 Mbps, small enough
// for the read cache to hide both faults this guards against: a picture window longer than the sound's put the two
// readers 20 s apart in the file (1.9x the bytes read), and the stall rule restarted a reader that was in the middle of
// a group of pictures (three restarts in the first two seconds on a 10 Mbps link). Those restarts depend on timing
// and did not show in every run before the fix; the stall rule itself is covered exactly by the unit tests
// (test/unit/pure.test.ts), and the second test here checks the whole path on the slow link.
import { expect, test, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'

const FILM = '6min-720p-6mbps-eac3-51-noise.mkv'
test.describe.configure({ mode: 'serial' })

type Stats = { restarts: number; bytesRead: number | null; videoAhead: number; audioAhead: number | null }
type W = { ewp: { open: (u: string) => Promise<unknown>; errors: string[] }; player: { stats(): Stats }; ranges: Array<[number, number]> }

/** Records every range the player asks for (bytes=a-b). */
const recordRanges = (page: Page) =>
  page.addInitScript(() => {
    const w = window as unknown as W
    const orig = window.fetch
    w.ranges = []
    window.fetch = (input, init) => {
      const m = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('Range') ?? '')
      if (m) w.ranges.push([Number(m[1]), Number(m[2]) + 1])
      return orig(input, init)
    }
  })

/** Plays `seconds` of the film from the start and returns the player's stats and the ranges asked for. */
async function play(page: Page, seconds: number) {
  await page.goto('/player.html')
  await page.waitForSelector('body[data-ready="1"]')
  await page.evaluate(async (film) => {
    const w = window as unknown as W
    await w.ewp.open(`/${film}`)
    await (document.getElementById('v') as HTMLVideoElement).play()
  }, FILM)
  await page.waitForFunction((s) => (document.getElementById('v') as HTMLVideoElement).currentTime >= s, seconds, { timeout: (seconds + 60) * 1000 })
  return page.evaluate(() => {
    const w = window as unknown as W
    return { stats: w.player.stats(), ranges: w.ranges, errors: w.ewp.errors }
  })
}

/** Bytes asked for in all, and bytes asked for more than once. */
function overlap(ranges: Array<[number, number]>) {
  let total = 0
  let repeated = 0
  const seen: Array<[number, number]> = []
  for (const [a, b] of ranges) {
    total += b - a
    for (const [c, d] of seen) repeated += Math.max(0, Math.min(b, d) - Math.max(a, c))
    seen.push([a, b])
  }
  return { total, repeated }
}

test('a 6 Mbps film is read once, with the picture kept no further ahead than the sound', async ({ page }) => {
  test.skip(!existsSync(`media/${FILM}`), 'needs the 6 Mbps test film (node tools/make-media.mjs --long)')
  test.setTimeout(120_000)
  await recordRanges(page)
  const r = await play(page, 25)
  const { total, repeated } = overlap(r.ranges)
  expect(r.errors).toEqual([])
  expect(r.stats.restarts).toBe(0)
  // a few bytes overlap at opening (the size probe, then the header): 1 MiB of slack
  expect(repeated, `${(repeated / 2 ** 20).toFixed(1)} MiB of ${(total / 2 ** 20).toFixed(1)} MiB asked for twice`).toBeLessThan(2 ** 20)
  // the picture's window follows the sound's (a group of pictures of slack)
  expect(r.stats.videoAhead).toBeLessThan((r.stats.audioAhead ?? 0) + 5)
})

test('on a link not much faster than the film (10 Mbps), the feeders never restart', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'network throttling through the Chrome DevTools Protocol')
  test.skip(!existsSync(`media/${FILM}`), 'needs the 6 Mbps test film (node tools/make-media.mjs --long)')
  test.setTimeout(150_000)
  await recordRanges(page)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const bps = 10e6 / 8
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 30, downloadThroughput: bps, uploadThroughput: bps })
  const r = await play(page, 20)
  const { repeated } = overlap(r.ranges)
  expect(r.errors).toEqual([])
  expect(r.stats.restarts).toBe(0)
  expect(repeated).toBeLessThan(2 ** 20)
})
