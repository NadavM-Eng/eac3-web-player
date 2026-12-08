// Measurements the plan sets limits for (D18 start-up and seek, D15 each byte read once, Part D sound-path CPU), in
// headless Edge on the local dev server (a LAN-like link). Results in .output/perf-<project>.json.
import { expect, test, type Page } from '@playwright/test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'

const results: Record<string, unknown> = {}
test.describe.configure({ mode: 'serial' })

type W = { ewp: { open: (u: string, o?: object) => Promise<unknown>; errors: string[] }; player: { setAudioTrack(i: number): Promise<void> } }
const page0 = async (page: Page) => {
  await page.goto('/player.html')
  await page.waitForSelector('body[data-ready="1"]')
}

/** ms from creating the player to the picture moving (currentTime past 0.2 s). */
const timeToPlay = (page: Page, url: string) =>
  page.evaluate(async (u) => {
    const v = document.getElementById('v') as HTMLVideoElement
    const t0 = performance.now()
    await (window as unknown as W).ewp.open(u)
    await v.play()
    while (v.currentTime < 0.2) await new Promise((r) => setTimeout(r, 10))
    return Math.round(performance.now() - t0)
  }, url)

test('start-up: cold within 2.5 s, warm within 1.5 s; seek within 1 s', async ({ page }) => {
  await page0(page)
  const cold = await timeToPlay(page, '/10min-h264-eac3-51.mkv')
  const warm = await timeToPlay(page, '/10min-mp4-h264-eac3-51.mp4')
  const seeks = await page.evaluate(async () => {
    const v = document.getElementById('v') as HTMLVideoElement
    const out: number[] = []
    for (const to of [301.3, 77.7, 512.5, 15.2, 450.9]) {
      const t0 = performance.now()
      v.currentTime = to
      while (v.readyState < 3 || v.seeking) await new Promise((r) => setTimeout(r, 10))
      out.push(Math.round(performance.now() - t0))
    }
    return out
  })
  results.startup = { coldMs: cold, warmMs: warm, seekMs: seeks }
  expect(cold).toBeLessThan(2500)
  expect(warm).toBeLessThan(1500)
  for (const s of seeks) expect(s).toBeLessThan(1000)
})

test('each byte is fetched once: a film three times the read cache, the duplicate factor of all range requests', async ({ page }) => {
  test.skip(!existsSync('media/2h-tiny-h264-eac3-stereo.mkv'), 'needs the 2 h test film (node tools/make-media.mjs --long)')
  test.setTimeout(300_000)
  const file = '2h-tiny-h264-eac3-stereo.mkv'
  const ranges: Array<[number, number]> = []
  page.on('request', (r) => {
    const m = /bytes=(\d+)-(\d+)/.exec(r.headers()['range'] ?? '')
    if (m && r.url().endsWith(file)) ranges.push([Number(m[1]), Number(m[2]) + 1])
  })
  await page0(page)
  await page.evaluate(async (u) => {
    const v = document.getElementById('v') as HTMLVideoElement
    await (window as unknown as W).ewp.open(u)
    v.playbackRate = 16
    await v.play()
    while (v.currentTime < 2400) await new Promise((res) => setTimeout(res, 200))
    v.pause()
  }, `/${file}`)
  const fetched = ranges.reduce((n, [s, e]) => n + (e - s), 0)
  let distinct = 0
  let cur: [number, number] | null = null
  for (const [s, e] of ranges.slice().sort((x, y) => x[0] - y[0])) {
    if (!cur || s > cur[1]) {
      if (cur) distinct += cur[1] - cur[0]
      cur = [s, e]
    } else cur[1] = Math.max(cur[1], e)
  }
  if (cur) distinct += cur[1] - cur[0]
  results.bytes = { requests: ranges.length, fetchedMB: Math.round(fetched / 1e5) / 10, distinctMB: Math.round(distinct / 1e5) / 10, duplicateFactor: Math.round((fetched / distinct) * 1000) / 1000 }
  expect(distinct).toBeGreaterThan(30e6)
  expect(fetched / distinct).toBeLessThanOrEqual(1.02)
})

