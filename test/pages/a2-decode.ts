// Spike A2 (plan section 3): decodes a file's AC-3 / E-AC-3 track in the browser with Mediabunny's WASM decoder and
// compares the samples with ffmpeg's own decode of the same file; also reports channel pitch, beep onsets and speed.
import { registerAc3Decoder } from '@mediabunny/ac3'
import { ALL_FORMATS, AudioSampleSink, Input, UrlSource } from 'mediabunny'

registerAc3Decoder()

export interface A2Result {
  codec: string | null
  channels: number
  sampleRate: number
  decodedSeconds: number
  decodeMs: number
  realtimeFactor: number
  /** per channel: pitch measured in the beep window (Hz) */
  pitch: number[]
  /** per channel: beep onset minus the whole second, in ms, for seconds 1..n */
  onsetMs: number[][]
  /** against ffmpeg's decode (f32 interleaved): largest and RMS difference per channel, in full-scale units */
  maxDiff: number[] | null
  /** samples by which ffmpeg's decode is shifted against ours */
  refLag: number | null
  rmsDiff: number[] | null
  firstTimestamp: number
  clippedSamples: number
}

async function decodeTrack(url: string, trackIndex: number, seconds: number) {
  const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(url) })
  const track = (await input.getAudioTracks())[trackIndex]
  if (!track) throw new Error(`no audio track ${trackIndex}`)
  const rate = track.sampleRate
  const channels = track.numberOfChannels
  const end = Math.min(seconds, await track.computeDuration())
  const planes = Array.from({ length: channels }, () => new Float32Array(Math.ceil(end * rate)))
  const sink = new AudioSampleSink(track)
  let firstTimestamp = Number.NaN
  let decoded = 0
  const t0 = performance.now()
  for await (const s of sink.samples(0, end)) {
    if (Number.isNaN(firstTimestamp)) firstTimestamp = s.timestamp
    const at = Math.round(s.timestamp * rate)
    const tmp = new Float32Array(s.numberOfFrames)
    for (let c = 0; c < channels; c++) {
      s.copyTo(tmp, { planeIndex: c, format: 'f32-planar' })
      const plane = planes[c]!
      const n = Math.max(0, Math.min(tmp.length, plane.length - at))
      if (at >= 0) plane.set(tmp.subarray(0, n), at)
    }
    decoded += s.numberOfFrames
    s.close()
  }
  const decodeMs = performance.now() - t0
  return { codec: track.codec, rate, channels, planes, decoded, decodeMs, firstTimestamp }
}

function pitchIn(plane: Float32Array, from: number, len: number, rate: number) {
  let crossings = 0
  for (let i = from + 1; i < from + len && i < plane.length; i++) if ((plane[i - 1]! < 0) !== (plane[i]! < 0)) crossings++
  return Math.round((crossings / 2) * (rate / len))
}

export async function decode(url: string, opts: { trackIndex?: number; seconds?: number; refUrl?: string } = {}): Promise<A2Result> {
  const { codec, rate, channels, planes, decoded, decodeMs, firstTimestamp } = await decodeTrack(url, opts.trackIndex ?? 0, opts.seconds ?? 10)
  const secs = Math.floor(planes[0]!.length / rate)
  const beepLen = Math.round(0.018 * rate)
  const pitch = planes.map((p) => pitchIn(p, rate + Math.round(0.001 * rate), beepLen, rate))
  const onsetMs = planes.map((p) => {
    const out: number[] = []
    for (let k = 1; k < secs; k++) {
      const from = k * rate - Math.round(0.05 * rate)
      let i = from
      while (i < from + Math.round(0.1 * rate) && Math.abs(p[i] ?? 0) < 0.05) i++
      out.push(Math.round(((i - k * rate) / rate) * 1e5) / 100)
    }
    return out
  })
  let clippedSamples = 0
  for (const p of planes) for (const v of p) if (v > 1 || v < -1) clippedSamples++
  let maxDiff: number[] | null = null
  let rmsDiff: number[] | null = null
  let refLag: number | null = null
  if (opts.refUrl) {
    const ref = new Float32Array(await (await fetch(opts.refUrl)).arrayBuffer())
    // ffmpeg's output may start at another point of the decoder's start-up: find the lag (in samples) that lines the
    // two up best over the first second of channel 0, then compare with that lag applied
    let best = Number.POSITIVE_INFINITY
    refLag = 0
    const p0 = planes[0]!
    for (let lag = -1024; lag <= 1024; lag++) {
      let sq = 0
      for (let i = 2048; i < rate; i++) {
        const d = p0[i]! - (ref[(i + lag) * channels] ?? 0)
        sq += d * d
      }
      if (sq < best) {
        best = sq
        refLag = lag
      }
    }
    const lag = refLag
    const frames = Math.min(planes[0]!.length, Math.floor(ref.length / channels) - Math.max(0, lag)) - 2048
    maxDiff = []
    rmsDiff = []
    for (let c = 0; c < channels; c++) {
      let mx = 0
      let sq = 0
      const p = planes[c]!
      for (let i = 2048; i < frames; i++) {
        const d = Math.abs(p[i]! - ref[(i + lag) * channels + c]!)
        if (d > mx) mx = d
        sq += d * d
      }
      maxDiff.push(mx)
      rmsDiff.push(Math.sqrt(sq / (frames - 2048)))
    }
  }
  const decodedSeconds = decoded / rate
  return { codec, channels, sampleRate: rate, decodedSeconds, decodeMs, realtimeFactor: decodedSeconds / (decodeMs / 1000), pitch, onsetMs, maxDiff, rmsDiff, refLag, firstTimestamp, clippedSamples }
}

;(window as unknown as { a2: { decode: typeof decode } }).a2 = { decode }
document.body.dataset.ready = '1'
