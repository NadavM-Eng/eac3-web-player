// The library under the conditions review 3 found untested: resume points, backward seeks into evicted data, seek
// storms, seeks and repeated switches during a track switch, long key-frame intervals with dense sound, destroy()
// while opening, video-only files, seeking back after the end, source gaps, damaged frames, network failure and every
// AC-3 speaker layout. Each test asserts the player keeps playing (or fails cleanly where it must).
import { expect, test, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'

test.describe.configure({ mode: 'serial' })

type W = {
  ewp: { open: (u: string, o?: object) => Promise<{ tracks: Array<{ path: string; outputChannels: number }> }>; errors: string[]; feeds: unknown[] }
  player: { setAudioTrack(i: number): Promise<void>; destroy(): void; audioTrack: number; state: string; retry(): void }
}
const page0 = async (page: Page) => {
  await page.goto('/player.html')
  await page.waitForSelector('body[data-ready="1"]')
}
const open = (page: Page, url: string, o: object = {}) => page.evaluate(([u, opts]) => (window as unknown as W).ewp.open(u as string, opts as object), [url, o] as const)
const errors = (page: Page) => page.evaluate(() => (window as unknown as W).ewp.errors)

/** Plays and resolves once currentTime has passed `t` (or rejects after `ms`). */
const playPast = (page: Page, t: number, ms: number, rate = 1) =>
  page.evaluate(
    async ([target, limit, r]) => {
      const v = document.getElementById('v') as HTMLVideoElement
      v.playbackRate = r as number
      await v.play()
      const start = performance.now()
      while (v.currentTime < (target as number)) {
        if (performance.now() - start > (limit as number)) return { ok: false, t: v.currentTime, rs: v.readyState }
        await new Promise((res) => setTimeout(res, 100))
      }
      return { ok: true, t: v.currentTime, rs: v.readyState }
    },
    [t, ms, rate] as const,
  )
const seek = (page: Page, t: number) =>
  page.evaluate(async (to) => {
    const v = document.getElementById('v') as HTMLVideoElement
    v.currentTime = to
    await new Promise((r) => v.addEventListener('seeked', r, { once: true }))
  }, t)

test('startTime: playback starts at the resume point', async ({ page }) => {
  await page0(page)
  await open(page, '/10min-h264-eac3-51.mkv', { startTime: 120 })
  const r = await playPast(page, 122, 15_000)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(r.t).toBeLessThan(130)
  expect(await errors(page)).toEqual([])
})

test('a seek backwards into evicted data plays again', async ({ page }) => {
  await page0(page)
  // tiny windows behind the playhead, so the start of the film is evicted quickly
  await open(page, '/10min-h264-eac3-51.mkv', { budgets: { video: { behindBytes: 100_000 }, audio: { behindBytes: 20_000 } } })
  const r = await playPast(page, 60, 30_000, 8)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  const bufferedStart = await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).buffered.start(0))
  expect(bufferedStart, 'the start was evicted').toBeGreaterThan(10)
  await seek(page, 10)
  const back = await playPast(page, 12, 10_000, 1)
  expect(back.ok, JSON.stringify(back)).toBe(true)
  expect(await errors(page)).toEqual([])
})

test('a storm of 20 seeks ends playing at the last target', async ({ page }) => {
  await page0(page)
  await open(page, '/10min-h264-eac3-51.mkv')
  await playPast(page, 1, 10_000)
  await page.evaluate(async () => {
    const v = document.getElementById('v') as HTMLVideoElement
    for (let i = 0; i < 20; i++) {
      v.currentTime = 30 + ((i * 97) % 500)
      await new Promise((r) => setTimeout(r, 50))
    }
    v.currentTime = 400
  })
  const r = await playPast(page, 402, 15_000)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  const feeds = await page.evaluate(() => (window as unknown as W).ewp.feeds.length)
  expect(feeds).toBeLessThanOrEqual(22)
  expect(await errors(page)).toEqual([])
})

