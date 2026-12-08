// Does this browser decode AC-3 / E-AC-3 itself? Type checks are not trusted (isTypeSupported says yes
// on Windows builds that lost the system decoder): a half-second tone is encoded in the page, appended through the
// same kind of media source the player uses (MediaSource, else ManagedMediaSource) to a hidden, muted video element,
// and the answer is yes only when the element reaches decoded data, plays on, and (where the browser counts it)
// reports decoded audio bytes. Muted playback needs no user gesture and makes no sound.
// There is no analyser on the output (an AudioContext needs a user gesture to run), so a decoder that
// initialises and then outputs silence is not caught; the decoded-byte count narrows that on Chromium and WebKit.
// Only a conclusive answer is kept for the page: a timeout (slow device, hidden tab) is retried at the next open.
// Encoding the tone registers Mediabunny's AC-3 encoder for the page (a global registry).
import { AudioSample, AudioSampleSource, canEncodeAudio } from 'mediabunny'
import { fragmentedOutput } from './fragmented.js'

type ProbeCodec = 'ac3' | 'eac3' | 'aac'
const MIME: Record<ProbeCodec, string> = { ac3: 'ac-3', eac3: 'ec-3', aac: 'mp4a.40.2' }
const cache = new Map<ProbeCodec, Promise<boolean>>()

class Inconclusive extends Error {}

export function detectNativeAc3(codec: 'ac3' | 'eac3'): Promise<boolean> {
  return probeNativeAudio(codec)
}

/** The same real-decode check for any of the probe codecs (AAC is the control case in the tests: browsers decode it). */
export function probeNativeAudio(codec: ProbeCodec): Promise<boolean> {
  const cached = cache.get(codec)
  if (cached) return cached
  const p = probe(codec).catch((e) => {
    // inconclusive: answer "no" this time, ask again next time
    if (e instanceof Inconclusive) cache.delete(codec)
    return false
  })
  cache.set(codec, p)
  return p
}

async function toneClip(codec: ProbeCodec): Promise<Uint8Array> {
  if (codec !== 'aac' && !(await canEncodeAudio(codec))) (await import('@mediabunny/ac3')).registerAc3Encoder()
  const parts: Uint8Array[] = []
  const out = fragmentedOutput({ init: (d) => parts.push(d), fragment: (d) => parts.push(d) }, 0.25)
  const src = new AudioSampleSource({ codec, bitrate: 128_000 })
  out.addAudioTrack(src)
  await out.start()
  const rate = 48_000
  const frames = rate / 2
  const data = new Float32Array(frames * 2)
  for (let i = 0; i < frames; i++) data[i] = data[frames + i] = 0.3 * Math.sin((2 * Math.PI * 1000 * i) / rate)
  const tone = new AudioSample({ data, format: 'f32-planar', numberOfChannels: 2, sampleRate: rate, timestamp: 0 })
  try {
    await src.add(tone)
  } finally {
    tone.close()
  }
  await out.finalize()
  const total = parts.reduce((n, p) => n + p.length, 0)
  const clip = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    clip.set(p, at)
    at += p.length
  }
  return clip
}

type MSCtor = { new (): MediaSource; isTypeSupported(t: string): boolean }

async function probe(codec: ProbeCodec): Promise<boolean> {
  const g = globalThis as unknown as { MediaSource?: MSCtor; ManagedMediaSource?: MSCtor }
  const MS = g.MediaSource ?? g.ManagedMediaSource
  const mime = `audio/mp4; codecs="${MIME[codec]}"`
  if (!MS || !MS.isTypeSupported(mime)) return false
  const clip = await toneClip(codec).catch((e: unknown) => {
    throw new Inconclusive(String(e))
  })
  const el = document.createElement('video')
  el.muted = true
  el.disableRemotePlayback = true // a managed media source opens only with this (or an AirPlay alternative)
  el.playsInline = true
  const ms = new MS()
  const url = URL.createObjectURL(ms)
  el.src = url
  const timers: Array<ReturnType<typeof setInterval>> = []
  /** Resolves when `ok()`, rejects on a decoder error (conclusive) or after `ms` (inconclusive). */
  const until = (ok: () => boolean, ms: number) =>
    new Promise<void>((resolve, reject) => {
      const start = performance.now()
      const t = setInterval(() => {
        if (el.error) reject(new Error('decode failed'))
        else if (ok()) resolve()
        else if (performance.now() - start > ms) reject(new Inconclusive('timeout'))
        else return
        clearInterval(t)
      }, 50)
      timers.push(t)
    })
  try {
    await until(() => ms.readyState === 'open', 3000)
    const sb = ms.addSourceBuffer(mime)
    await new Promise<void>((resolve, reject) => {
      sb.addEventListener('updateend', () => resolve(), { once: true })
      sb.addEventListener('error', () => reject(new Error('append failed')), { once: true })
      sb.appendBuffer(clip as Uint8Array<ArrayBuffer>)
    })
    ms.endOfStream()
    await until(() => el.readyState >= 2, 3000)
    // play() itself can stay pending in a background tab: never wait on it alone
    void el.play().catch(() => undefined)
    const decoded = () => (el as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount
    await until(() => el.currentTime > 0.1 && (decoded() === undefined || decoded()! > 0), 3000)
    return true
  } catch (e) {
    if (e instanceof Inconclusive) throw e
    return false
  } finally {
    for (const t of timers) clearInterval(t)
    el.pause()
    el.removeAttribute('src')
    el.load()
    URL.revokeObjectURL(url)
  }
}
