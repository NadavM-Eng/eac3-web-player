// Long run (plan Part D): two hours of playback at normal speed. Sound and picture must not drift apart and memory
// must not grow (JS heap growth under 50 MB). Only with EWP_LONG=1: it holds a browser for two hours.
//
// Drift is measured exactly: the FLAC the player produced is decoded back, and every beep (one each whole second of
// the film) must land on its second within one Matroska timestamp tick, in the first seconds and in the last minute
// of the same uninterrupted run. The rendered flash-to-beep offset is recorded too, as information only: in headless
// Chromium it moves by about 30 ms after a start, for plain native playback as well (player.spec.ts).
// The test page keeps only the first 30 s and the last 2 min of produced sound, so the heap measures the player.
import { expect, test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'

const FILM = 7200
const TICK = 48 // samples at 48 kHz in one millisecond, Matroska's timestamp step
type Beeps = { error?: string; offsetsSamples: number[]; beepsAt: number[] }
type Ewp = {
  open(u: string): Promise<unknown>
  keepAudio(w: Array<[number, number]> | null): void
  beepOffsets(n: number, max: number, from: number): Promise<Beeps>
  runs(): number
  segLog: string[]
  errors: string[]
  measureSync(v: HTMLVideoElement, s: number): Promise<{ offsetsMs: number[] }>
}

test('two hours at normal speed: no drift, no memory growth', async ({ page }, info) => {
  test.skip(!process.env.EWP_LONG, 'set EWP_LONG=1 to run the two-hour test')
  test.setTimeout(150 * 60_000)
  await page.goto('/player.html')
  await page.waitForSelector('body[data-ready="1"]')
  const rendered = () =>
    page.evaluate(async () => {
      const w = window as unknown as { ewp: Ewp }
      const s = await w.ewp.measureSync(document.getElementById('v') as HTMLVideoElement, 15)
      const tail = s.offsetsMs.slice(-5).sort((a, b) => a - b)
      return { median: tail[2] ?? Number.NaN, spread: (tail[4] ?? 0) - (tail[0] ?? 0) }
    })
  const heap = () => page.evaluate(() => (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0)
  await page.evaluate(async (film) => {
    const w = window as unknown as { ewp: Ewp }
    // the first fragment starts a few milliseconds before zero (decoder start-up)
    w.ewp.keepAudio([[-1, 30], [film - 120, film + 1]])
    await w.ewp.open('/2h-tiny-h264-eac3-stereo.mkv')
  }, FILM)
  const renderedStart = await rendered()
  // the measurement pauses the film when it is done
  await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).play())
  const heap0 = await heap()
  const samples: Array<{ t: number; heapMB: number; ahead: number }> = []
  // play on to the last minutes, sampling the heap every 10 minutes
  for (;;) {
    await page.waitForTimeout(10 * 60_000)
    const s = await page.evaluate(() => {
      const v = document.getElementById('v') as HTMLVideoElement
      const p = (window as unknown as { player: { stats(): { videoAhead: number } } }).player
      return { t: v.currentTime, paused: v.paused, ahead: p.stats().videoAhead }
    })
    samples.push({ t: Math.round(s.t), heapMB: Math.round((await heap()) / 1e5) / 10, ahead: Math.round(s.ahead) })
    if (s.paused || s.t > FILM - 12 * 60) break
  }
  const heap1 = await heap()
  // the sound is produced about a minute ahead of the playhead; wait until the end of the film has been
  await page.waitForFunction(
    (film) => {
      const log = (window as unknown as { ewp: Ewp }).ewp.segLog
      for (let i = log.length - 1; i >= 0; i--) {
        const [track, start] = log[i]!.split(' ')
        if (track === 'audio' && start !== 'init') return Number(start) > film - 10
      }
      return false
    },
    FILM,
    { timeout: 15 * 60_000 },
  )
  const runs = await page.evaluate(() => (window as unknown as { ewp: Ewp }).ewp.runs())
  const first = await page.evaluate(() => (window as unknown as { ewp: Ewp }).ewp.beepOffsets(0, 10, 0))
  const last = await page.evaluate((from) => (window as unknown as { ewp: Ewp }).ewp.beepOffsets(0, 10, from), FILM - 90.5)
  const renderedEnd = await rendered()
  const result = {
    runs,
    exact: { first, last },
    rendered: { start: renderedStart, end: renderedEnd },
    heapGrowthMB: Math.round((heap1 - heap0) / 1e5) / 10,
    samples,
    errors: await page.evaluate(() => (window as unknown as { ewp: Ewp }).ewp.errors),
  }
  mkdirSync('.output', { recursive: true })
  writeFileSync(`.output/long-${info.project.name}.json`, JSON.stringify(result, null, 1))
  expect(result.errors).toEqual([])
  expect(samples.at(-1)!.t).toBeGreaterThan(FILM - 13 * 60)
  expect(runs, 'one feeder run for the whole film: no restart while playing').toBe(1)
  for (const r of [first, last]) {
    expect(r.error).toBeUndefined()
    expect(r.offsetsSamples.length).toBeGreaterThanOrEqual(5)
    for (const o of r.offsetsSamples) expect(Math.abs(o)).toBeLessThanOrEqual(TICK)
  }
  expect(last.beepsAt[0]!).toBeGreaterThan(FILM - 91)
  // no drift: the last minute's beeps sit where the first seconds' do
  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length
  expect(Math.abs(mean(last.offsetsSamples) - mean(first.offsetsSamples))).toBeLessThanOrEqual(TICK)
  expect(result.heapGrowthMB).toBeLessThan(50)
})
