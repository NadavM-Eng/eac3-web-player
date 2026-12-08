// The library end to end in the browser (Gate G2 in Chromium): every test film plays, sound and picture stay in sync
// at the start and after a seek, copied audio no longer drifts, a track switch keeps the picture, the worst-case 5.1
// stream fits the audio buffer, destroy() leaves the element empty. Results in .output/player-<project>.json.
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

type Manifest = Record<string, { file: string; streams: Array<{ type: string; codec: string }> }>
const manifest = JSON.parse(readFileSync('media/manifest.json', 'utf8')) as Manifest
const results: Record<string, unknown> = {}
test.describe.configure({ mode: 'serial' })

type Sync = { medianMs: number; minMs: number; maxMs: number; offsetsMs: number[]; flashes: number; beeps: number }
type Offsets = { offsetsSamples: number[]; beepsAt: number[]; rate: number; error?: string }
type Ewp = {
  beepOffsets: (run: number, max?: number) => Promise<Offsets>
  runs: () => number
  open: (url: string, o?: object) => Promise<{ tracks: Array<{ path: string; codec: string; outputChannels: number }> }>
  measureSync: (v: HTMLVideoElement, s: number) => Promise<Sync>
  errors: string[]
}

async function page0(page: Page) {
  await page.goto('/player.html')
  await page.waitForSelector('body[data-ready="1"]')
}
const open = (page: Page, url: string, o: object = {}) => page.evaluate(([u, opts]) => (window as unknown as { ewp: Ewp }).ewp.open(u as string, opts as object), [url, o] as const)
const errors = (page: Page) => page.evaluate(() => (window as unknown as { ewp: Ewp }).ewp.errors)
const sync = (page: Page, s: number) => page.evaluate((secs) => (window as unknown as { ewp: Ewp }).ewp.measureSync(document.getElementById('v') as HTMLVideoElement, secs), s)
const video = <T>(page: Page, fn: (v: HTMLVideoElement) => T | Promise<T>) => page.evaluate(fn as (v: HTMLVideoElement) => T, undefined as never)

/**
 * The last five offsets, sorted. Rendered timing in headless Chromium drifts for about six beeps after a start or a
 * seek, for plain native playback as much as for this player (measured: 30 ms falling to -10 ms), then holds.
 */
const settled = (s: { offsetsMs: number[] }) => s.offsetsMs.slice(-5).sort((a, b) => a - b)

/** Native playback offset of this measurement (the reference the FLAC path is compared with), measured once. */
let nativeMs = Number.NaN
let nativeSeekMs = Number.NaN

test('reference: the measurement offset with plain native playback', async ({ page }) => {
  await page0(page)
  const ref = await page.evaluate(async () => {
    const v = document.getElementById('v') as HTMLVideoElement
    const ewp = (window as unknown as { ewp: Ewp }).ewp
    v.src = '/h264-aac-plus-eac3.mkv'
    await new Promise((r) => v.addEventListener('canplay', r, { once: true }))
    const start = (await ewp.measureSync(v, 12)) as Sync
    v.currentTime = 15.4
    await new Promise((r) => v.addEventListener('seeked', r, { once: true }))
    const afterSeek = (await ewp.measureSync(v, 12)) as Sync
    return { start, afterSeek }
  })
  const settledMedian = (s: Sync) => {
    const v = settled(s)
    return v[Math.floor(v.length / 2)] ?? Number.NaN
  }
  nativeMs = settledMedian(ref.start)
  nativeSeekMs = settledMedian(ref.afterSeek)
  results.nativeReference = { startMs: nativeMs, afterSeekMs: nativeSeekMs, start: ref.start.offsetsMs, afterSeek: ref.afterSeek.offsetsMs }
  expect(Number.isFinite(nativeMs)).toBe(true)
})

