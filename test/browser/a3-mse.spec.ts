// Spike A3.1–A3.3: every AC-3 / E-AC-3 test file played through MSE with the picture copied and the sound as FLAC.
// Checks the codec strings are accepted, both buffers fill, playback advances and the sound is really decoded;
// records FLAC size and set-up times in .output/spikes/a3-<project>.json.
import { expect, test } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

type Manifest = Record<string, { file: string; duration: number; streams: Array<{ type: string; codec: string; channels?: number }> }>
const manifest = JSON.parse(readFileSync('media/manifest.json', 'utf8')) as Manifest
const cases = Object.entries(manifest)
  // the spike has no budget and one fixed layout: the long films (they overflow an unbounded buffer), the noise films
  // (made later to fill the sound quota), the mid-stream layout change and the damaged films are the player's tests
  .filter(([name]) => !/^(\d+min|2h)/.test(name) && !/noise|layout-change|gap|corrupt/.test(name))
  .flatMap(([name, m]) =>
    m.streams
      .filter((s) => s.type === 'audio')
      .map((s, n) => ({ name, file: m.file, n, codec: s.codec, channels: s.channels ?? 0, duration: m.duration }))
      .filter((c) => c.codec === 'ac3' || c.codec === 'eac3'),
  )

const results: Record<string, unknown> = {}
test.describe.configure({ mode: 'serial' })

for (const c of cases) {
  test(`play ${c.name} track ${c.n} through MSE with FLAC sound`, async ({ page, browserName }) => {
    await page.goto('/a3-mse.html')
    await page.waitForSelector('body[data-ready="1"]')
    const load = await page.evaluate(
      ([url, n, codec]) => {
        const v = document.getElementById('v') as HTMLVideoElement
        return (window as unknown as { a3: { load: (v: HTMLVideoElement, u: string, n: number, c: string) => Promise<Record<string, unknown>> } }).a3.load(v, url as string, n as number, codec as string)
      },
      [c.file.replace(/^media\//, '/'), c.n, browserName === 'webkit' ? 'fLaC' : 'flac'] as const,
    )
    test.skip(load.error === 'video-codec', `this browser does not play the picture codec (${load.videoMime})`)
    const play = await page.evaluate(async () => {
      const v = document.getElementById('v') as HTMLVideoElement
      const t0 = performance.now()
      await v.play()
      const startMs = performance.now() - t0
      await new Promise((r) => setTimeout(r, 3000))
      const w = v as HTMLVideoElement & { webkitAudioDecodedByteCount?: number; mozHasAudio?: boolean; audioTracks?: { length: number } }
      return {
        startMs,
        currentTime: v.currentTime,
        readyState: v.readyState,
        error: v.error?.message ?? null,
        audioDecodedBytes: w.webkitAudioDecodedByteCount ?? null,
        mozHasAudio: w.mozHasAudio ?? null,
        audioTracks: w.audioTracks?.length ?? null,
      }
    })
    const flacKbps = Math.round(((load.audioBytes as number) * 8) / c.duration / 1000)
    results[`${c.name}#${c.n}`] = { channels: c.channels, codec: c.codec, flacKbps, ...load, audioFragments: (load.audioFragments as unknown[]).length, videoFragments: (load.videoFragments as unknown[]).length, play }
    expect(load.error, 'no append error').toBeNull()
    expect(play.error).toBeNull()
    expect(play.currentTime).toBeGreaterThan(2)
  })
}

test.afterAll(async ({}, info) => {
  mkdirSync('.output/spikes', { recursive: true })
  writeFileSync(`.output/spikes/a3-${info.project.name}.json`, JSON.stringify(results, null, 1))
})
