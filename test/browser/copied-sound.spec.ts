// The sound the element really plays when Opus is copied from laced Matroska blocks: no crackle, no silence, the right language, playing on and while switching tracks. Track 0 is a 440 Hz tone, track 1 a 660 Hz tone.
import { expect, test, type Page } from '@playwright/test'

test.describe.configure({ mode: 'serial' })

const TONES = [440, 660]
type Step = ['wait' | 'switch', number]

/** Plays from `track` through `steps` and returns the element's own sound (left channel, 48 kHz, -1..1). */
const record = (page: Page, track: number, steps: Step[]) =>
  page.evaluate(
    async ([track, steps]) => {
      const w = window as unknown as { ewp: { open(u: string, o: object): Promise<unknown>; errors: string[] }; player: { setAudioTrack(i: number): Promise<void> } }
      const v = document.getElementById('v') as HTMLVideoElement
      await w.ewp.open('/h264-opus-laced-2tracks.mkv', { audioTrack: track })
      const ctx = new AudioContext({ sampleRate: 48000 })
      const code = `registerProcessor('rec', class extends AudioWorkletProcessor { process(i) { this.port.postMessage(i[0][0] ? i[0][0].slice(0) : new Float32Array(128)); return true } })`
      await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })))
      const node = new AudioWorkletNode(ctx, 'rec')
      const chunks: Float32Array[] = []
      node.port.onmessage = (e) => void chunks.push(e.data as Float32Array)
      ctx.createMediaElementSource(v).connect(node)
      node.connect(ctx.destination)
      await ctx.resume()
      await v.play()
      for (const [what, n] of steps) {
        if (what === 'switch') await w.player.setAudioTrack(n)
        else await new Promise((r) => setTimeout(r, n))
      }
      await ctx.close()
      return { pcm: chunks.flatMap((c) => Array.from(c)), errors: w.ewp.errors }
    },
    [track, steps] as const,
  )

/** What each 10 ms of sound is: '0' or '1' (that track's tone), 's' silence, 'X' a jump neither tone can make. */
function listen(pcm: number[]): string {
  let out = ''
  for (let at = 0; at + 480 <= pcm.length; at += 480) {
    const x = pcm.slice(at, at + 480)
    if (Math.max(...x.map(Math.abs)) < 0.01) {
      out += 's'
      continue
    }
    const jump = Math.max(...x.slice(2).map((v, i) => Math.abs(v - 2 * x[i + 1]! + x[i]!)))
    const [a, b] = TONES.map((f) => Math.hypot(x.reduce((s, v, i) => s + v * Math.cos((2 * Math.PI * f * i) / 48000), 0), x.reduce((s, v, i) => s + v * Math.sin((2 * Math.PI * f * i) / 48000), 0)))
    out += jump > 0.02 ? 'X' : a! > b! ? '0' : '1'
  }
  return out
}

test.beforeEach(async ({ page }) => {
  await page.goto('/player.html')
  await page.waitForSelector('body[data-ready="1"]')
})

for (const track of [0, 1])
  test(`copied Opus plays on without crackle (track ${track})`, async ({ page }) => {
    const { pcm, errors } = await record(page, track, [['wait', 7000]])
    // the first half second is the start itself
    const heard = listen(pcm).slice(50)
    expect(heard.length).toBeGreaterThan(550)
    // a busy machine may drop a moment of the recording; the fault gave hundreds of bad blocks
    expect(heard.replaceAll(String(track), '').length, heard).toBeLessThanOrEqual(5)
    expect(errors).toEqual([])
  })

test('switching back and forth keeps clean sound in the chosen language', async ({ page }) => {
  const steps = Array.from({ length: 14 }, (_, i): Step[] => [['switch', i % 2], ['wait', 300]]).flat()
  const { pcm, errors } = await record(page, 1, [['wait', 800], ...steps, ['wait', 4000]])
  const heard = listen(pcm)
  // the join of each switch may click once; nothing else, and no silence (a busy machine may drop a moment)
  expect((heard.slice(50).match(/s/g) ?? []).length, heard).toBeLessThanOrEqual(5)
  expect((heard.slice(50).match(/X/g) ?? []).length, heard).toBeLessThanOrEqual(14)
  // well after the last switch: only the chosen track
  expect(heard.slice(-300).replaceAll('1', '').length, heard).toBeLessThanOrEqual(5)
  expect(errors).toEqual([])
})
