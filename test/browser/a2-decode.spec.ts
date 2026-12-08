// Spike A2: the WASM decoder's output against ffmpeg's own decode, per test file, plus pitch per channel (channel
// order), beep onsets (timestamps), clipping and speed. Results are written to .output/spikes/a2-<project>.json.
import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

type Manifest = Record<string, { file: string; streams: Array<{ type: string; codec: string; channels?: number }> }>
const manifest = JSON.parse(readFileSync('media/manifest.json', 'utf8')) as Manifest
const SECONDS = 10

// ffmpeg's decode of the first SECONDS of audio track n, as f32 little-endian interleaved (git-ignored, in media/ref)
function reference(name: string, file: string, n: number) {
  mkdirSync('media/ref', { recursive: true })
  const out = `media/ref/${name}-a${n}.f32`
  if (!existsSync(out)) execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-map', `0:a:${n}`, '-t', String(SECONDS), '-f', 'f32le', '-c:a', 'pcm_f32le', out])
  return out.replace(/^media\//, '/')
}

const cases = Object.entries(manifest).flatMap(([name, m]) =>
  m.streams
    .filter((s) => s.type === 'audio')
    .map((s, n) => ({ name, file: m.file, n, codec: s.codec }))
    .filter((c) => c.codec === 'ac3' || c.codec === 'eac3'),
)

const results: Record<string, unknown> = {}

test.describe.configure({ mode: 'serial' })

// long films have no reference decode; the gap and the damaged frames are the player's tests
for (const c of cases.filter((c) => !/^(\d+min|2h)/.test(c.name) && !/gap|corrupt/.test(c.name))) {
  test(`decode ${c.name} track ${c.n}`, async ({ page }) => {
    const ref = reference(c.name, c.file, c.n)
    await page.goto('/a2-decode.html')
    await page.waitForSelector('body[data-ready="1"]')
    const r = await page.evaluate(
      ([url, n, s, refUrl]) => (window as unknown as { a2: { decode: (u: string, o: object) => Promise<unknown> } }).a2.decode(url as string, { trackIndex: n, seconds: s, refUrl }),
      [c.file.replace(/^media\//, '/'), c.n, SECONDS, ref] as const,
    )
    results[`${c.name}#${c.n}`] = r
    const res = r as { decodedSeconds: number; maxDiff: number[] }
    expect(res.decodedSeconds).toBeGreaterThan(SECONDS - 0.1)
  })
}

test('decode speed: a 10 minute E-AC-3 5.1 track', async ({ page }) => {
  await page.goto('/a2-decode.html')
  await page.waitForSelector('body[data-ready="1"]')
  const r = await page.evaluate(() => (window as unknown as { a2: { decode: (u: string, o: object) => Promise<unknown> } }).a2.decode('/10min-h264-eac3-51.mkv', { seconds: 600 }))
  results['speed 10min-h264-eac3-51'] = { ...(r as object), onsetMs: undefined }
})

test.afterAll(async ({}, info) => {
  mkdirSync('.output/spikes', { recursive: true })
  writeFileSync(`.output/spikes/a2-${info.project.name}.json`, JSON.stringify(results, null, 1))
})