test('CPU of the sound path: decoding and FLAC cost at most 5 % of one core', async ({ page, browser }, info) => {
  test.skip(info.config.workers > 1, 'CPU readings need the machine to themselves: run with --workers=1')
  test.setTimeout(300_000)
  await page0(page)
  const cdp = await browser.newBrowserCDPSession()
  const cpu = async () => {
    const info = (await cdp.send('SystemInfo.getProcessInfo')) as { processInfo: Array<{ type: string; cpuTime: number }> }
    return info.processInfo.filter((p) => p.type !== 'browser').reduce((s, p) => s + p.cpuTime, 0)
  }
  const currentTime = () => page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).currentTime)
  const measure = async (track: number) => {
    const info = await page.evaluate(async (t) => {
      const v = document.getElementById('v') as HTMLVideoElement
      const r = (await (window as unknown as W).ewp.open(t === 0 ? '/10min-h264-ac3-stereo.mkv' : '/10min-h264-eac3-51.mkv')) as { tracks: Array<{ path: string }> }
      await v.play()
      return r
    }, track)
    // the measurement is about the sound path: it must really be the decoded-to-FLAC one
    expect(info.tracks[0]?.path).toBe('flac')
    await page.waitForTimeout(3000)
    const c0 = await cpu()
    const p0 = await currentTime()
    const t0 = Date.now()
    await page.waitForTimeout(15_000)
    const used = (await cpu()) - c0
    const seconds = (Date.now() - t0) / 1000
    // and it must have been playing the whole time
    expect((await currentTime()) - p0).toBeGreaterThan(seconds * 0.9)
    expect(await page.evaluate(() => (window as unknown as W).ewp.errors)).toEqual([])
    return used / seconds
  }
  // same picture settings; one with stereo AC-3, one with 5.1 E-AC-3, both through the sound path, plus a
  // reference: the picture alone (no sound)
  // the whole browser's CPU is read, and other work on the machine only ever adds to it: the lowest of two readings
  const pictureOnlyOnce = async () => {
    await page.evaluate(async () => {
      const v = document.getElementById('v') as HTMLVideoElement
      await (window as unknown as W).ewp.open('/h264-video-only.mkv')
      await v.play()
    })
    await page.waitForTimeout(3000)
    const c0 = await cpu()
    const t0 = Date.now()
    await page.waitForTimeout(12_000)
    return ((await cpu()) - c0) / ((Date.now() - t0) / 1000)
  }
  const stereo = Math.min(await measure(0), await measure(0))
  const surround = Math.min(await measure(1), await measure(1))
  const pictureOnly = Math.min(await pictureOnlyOnce(), await pictureOnlyOnce())
  results.cpu = { coresWhilePlaying: { ac3Stereo: stereo, eac3Surround: surround, pictureOnly }, soundPathCores: { ac3Stereo: stereo - pictureOnly, eac3Surround: surround - pictureOnly } }
  expect(surround - pictureOnly).toBeLessThan(0.05)
  expect(stereo - pictureOnly).toBeLessThan(0.05)
})

test.afterAll(async ({}, info) => {
  mkdirSync('.output', { recursive: true })
  writeFileSync(`.output/perf-${info.project.name}.json`, JSON.stringify(results, null, 1))
})

test('a seek on a slow link: no restart churn while the reader catches up to the key frame', async ({ page }) => {
  await page0(page)
  await page.evaluate(() => (window as unknown as W).ewp.open('/10min-h264-eac3-51.mkv'))
  const cdp = await page.context().newCDPSession(page)
  // about 1.5 Mb/s: the film needs about 0.5 Mb/s, so it plays, but a group of pictures takes a while to arrive
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 80, downloadThroughput: 190_000, uploadThroughput: 190_000 })
  const r = await page.evaluate(async () => {
    const v = document.getElementById('v') as HTMLVideoElement
    const p = (window as unknown as { player: { stats(): { restarts: number } } }).player
    await v.play()
    const before = p.stats().restarts
    v.currentTime = 300.4
    const t0 = performance.now()
    while (v.currentTime < 302 && performance.now() - t0 < 25_000) await new Promise((res) => setTimeout(res, 100))
    return { reached: v.currentTime, ms: Math.round(performance.now() - t0), restarts: p.stats().restarts - before }
  })
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
  results.slowSeek = r
  expect(r.reached).toBeGreaterThanOrEqual(302)
  expect(r.restarts, 'one restart for the seek, no churn').toBeLessThanOrEqual(2)
})