for (const [name, m] of Object.entries(manifest).filter(([n]) => !n.startsWith('10min') && !n.startsWith('2h'))) {
  test(`plays ${name}`, async ({ page }) => {
    await page0(page)
    const info = await open(page, '/' + m.file.replace(/^media\//, ''))
    const supported = await video(page, () => true)
    expect(supported).toBe(true)
    const r = await page.evaluate(async () => {
      const v = document.getElementById('v') as HTMLVideoElement
      await v.play()
      await new Promise((r) => setTimeout(r, 3000))
      return { t: v.currentTime, err: v.error?.message ?? null, audioBytes: (v as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount ?? null }
    })
    results[`play ${name}`] = { tracks: info.tracks, ...r, errors: await errors(page) }
    expect(await errors(page)).toEqual([])
    expect(r.err).toBeNull()
    expect(r.t).toBeGreaterThan(2)
    if (info.tracks.length) expect(r.audioBytes ?? 1).toBeGreaterThan(0)
  })
}

test('sync at the start and after a seek, 10 min E-AC-3 5.1 (FLAC path)', async ({ page }) => {
  await page0(page)
  await open(page, '/10min-h264-eac3-51.mkv')
  const start = await sync(page, 12)
  await page.evaluate(async () => {
    const v = document.getElementById('v') as HTMLVideoElement
    v.currentTime = 300.4
    await new Promise((r) => v.addEventListener('seeked', r, { once: true }))
  })
  const t0 = Date.now()
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).readyState >= 3, null, { timeout: 15_000 })
  const seekReadyMs = Date.now() - t0
  const afterSeek = await sync(page, 12)
  results.syncFlac = { start, afterSeek, seekReadyMs, nativeMs, nativeSeekMs }
  expect(await errors(page)).toEqual([])
  // rendered timing, compared once settled: a cross-check only (the exact check is the next test)
  for (const [s, ref] of [[start, nativeMs], [afterSeek, nativeSeekMs]] as const) {
    const tail = settled(s)
    expect(tail.length).toBe(5)
    expect(Math.abs(tail[2]! - ref)).toBeLessThanOrEqual(20)
    expect(tail[4]! - tail[0]!).toBeLessThanOrEqual(10)
  }
})

for (const [label, file, tick] of [
  ['MKV (1 ms timestamps)', '/10min-h264-eac3-51.mkv', 48],
  ['MP4', '/10min-mp4-h264-eac3-51.mp4', 1],
] as const) {
  test(`exact timestamps of the produced FLAC, at the start and after a seek: ${label}`, async ({ page }) => {
    await page0(page)
    await open(page, file)
    await page.evaluate(async () => {
      const v = document.getElementById('v') as HTMLVideoElement
      await v.play()
      await new Promise((r) => setTimeout(r, 4000))
      v.currentTime = 300.4
      await new Promise((r) => v.addEventListener('seeked', r, { once: true }))
      await new Promise((r) => setTimeout(r, 4000))
      v.pause()
    })
    const runs = await page.evaluate(() => (window as unknown as { ewp: Ewp }).ewp.runs())
    const first = await page.evaluate(() => (window as unknown as { ewp: Ewp }).ewp.beepOffsets(0, 6))
    const afterSeek = await page.evaluate((n) => (window as unknown as { ewp: Ewp }).ewp.beepOffsets(n, 3), runs - 1)
    const feeds = await page.evaluate(() => (window as unknown as { ewp: { feeds: unknown[] } }).ewp.feeds)
    results[`exact ${label}`] = { runs, feeds, first, afterSeek }
    expect(runs, 'one run from the start, one after the seek, no spurious restart').toBe(2)
    for (const r of [first, afterSeek]) {
      expect(r.error).toBeUndefined()
      expect(r.offsetsSamples.length).toBeGreaterThanOrEqual(3)
      // every beep within one container tick of its whole second, and all beeps of a run at the same offset
      for (const o of r.offsetsSamples) expect(Math.abs(o)).toBeLessThanOrEqual(tick)
      expect(Math.max(...r.offsetsSamples) - Math.min(...r.offsetsSamples)).toBeLessThanOrEqual(1)
    }
    expect(afterSeek.beepsAt[0]!).toBeGreaterThan(300)
  })
}

test('copied AAC from MKV no longer drifts', async ({ page }) => {
  await page0(page)
  const info = await open(page, '/h264-aac-plus-eac3.mkv', { audioTrack: 0 })
  expect(info.tracks[0]?.path).toBe('copy')
  const s = await sync(page, 12)
  results.syncCopyAac = { ...s, nativeMs }
  // before the fix the offset moved by 31 ms every second
  const settled = s.offsetsMs.slice(2)
  expect(Math.max(...settled) - Math.min(...settled), 'no drift over 12 s').toBeLessThanOrEqual(10)
})

test('switching AAC to E-AC-3 keeps the picture playing', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-aac-plus-eac3.mkv', { audioTrack: 0 })
  const r = await page.evaluate(async () => {
    const v = document.getElementById('v') as HTMLVideoElement
    const src = v.src
    await v.play()
    await new Promise((r) => setTimeout(r, 2000))
    const before = v.currentTime
    const p = (window as unknown as { player: { setAudioTrack(i: number): Promise<void>; audioTrack: number } }).player
    await p.setAudioTrack(1)
    const samples: number[] = []
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100))
      samples.push(v.currentTime)
    }
    const decoded = (v as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount ?? null
    await new Promise((r) => setTimeout(r, 1500))
    const decoded2 = (v as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount ?? null
    return { sameSrc: v.src === src, before, samples, audioTrack: p.audioTrack, decoded, decoded2, paused: v.paused }
  })
  results.trackSwitch = r
  expect(await errors(page)).toEqual([])
  expect(r.sameSrc).toBe(true)
  expect(r.audioTrack).toBe(1)
  expect(r.paused).toBe(false)
  // the picture never stopped: time kept moving through the switch
  for (let i = 1; i < r.samples.length; i++) expect(r.samples[i]!).toBeGreaterThan(r.samples[i - 1]!)
  if (r.decoded != null) expect(r.decoded2!).toBeGreaterThan(r.decoded)
})

test('worst-case 5.1 FLAC (noise) fits the audio buffer through the whole file', async ({ page }) => {
  await page0(page)
  const info = await open(page, '/h264-eac3-51-noise.mkv', { maxChannels: 6 })
  const r = await page.evaluate(async () => {
    const v = document.getElementById('v') as HTMLVideoElement
    v.playbackRate = 2
    await v.play()
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (v.ended || v.currentTime > 28) {
          clearInterval(t)
          resolve()
        }
      }, 200)
    })
    return { t: v.currentTime, err: v.error?.message ?? null }
  })
  results.noise51 = { tracks: info.tracks, ...r, errors: await errors(page) }
  expect(info.tracks[0]?.outputChannels).toBe(6)
  expect(await errors(page)).toEqual([])
  expect(r.err).toBeNull()
})

test('destroy() leaves the element empty and reusable', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-eac3-51.mkv')
  const r = await page.evaluate(async () => {
    const w = window as unknown as { player: { destroy(): void } }
    w.player.destroy()
    const v = document.getElementById('v') as HTMLVideoElement
    const empty = !v.getAttribute('src') && v.readyState === 0
    v.src = '/h264-aac-plus-eac3.mkv'
    await new Promise((r) => v.addEventListener('canplay', r, { once: true }))
    return { empty, reusable: v.readyState >= 3 }
  })
  expect(r).toEqual({ empty: true, reusable: true })
})

test.afterAll(async ({}, info) => {
  mkdirSync('.output', { recursive: true })
  writeFileSync(`.output/player-${info.project.name}.json`, JSON.stringify(results, null, 1))
})
