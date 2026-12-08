// Spike A3.4: flash-to-beep offset in the element's own rendered audio, FLAC path against a natively decoded AAC
// baseline. Pipeline only (speakers excluded). Results in .output/spikes/a3-sync-<project>.json.
import { test } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'

const CASES = [
  { label: 'native: plain src, AAC (no MSE)', file: '/h264-aac-plus-eac3.mkv', track: 0, mode: 'native' },
  { label: 'MSE: AAC packets copied', file: '/h264-aac-plus-eac3.mkv', track: 0, mode: 'copy' },
  { label: 'E-AC-3 5.1 MKV as FLAC', file: '/h264-eac3-51.mkv', track: 0, mode: 'flac' },
  { label: 'E-AC-3 5.1 in a two-track MKV as FLAC', file: '/h264-aac-plus-eac3.mkv', track: 1, mode: 'flac' },
  { label: 'AC-3 5.1 MKV as FLAC', file: '/h264-ac3-51.mkv', track: 0, mode: 'flac' },
  { label: 'E-AC-3 5.1 MP4 as FLAC', file: '/mp4-h264-eac3-51.mp4', track: 0, mode: 'flac' },
] as const
const SECONDS = 12

const results: Record<string, unknown> = {}
test.describe.configure({ mode: 'serial' })

for (const c of CASES) {
  test(`sync: ${c.label}`, async ({ page }) => {
    await page.goto('/a3-mse.html')
    await page.waitForSelector('body[data-ready="1"]')
    results[c.label] = await page.evaluate(
      async ([file, track, mode, secs]) => {
        type A3 = {
          load: (v: HTMLVideoElement, u: string, n: number, c: string, m: string) => Promise<{ error: string | null }>
          measureSync: (v: HTMLVideoElement, s: number) => Promise<unknown>
        }
        const a3 = (window as unknown as { a3: A3 }).a3
        const v = document.getElementById('v') as HTMLVideoElement
        if (mode === 'native') {
          v.src = file as string
          await new Promise((r) => v.addEventListener('canplay', r, { once: true }))
        } else {
          const loaded = await a3.load(v, file as string, track as number, 'flac', mode as string)
          if (loaded.error) return { error: loaded.error }
        }
        return a3.measureSync(v, secs as number)
      },
      [c.file, c.track, c.mode, SECONDS] as const,
    )
  })
}

test.afterAll(async ({}, info) => {
  mkdirSync('.output/spikes', { recursive: true })
  writeFileSync(`.output/spikes/a3-sync-${info.project.name}.json`, JSON.stringify(results, null, 1))
})
