// Test page for the library itself: exposes the player, the rendered-sync measurement, and a check that decodes the
// audio segments the player produced and reports where each beep landed in media time (exact timestamps, plan D9).
import { ALL_FORMATS, AudioSampleSink, BufferSource, Input } from 'mediabunny'
import { Eac3Player } from '../../src/index'
import { measureSync } from './a3-sync'

const errors: string[] = []
const feeds: unknown[] = []
const segLog: string[] = []
/** audio runs: each starts with an init segment */
const audioRuns: Array<{ parts: Uint8Array[]; starts: number[]; inits: number }> = []
/** media-time windows of audio fragments to keep (all when null): a long run keeps only its first and last minutes */
let keepWindows: Array<[number, number]> | null = null

function open(url: string, options: Record<string, unknown> = {}) {
  const video = document.getElementById('v') as HTMLVideoElement
  const w = window as unknown as { player?: Eac3Player }
  w.player?.destroy()
  audioRuns.length = 0
  feeds.length = 0
  segLog.length = 0
  const p = new Eac3Player(video, url, {
    ...options,
    onSegment: (track, data, start) => {
      segLog.push(`${track} ${start == null ? 'init' : start.toFixed(3)} ${data.length}`)
      if (track !== 'audio') return
      // a run begins at each feeder start ('feed' event); count init segments inside it
      const run = audioRuns[audioRuns.length - 1]
      if (!run) return
      if (start == null) {
        run.inits++
        if (run.inits > 1) return
      } else {
        if (keepWindows && !keepWindows.some(([a, b]) => start >= a && start < b)) return
        run.starts.push(start)
      }
      run.parts.push(data)
    },
  })
  p.addEventListener('feed', (e) => {
    feeds.push((e as CustomEvent).detail)
    audioRuns.push({ parts: [], starts: [], inits: 0 })
  })
  p.addEventListener('error', (e) => errors.push(String((e as CustomEvent).detail?.kind) + ': ' + String((e as CustomEvent).detail?.message)))
  w.player = p
  return p.ready.then(() => ({ tracks: p.audioTracks, audioTrack: p.audioTrack }))
}

/**
 * Decodes audio run `n` as produced and returns, for each beep found on channel 0 (a sample above 0.05 after 0.3 s
 * below it), its distance from the nearest whole second, in samples. Exact timestamps give 0 (+/- the onset's own
 * one-sample rounding). `from` (media seconds) must fall in a silence between beeps.
 */
async function beepOffsets(n: number, maxBeeps = 20, from = 0) {
  const run = audioRuns[n]
  if (!run) return { error: `no audio run ${n}`, runs: audioRuns.length }
  const total = run.parts.reduce((s, p) => s + p.length, 0)
  const buf = new Uint8Array(total)
  let at = 0
  for (const p of run.parts) {
    buf.set(p, at)
    at += p.length
  }
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(buf.buffer) })
  const track = await input.getPrimaryAudioTrack()
  if (!track) return { error: 'no track in the produced segments' }
  const rate = track.sampleRate
  const offsets: number[] = []
  const firstSeconds: number[] = []
  let quiet = 1e9
  for await (const s of new AudioSampleSink(track).samples(from)) {
    const ch0 = new Float32Array(s.numberOfFrames)
    s.copyTo(ch0, { planeIndex: 0, format: 'f32-planar' })
    for (let i = 0; i < ch0.length; i++) {
      if (Math.abs(ch0[i]!) > 0.05) {
        if (quiet > 0.3 * rate && offsets.length < maxBeeps) {
          const t = s.timestamp + i / rate
          firstSeconds.push(Math.round(t * 1000) / 1000)
          offsets.push(Math.round((t - Math.round(t)) * rate))
        }
        quiet = 0
      } else quiet++
    }
    s.close()
    if (offsets.length >= maxBeeps) break
  }
  input.dispose()
  return { rate, channels: track.numberOfChannels, offsetsSamples: offsets, beepsAt: firstSeconds, fragmentStarts: run.starts.slice(0, 5), inits: run.inits }
}

;(window as unknown as Record<string, unknown>).ewp = { open, measureSync, errors, beepOffsets, runs: () => audioRuns.length, feeds, segLog, keepAudio: (w: Array<[number, number]> | null) => (keepWindows = w) }
document.body.dataset.ready = '1'