test('a seek during a track switch, then quick repeated switches', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-aac-plus-eac3.mkv', { audioTrack: 0 })
  await playPast(page, 1, 10_000)
  await page.evaluate(async () => {
    const p = (window as unknown as W).player
    const v = document.getElementById('v') as HTMLVideoElement
    const s = p.setAudioTrack(1)
    v.currentTime = 12
    await s
  })
  let r = await playPast(page, 14, 10_000)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  const decoded = () => page.evaluate(() => (document.getElementById('v') as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount ?? 0)
  const before = await decoded()
  await page.evaluate(async () => {
    const p = (window as unknown as W).player
    await Promise.all([p.setAudioTrack(0), p.setAudioTrack(1), p.setAudioTrack(0), p.setAudioTrack(1)])
  })
  r = await playPast(page, 18, 10_000)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(await page.evaluate(() => (window as unknown as W).player.audioTrack)).toBe(1)
  expect(await decoded(), 'sound keeps decoding after the switches').toBeGreaterThan(before)
  expect(await errors(page)).toEqual([])
})

test('long key-frame intervals with dense 5.1 sound and a small sound window do not deadlock', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-gop10s-eac3-51-noise.mkv', { maxChannels: 6, budgets: { audio: { aheadBytes: 2 * 2 ** 20, minAheadSeconds: 2 } } })
  const r = await playPast(page, 25, 30_000, 2)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(await errors(page)).toEqual([])
})

test('destroy() during opening leaves the element to the page', async ({ page }) => {
  await page0(page)
  const r = await page.evaluate(async () => {
    const w = window as unknown as W
    const v = document.getElementById('v') as HTMLVideoElement
    const p = w.ewp.open('/10min-h264-eac3-51.mkv').catch((e) => String(e))
    w.player.destroy()
    v.src = '/h264-aac-plus-eac3.mkv'
    await p
    await new Promise((res) => setTimeout(res, 1500))
    return { src: v.getAttribute('src'), state: w.player.state, errors: w.ewp.errors }
  })
  expect(r.src).toBe('/h264-aac-plus-eac3.mkv')
  expect(r.state).toBe('destroyed')
  expect(r.errors).toEqual([])
})

test('a film without a sound track plays', async ({ page }) => {
  await page0(page)
  const info = await open(page, '/h264-video-only.mkv')
  expect(info.tracks).toEqual([])
  const r = await playPast(page, 3, 10_000)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(await errors(page)).toEqual([])
})

test('after the end, a seek back plays again', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-eac3-51.mkv')
  await page.evaluate(async () => {
    const v = document.getElementById('v') as HTMLVideoElement
    v.playbackRate = 4
    await v.play()
    await new Promise((r) => v.addEventListener('ended', r, { once: true }))
  })
  await seek(page, 5)
  const r = await playPast(page, 7, 10_000, 1)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(await errors(page)).toEqual([])
})

test('a one-second gap in the source sound is bridged with silence', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-eac3-gap.mkv')
  const r = await playPast(page, 12, 20_000, 2)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(await errors(page)).toEqual([])
})

test('damaged sound frames do not stop playback', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-eac3-51-corrupt.mkv')
  const r = await playPast(page, 17, 20_000, 2)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(await errors(page)).toEqual([])
})

test('a network failure ends in a network error, and retry() resumes once the network is back', async ({ page }) => {
  // a film several times the read cache (32 MiB at least), so the seek really needs the network
  test.skip(!existsSync('media/2h-tiny-h264-eac3-stereo.mkv'), 'needs the 2 h test film (node tools/make-media.mjs --long)')
  await page0(page)
  await open(page, '/2h-tiny-h264-eac3-stereo.mkv', { networkRetries: 1 })
  await playPast(page, 1, 10_000)
  await page.route('**/2h-tiny-h264-eac3-stereo.mkv', (route) => route.abort())
  // only start the seek: with the network cut it cannot finish
  await page.evaluate(() => {
    ;(document.getElementById('v') as HTMLVideoElement).currentTime = 4000
  })
  await expect.poll(() => errors(page), { timeout: 30_000 }).toEqual([expect.stringMatching(/^network/)])
  expect(await page.evaluate(() => (window as unknown as W).player.state)).toBe('error')
  await page.unroute('**/2h-tiny-h264-eac3-stereo.mkv')
  await page.evaluate(() => (window as unknown as W).player.retry())
  const r = await playPast(page, 4002, 15_000)
  expect(r.ok, JSON.stringify(r)).toBe(true)
})

