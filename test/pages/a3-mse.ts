// Spike A3 (plan section 3): the picture copied into fragmented MP4, the AC-3 / E-AC-3 sound decoded in WASM and
// re-encoded as FLAC into a second fragmented MP4, both appended to one <video> through Media Source Extensions.
// Reads the whole (short) file at once: no buffer windows yet, which is Part C's job.
import { registerAc3Decoder } from '@mediabunny/ac3'
import { registerFlacEncoder } from '@mediabunny/flac-encoder'
import {
  ALL_FORMATS,
  AudioSampleSink,
  AudioSampleSource,
  canEncodeAudio,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  NullTarget,
  Output,
  UrlSource,
} from 'mediabunny'
import { measureSync } from './a3-sync'

registerAc3Decoder()
if (!(await canEncodeAudio('flac'))) registerFlacEncoder()

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** Appends buffers to a SourceBuffer one at a time. */
class AppendQueue {
  private chain = Promise.resolve()
  bytes = 0
  private sb: SourceBuffer
  constructor(sb: SourceBuffer) {
    this.sb = sb
  }
  append(data: Uint8Array) {
    this.bytes += data.length
    this.chain = this.chain.then(
      () =>
        new Promise<void>((resolve, reject) => {
          const done = () => {
            this.sb.removeEventListener('updateend', done)
            this.sb.removeEventListener('error', fail)
            resolve()
          }
          const fail = () => {
            this.sb.removeEventListener('updateend', done)
            this.sb.removeEventListener('error', fail)
            reject(new Error('SourceBuffer append error'))
          }
          this.sb.addEventListener('updateend', done)
          this.sb.addEventListener('error', fail)
          this.sb.appendBuffer(data as Uint8Array<ArrayBuffer>)
        }),
    )
    return this.chain
  }
  done() {
    return this.chain
  }
}

/** A fragmented-MP4 writer whose init segment and fragments go straight into an AppendQueue. */
function fragmentedOutput(queue: AppendQueue, fragments: Array<{ t: number; bytes: number }>) {
  const init: Uint8Array[] = []
  let moof: Uint8Array | null = null
  let moofT = 0
  const format = new Mp4OutputFormat({
    fastStart: 'fragmented',
    minimumFragmentDuration: 1,
    onFtyp: (d) => void init.push(d.slice()),
    onMoov: (d) => {
      init.push(d.slice())
      void queue.append(concat(init))
    },
    onMoof: (d, _pos, t) => {
      moof = d.slice()
      moofT = t
    },
    onMdat: (d) => {
      if (!moof) return
      const frag = concat([moof, d.slice()])
      fragments.push({ t: moofT, bytes: frag.length })
      void queue.append(frag)
      moof = null
    },
  })
  return new Output({ format, target: new NullTarget() })
}

export interface A3Result {
  videoMime: string
  audioMime: string
  videoSupported: boolean
  audioSupported: boolean
  setupMs: number
  feedMs: number
  audioBytes: number
  videoBytes: number
  audioFragments: Array<{ t: number; bytes: number }>
  videoFragments: Array<{ t: number; bytes: number }>
  firstAudioSampleT: number
  bufferedVideo: string
  bufferedAudio: string
  error: string | null
}

const ranges = (r: TimeRanges) => Array.from({ length: r.length }, (_, i) => `${r.start(i).toFixed(3)}-${r.end(i).toFixed(3)}`).join(',')

/** audioMode 'flac': decode and re-encode as FLAC; 'copy': pass the packets through (a codec the browser plays). */
export async function load(video: HTMLVideoElement, url: string, audioTrackIndex = 0, audioCodecString = 'flac', audioMode: 'flac' | 'copy' = 'flac'): Promise<A3Result> {
  const t0 = performance.now()
  const input = new Input({ formats: ALL_FORMATS, source: new UrlSource(url) })
  const vt = await input.getPrimaryVideoTrack()
  const at = (await input.getAudioTracks())[audioTrackIndex]
  if (!vt || !at) throw new Error('missing track')
  const videoMime = `video/mp4; codecs="${await vt.getCodecParameterString()}"`
  const audioMime = `audio/mp4; codecs="${audioMode === 'copy' ? await at.getCodecParameterString() : audioCodecString}"`
  const result: A3Result = {
    videoMime,
    audioMime,
    videoSupported: MediaSource.isTypeSupported(videoMime),
    audioSupported: MediaSource.isTypeSupported(audioMime),
    setupMs: 0,
    feedMs: 0,
    audioBytes: 0,
    videoBytes: 0,
    audioFragments: [],
    videoFragments: [],
    firstAudioSampleT: Number.NaN,
    bufferedVideo: '',
    bufferedAudio: '',
    error: null,
  }
  if (!result.videoSupported) {
    result.error = 'video-codec'
    return result
  }
  const ms = new MediaSource()
  video.src = URL.createObjectURL(ms)
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }))
  ms.duration = await input.computeDuration()
  const vq = new AppendQueue(ms.addSourceBuffer(videoMime))
  const aq = new AppendQueue(ms.addSourceBuffer(audioMime))
  result.setupMs = performance.now() - t0

  const feedVideo = async () => {
    const out = fragmentedOutput(vq, result.videoFragments)
    const src = new EncodedVideoPacketSource(vt.codec!)
    out.addVideoTrack(src)
    await out.start()
    const config = await vt.getDecoderConfig()
    let first = true
    for await (const p of new EncodedPacketSink(vt).packets()) {
      await src.add(p, first && config ? { decoderConfig: config } : undefined)
      first = false
    }
    await out.finalize()
  }
  const copyAudio = async () => {
    const out = fragmentedOutput(aq, result.audioFragments)
    const src = new EncodedAudioPacketSource(at.codec!)
    out.addAudioTrack(src)
    await out.start()
    const config = await at.getDecoderConfig()
    let first = true
    for await (const p of new EncodedPacketSink(at).packets()) {
      await src.add(p, first && config ? { decoderConfig: config } : undefined)
      first = false
    }
    await out.finalize()
  }
  const feedAudio = async () => {
    const out = fragmentedOutput(aq, result.audioFragments)
    const src = new AudioSampleSource({ codec: 'flac' })
    out.addAudioTrack(src)
    await out.start()
    for await (const s of new AudioSampleSink(at).samples()) {
      if (Number.isNaN(result.firstAudioSampleT)) result.firstAudioSampleT = s.timestamp
      await src.add(s)
      s.close()
    }
    await out.finalize()
  }
  try {
    await Promise.all([feedVideo(), audioMode === 'copy' ? copyAudio() : feedAudio()])
    await Promise.all([vq.done(), aq.done()])
    ms.endOfStream()
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e)
  }
  result.feedMs = performance.now() - t0 - result.setupMs
  result.videoBytes = vq.bytes
  result.audioBytes = aq.bytes
  const sbs = ms.sourceBuffers
  result.bufferedVideo = sbs[0] ? ranges(sbs[0].buffered) : ''
  result.bufferedAudio = sbs[1] ? ranges(sbs[1].buffered) : ''
  return result
}

;(window as unknown as { a3: { load: typeof load; measureSync: typeof measureSync } }).a3 = { load, measureSync }
document.body.dataset.ready = '1'