test('a server that ignores ranges is reported as a server error, not as a damaged file', async ({ page }) => {
  await page0(page)
  await page.route('**/h264-eac3-51.mkv', (route) => route.fulfill({ status: 200, body: 'not a range' }))
  await open(page, '/h264-eac3-51.mkv').catch(() => undefined)
  await expect.poll(() => errors(page)).toEqual([expect.stringMatching(/^server: the server does not answer range requests/)])
})

for (const layout of ['3.0', '2.1', 'quad', '4.0', '4.1', '5.0']) {
  test(`AC-3 ${layout} plays, downmixed for the device`, async ({ page }) => {
    await page0(page)
    const info = await open(page, `/layout-ac3-${layout}.mkv`)
    expect(info.tracks[0]?.path).toBe('flac')
    const r = await playPast(page, 3, 10_000)
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(await errors(page)).toEqual([])
  })
}

// ---------------------------------------------------------------- review 4 (verification) scenarios

test('N1: inside an old buffered range with the feeders behind, playback runs past its end', async ({ page }) => {
  await page0(page)
  await open(page, '/10min-h264-eac3-51.mkv', { budgets: { video: { behindBytes: 100_000 }, audio: { behindBytes: 20_000 } } })
  let r = await playPast(page, 90, 30_000, 8)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  await seek(page, 20)
  await playPast(page, 21, 10_000, 1)
  // forward again into what is still buffered from before
  const oldEnd = await page.evaluate(() => {
    const v = document.getElementById('v') as HTMLVideoElement
    const b = v.buffered
    return b.length ? b.end(b.length - 1) : 0
  })
  await seek(page, 85)
  r = await playPast(page, Math.max(oldEnd, 100) + 5, 40_000, 4)
  expect(r.ok, JSON.stringify({ ...r, oldEnd })).toBe(true)
  expect(await errors(page)).toEqual([])
})

test('N3: a track switch leaves none of the old language behind the playhead', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-aac-plus-eac3.mkv', { audioTrack: 0 })
  await playPast(page, 6, 10_000)
  const ranges = await page.evaluate(async () => {
    const w = window as unknown as W & { player: { setAudioTrack(i: number): Promise<void>; abuf: { sb: SourceBuffer } } }
    const v = document.getElementById('v') as HTMLVideoElement
    await w.player.setAudioTrack(1)
    const sb = w.player.abuf.sb
    return { now: v.currentTime, starts: Array.from({ length: sb.buffered.length }, (_, i) => sb.buffered.start(i)) }
  })
  expect(ranges.starts[0]!, 'old sound behind the playhead removed').toBeGreaterThan(ranges.now - 1)
  await seek(page, ranges.now - 3)
  const r = await playPast(page, ranges.now, 10_000)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(await errors(page)).toEqual([])
})

test('N5: AC-3 that switches 5.1 → 2.0 → 5.1 mid-stream keeps playing', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-ac3-layout-change.mkv', { maxChannels: 6 })
  const r = await playPast(page, 28, 30_000, 2)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(await errors(page)).toEqual([])
})

test('N6: destroy() while the media source is opening settles ready', async ({ page }) => {
  await page0(page)
  const r = await page.evaluate(async () => {
    const w = window as unknown as W
    const v = document.getElementById('v') as HTMLVideoElement
    const ready = w.ewp.open('/10min-h264-eac3-51.mkv').then(() => 'resolved', () => 'rejected')
    // wait for the player to put its media source on the element, then destroy before it opens
    for (let i = 0; i < 200 && !v.src.startsWith('blob:'); i++) await new Promise((r) => setTimeout(r, 5))
    w.player.destroy()
    const settled = await Promise.race([ready, new Promise((r) => setTimeout(() => r('pending'), 3000))])
    return { settled, state: w.player.state, src: v.getAttribute('src') }
  })
  expect(r.settled).not.toBe('pending')
  expect(r.state).toBe('destroyed')
  expect(r.src).toBeNull()
})

test('N4: the sound stays exactly in time through the damaged frames', async ({ page }) => {
  await page0(page)
  await open(page, '/h264-eac3-51-corrupt.mkv')
  await playPast(page, 18, 20_000, 2)
  const r = await page.evaluate(() => (window as unknown as { ewp: { beepOffsets: (n: number, m: number) => Promise<{ offsetsSamples: number[]; beepsAt: number[] }> } }).ewp.beepOffsets(0, 18))
  // beeps before and after the damaged frames (10.0, 10.5, 15.0 s) at the same offset: nothing shifted
  const after = r.offsetsSamples.filter((_, i) => r.beepsAt[i]! > 11)
  expect(after.length).toBeGreaterThanOrEqual(4)
  expect(Math.max(...r.offsetsSamples) - Math.min(...r.offsetsSamples)).toBeLessThanOrEqual(1)
})

test('open GOP (HEVC with leading frames): eviction right behind the playhead never stalls', async ({ page }) => {
  await page0(page)
  await open(page, '/3min-hevc-opengop-eac3-51.mkv', { budgets: { video: { behindBytes: 1 }, audio: { behindBytes: 1 } } })
  const r = await playPast(page, 150, 60_000, 4)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  const q = await page.evaluate(() => {
    const p = (document.getElementById('v') as HTMLVideoElement).getVideoPlaybackQuality()
    return { totalVideoFrames: p.totalVideoFrames, droppedVideoFrames: p.droppedVideoFrames }
  })
  expect(await errors(page)).toEqual([])
  // eviction cut close behind the playhead while data was still coming (it runs on appends; the file was fully
  // buffered well before 150 s)
  const start = await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).buffered.start(0))
  expect(start).toBeGreaterThan(90)
  expect(q.totalVideoFrames).toBeGreaterThan(0)
})

test('review 6 M1: a buffer that refuses data is a media error, and retry() builds the media source anew and plays on', async ({ page }) => {
  await page0(page)
  await open(page, '/10min-h264-eac3-51.mkv')
  await playPast(page, 1, 15_000)
  // the next append fails as a broken media source makes it fail
  await page.evaluate(() => {
    const proto = SourceBuffer.prototype
    const orig = proto.appendBuffer
    proto.appendBuffer = function () {
      proto.appendBuffer = orig
      throw new DOMException('the media source is closed', 'InvalidStateError')
    }
  })
  // a seek far ahead needs new appends
  await page.evaluate(() => {
    ;(document.getElementById('v') as HTMLVideoElement).currentTime = 300
  })
  await expect.poll(() => errors(page), { timeout: 15_000 }).toEqual([expect.stringMatching(/^media/)])
  await page.evaluate(() => (window as unknown as W).player.retry())
  const r = await playPast(page, 303, 20_000)
  expect(r.ok, JSON.stringify(r)).toBe(true)
  expect(await page.evaluate(() => (window as unknown as W).player.state)).toBe('ready')
})

test('review 6 M3/M4: switching tracks while not ready is a usage error, not an error of the player', async ({ page }) => {
  await page0(page)
  const opening = page.evaluate(async () => {
    const w = window as unknown as W & { ewp: { open: (u: string) => Promise<unknown> } }
    const p = w.ewp.open('/h264-aac-plus-eac3.mkv')
    const r = await w.player.setAudioTrack(1).then(
      () => 'resolved',
      (e: unknown) => (e instanceof DOMException ? e.name : String(e)),
    )
    await p
    return r
  })
  expect(await opening).toBe('InvalidStateError')
  expect(await errors(page)).toEqual([])
})
