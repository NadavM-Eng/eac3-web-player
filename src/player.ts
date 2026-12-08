// The player: one Mediabunny reader over the file, the picture copied into a video SourceBuffer, the sound copied
// (codecs the browser decodes) or decoded and re-encoded as FLAC (AC-3 / E-AC-3 and others it cannot) into an audio
// SourceBuffer, both on the page's own <video>, so the browser keeps them in sync. Feeding follows the playhead in
// byte-sized windows; a seek or a stall outside what is buffered restarts both feeders there.
import {
  ALL_FORMATS,
  BlobSource,
  AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  canDecodeAudio,
  canEncodeAudio,
  type AudioCodec,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  type InputAudioTrack,
  type InputVideoTrack,
} from 'mediabunny'
import { defaultLayout, parseAc3Layout, type Speaker } from './audio/ac3Header.js'
import { downmix, remap, targetChannels, type MixLevels } from './audio/downmix.js'
import { Retimer } from './audio/retime.js'
import { fragmentedOutput } from './fragmented.js'
import { HttpError, httpSource, ServerSetupError } from './source/httpSource.js'
import { detectNativeAc3 } from './nativeProbe.js'
import { flacInMediaSource, mediaSourceType, wasmSimdSupported } from './support.js'
import { BufferError, QuotaError, TrackBuffer } from './mse/trackBuffer.js'
import { aheadSeconds, audioMayLead, DEFAULT_BUDGETS, mayFeed, seekNeedsRestart, videoAheadSeconds, type WindowBudget } from './mse/window.js'
import type { AudioTrackInfo, Eac3ErrorKind, Eac3PlayerOptions, PlayerState, PlayerStats, VideoTrackInfo } from './types.js'

const LOCKSTEP_LEAD = 2
/**
 * The read cache must hold several of Mediabunny's 8 MiB network prefetch chunks, or the picture and sound readers
 * push each other's data out and bytes are fetched again (measured: 2.3x with 8 MiB, 2.0x with 16 MiB; 1.00x from
 * 32 MiB on a 110 MB film).
 */
const MIN_CACHE_BYTES = 32 * 2 ** 20
const SOFTWARE_CODECS = new Set(['ac3', 'eac3'])
/** decode errors tolerated in a row (each replaced by silence) before the sound fails for good */
const MAX_DECODE_ERRORS = 5

interface ManagedMediaSourceLike extends MediaSource {
  readonly streaming?: boolean
}
type MediaSourceCtor = { new (): ManagedMediaSourceLike; isTypeSupported(type: string): boolean }

const mediaSourceCtor = mediaSourceType as () => { ctor: MediaSourceCtor; managed: boolean } | null

let codecsReady: Promise<void> | null = null
/**
 * Registers the AC-3 / E-AC-3 decoder and, where the browser has none, the FLAC encoder, when a sound track is about to
 * be decoded here. (The native-decode check, for films with AC-3 / E-AC-3 sound and `nativeAc3: 'auto'`, loads the
 * same package once to encode its test tones.)
 */
function ensureCodecs(): Promise<void> {
  codecsReady ??= (async () => {
    ;(await import('@mediabunny/ac3')).registerAc3Decoder()
    if (!(await canEncodeAudio('flac'))) (await import('@mediabunny/flac-encoder')).registerFlacEncoder()
  })().catch((e: unknown) => {
    // a failed download of a codec chunk must not poison the page: the next player or retry() tries again
    codecsReady = null
    throw new Eac3PlayerError('network', `could not load the decoder: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
  })
  return codecsReady
}

const abortError = () => new DOMException('aborted', 'AbortError')
const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError'

export class Eac3PlayerError extends Error {
  readonly kind: Eac3ErrorKind
  constructor(kind: Eac3ErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'Eac3PlayerError'
    this.kind = kind
  }
}

/**
 * The kind of a failure. Read and setup errors come from our own reader (also when Mediabunny wraps them as a
 * `cause`); anything not recognised is `fallback` (a decoding failure while feeding, a damaged file while opening).
 */
function classify(e: unknown, fallback: Eac3ErrorKind = 'decode'): Eac3PlayerError {
  if (e instanceof Eac3PlayerError) return e
  const inner = e instanceof Error && e.cause != null && e.cause !== e ? classify(e.cause, fallback) : null
  if (inner && inner.kind !== fallback) return inner
  if (e instanceof QuotaError) return new Eac3PlayerError('quota', e.message, { cause: e })
  if (e instanceof BufferError) return new Eac3PlayerError('media', e.message, { cause: e })
  if (e instanceof ServerSetupError) return new Eac3PlayerError('server', e.message, { cause: e })
  if (e instanceof HttpError) return new Eac3PlayerError('network', e.message, { cause: e })
  // a local file moved or removed while playing
  if (e instanceof DOMException && e.name === 'NotReadableError') return new Eac3PlayerError('demux', `the file can no longer be read: ${e.message}`, { cause: e })
  if (e instanceof DOMException && e.name === 'InvalidStateError') return new Eac3PlayerError('media', e.message, { cause: e })
  return new Eac3PlayerError(fallback, e instanceof Error ? e.message : String(e), { cause: e })
}

interface TrackPlan {
  input: InputAudioTrack
  info: AudioTrackInfo
  speakers: Speaker[]
  mix: MixLevels
}

/**
 * Events: `statechange`; `trackschange`; `error` (a CustomEvent whose `detail` is an Eac3PlayerError; the player is
 * then in state 'error' and can be restarted with retry()); `feed` (diagnostics: the feeders started over, `detail`
 * { from }).
 */
export class Eac3Player extends EventTarget {
  readonly video: HTMLVideoElement
  /** the film: an http(s) URL (read with range requests) or a local file / Blob */
  readonly source: string | Blob
  /** Resolves when the file is open and feeding has started; rejects with an Eac3PlayerError. */
  readonly ready: Promise<void>

  private readonly options: Eac3PlayerOptions
  private _state: PlayerState = 'opening'
  private _audioTrack = 0
  private plans: TrackPlan[] = []
  private _videoTrack: VideoTrackInfo | null = null
  private input: Input | null = null
  private vt: InputVideoTrack | null = null
  private ms: ManagedMediaSourceLike | null = null
  private managed = false
  /** the element's disableRemotePlayback before a managed media source needed it on, given back at destroy() */
  private remotePlaybackBefore: boolean | null = null
  private objectUrl: string | null = null
  private vbuf: TrackBuffer | null = null
  private abuf: TrackBuffer | null = null
  private audioMime = ''
  private runAbort: AbortController | null = null
  private audioAbort: AbortController | null = null
  private runFrom = 0
  private videoPos: number | null = null
  private audioPos: number | null = null
  private videoDone = false
  private audioDone = false
  private deviceChannels = 2
  private stallTimer: ReturnType<typeof setInterval> | null = null
  /** feeder restarts (seeks outside the buffer, stalls) since opening */
  private restarts = -1
  /** where the current run began reading each track, and the start of the last fragment it sent (seek/stall rule) */
  private videoRunStart = 0
  private audioRunStart = 0
  private videoSent: number | null = null
  private audioSent: number | null = null
  private videoMime = ''
  private lastError: Eac3PlayerError | null = null
  /** bytes that arrived over the network (a URL source) */
  private bytesRead = 0
  /** aborted by destroy(): ends every wait of opening */
  private readonly life = new AbortController()
  private readonly onSeeking = () => this.handleSeeking()
  /** While the element is stalled, the seek rule runs again every 700 ms (one 'waiting' event is not enough). */
  private readonly onWaiting = () => {
    if (this.stallTimer) return
    this.stallTimer = setInterval(() => {
      if (this._state !== 'ready' || this.video.readyState >= 3 || this.video.paused) {
        if (this.stallTimer) clearInterval(this.stallTimer)
        this.stallTimer = null
        return
      }
      this.handleSeeking()
    }, 700)
  }
  private readonly onMediaError = () => {
    if (this.video.src === this.objectUrl) this.fatal(new Eac3PlayerError('media', this.video.error?.message || `media error ${this.video.error?.code ?? ''}`, { cause: this.video.error }))
  }

  constructor(video: HTMLVideoElement, source: string | Blob, options: Eac3PlayerOptions = {}) {
    super()
    this.video = video
    this.source = source
    this.options = options
    this._audioTrack = options.audioTrack ?? 0
    this.ready = this.open()
    this.ready.catch(() => undefined)
  }

  get state(): PlayerState {
    return this._state
  }
  /** The file's audio tracks and how each is played. */
  get audioTracks(): readonly AudioTrackInfo[] {
    return this.plans.map((p) => p.info)
  }
  /** Index (among `audioTracks`) of the track playing. */
  get audioTrack(): number {
    return this._audioTrack
  }
  get videoTrack(): VideoTrackInfo | null {
    return this._videoTrack
  }

  /** Diagnostics for a host's debug view: what is buffered, how fast each track streams, how often feeding restarted. */
  stats(): PlayerStats {
    const ranges = (b: TrackBuffer | null) => b?.ranges() ?? []
    const t = this.video.currentTime
    return {
      state: this._state,
      videoBuffered: ranges(this.vbuf),
      audioBuffered: ranges(this.abuf),
      videoAhead: Math.max(0, (this.vbuf?.bufferedEnd(t) ?? t) - t),
      audioAhead: this.abuf ? Math.max(0, (this.abuf.bufferedEnd(t) ?? t) - t) : null,
      videoBytesPerSecond: this.vbuf?.rate.value ?? null,
      audioBytesPerSecond: this.abuf?.rate.value ?? null,
      restarts: this.restarts,
      bytesRead: typeof this.source === 'string' ? this.bytesRead : null,
      lastError: this.lastError ? { kind: this.lastError.kind, message: this.lastError.message } : null,
    }
  }

  private setState(s: PlayerState) {
    if (this._state === s) return
    this._state = s
    this.dispatchEvent(new Event('statechange'))
  }

  /** The first fatal error stops all feeding, puts the player in state 'error' and is reported once. */
  private fatal(err: Eac3PlayerError) {
    if (this._state === 'error' || this._state === 'destroyed') return
    this.lastError = err
    this.runAbort?.abort()
    this.audioAbort?.abort()
    this.setState('error')
    this.dispatchEvent(new CustomEvent('error', { detail: err }))
  }

  private budget(kind: 'video' | 'audio'): WindowBudget {
    return { ...DEFAULT_BUDGETS[kind], ...this.options.budgets?.[kind] }
  }

  private alive() {
    if (this._state === 'destroyed') throw abortError()
  }

  private async open() {
    // let the caller attach listeners before anything can be reported
    await Promise.resolve()
    try {
      await this.openInner()
      this.alive()
      this.setState('ready')
    } catch (e) {
      if (isAbort(e) || this._state === 'destroyed') throw abortError()
      const err = classify(e, 'demux')
      this.fatal(err)
      throw err
    }
  }

  private async openInner() {
    const msInfo = mediaSourceCtor()
    if (!msInfo) throw new Eac3PlayerError('unsupported', 'this browser has no Media Source Extensions')
    const retries = this.options.networkRetries ?? 5
    this.input = new Input({
      formats: ALL_FORMATS,
      source:
        typeof this.source === 'string'
          ? httpSource(this.source, {
              requestInit: this.options.requestInit,
              retries,
              cacheBytes: Math.max(MIN_CACHE_BYTES, this.options.cacheBytes ?? MIN_CACHE_BYTES),
              onBytes: (n) => (this.bytesRead += n),
            })
          : new BlobSource(this.source),
    })
    let vt: InputVideoTrack | null
    let audio: InputAudioTrack[]
    try {
      vt = await this.input.getPrimaryVideoTrack()
      audio = await this.input.getAudioTracks()
    } catch (e) {
      // reading failed (network, or the server's setup) or the file is not understood
      const c = classify(e)
      throw c.kind === 'network' || c.kind === 'server' ? c : new Eac3PlayerError('demux', e instanceof Error ? e.message : String(e))
    }
    this.alive()
    if (!vt) throw new Eac3PlayerError('demux', 'the file has no video track')
    this.vt = vt
    const videoMime = `video/mp4; codecs="${await vt.getCodecParameterString()}"`
    if (!msInfo.ctor.isTypeSupported(videoMime)) throw new Eac3PlayerError('video-codec', `the browser cannot play the picture (${videoMime})`)
    this._videoTrack = { codec: vt.codec ?? 'unknown', width: vt.displayWidth, height: vt.displayHeight, mime: videoMime }
    this.deviceChannels = this.options.maxChannels ?? (await deviceChannelCount())
    this.plans = await Promise.all(audio.map((t, index) => this.plan(t, index, msInfo.ctor)))
    this.alive()
    if (this.options.audioTrack == null) {
      const firstPlayable = this.plans.findIndex((p) => p.info.path !== 'unsupported')
      this._audioTrack = Math.max(0, firstPlayable)
    }
    this.dispatchEvent(new Event('trackschange'))
    const chosen = this.plans[this._audioTrack]
    if (this.plans.length && (!chosen || chosen.info.path === 'unsupported')) throw new Eac3PlayerError('audio-codec', 'the browser cannot play this audio track, not even decoded in software')
    this.videoMime = videoMime
    await this.openMedia(Math.max(0, this.options.startTime ?? 0))
  }

  /** Creates the MediaSource on the element, its buffers, and starts feeding at `startTime`. */
  private async openMedia(startTime: number) {
    const msInfo = mediaSourceCtor()!
    const chosen = this.plans[this._audioTrack]
    const videoMime = this.videoMime
    const duration = await this.input!.computeDuration()
    this.alive()
    this.detachMedia()
    const ms = new msInfo.ctor()
    this.ms = ms
    this.managed = msInfo.managed
    if (this.managed) {
      this.remotePlaybackBefore ??= this.video.disableRemotePlayback
      this.video.disableRemotePlayback = true
    }
    this.objectUrl = URL.createObjectURL(ms)
    this.video.addEventListener('seeking', this.onSeeking)
    this.video.addEventListener('waiting', this.onWaiting)
    this.video.addEventListener('error', this.onMediaError)
    this.video.src = this.objectUrl
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => finish(abortError())
      const onError = () => finish(new Eac3PlayerError('media', this.video.error?.message || 'the element failed before the media source opened'))
      const finish = (err?: unknown) => {
        this.life.signal.removeEventListener('abort', onAbort)
        this.video.removeEventListener('error', onError)
        if (err) reject(err)
        else resolve()
      }
      ms.addEventListener('sourceopen', () => finish(), { once: true })
      this.life.signal.addEventListener('abort', onAbort, { once: true })
      this.video.addEventListener('error', onError, { once: true })
    })
    this.alive()
    if (Number.isFinite(duration) && duration > 0) ms.duration = duration
    this.vbuf = new TrackBuffer(ms.addSourceBuffer(videoMime), this.budget('video'), this.video)
    if (chosen) {
      this.audioMime = chosen.info.mime
      this.abuf = new TrackBuffer(ms.addSourceBuffer(chosen.info.mime), this.budget('audio'), this.video)
    }
    if (this.managed) for (const b of [this.vbuf, this.abuf]) b?.sb.addEventListener('bufferedchange', this.onSeeking)
    // the element starts where the feeders start (a resume point): without this the playhead waits at 0 in a gap
    if (startTime > 0) this.video.currentTime = startTime
    this.start(startTime)
  }

  private async plan(t: InputAudioTrack, index: number, ctor: MediaSourceCtor): Promise<TrackPlan> {
    const codec = t.codec ?? 'unknown'
    const copyMime = `audio/mp4; codecs="${(await t.getCodecParameterString()) ?? codec}"`
    const channels = t.numberOfChannels
    let speakers = defaultLayout(channels)
    let mix: MixLevels = { centre: Math.SQRT1_2, surround: Math.SQRT1_2 }
    if (SOFTWARE_CODECS.has(codec)) {
      const first = await new EncodedPacketSink(t).getFirstPacket().catch(() => null)
      const layout = first ? parseAc3Layout(first.data) : null
      if (layout && layout.speakers.length === channels) {
        speakers = layout.speakers
        mix = { centre: layout.centreMix, surround: layout.surroundMix }
      }
    }
    const nativeOpt = this.options.nativeAc3 ?? 'auto'
    const native = !SOFTWARE_CODECS.has(codec) || nativeOpt === true || (nativeOpt === 'auto' && (await detectNativeAc3(codec as 'ac3' | 'eac3')))
    let path: AudioTrackInfo['path'] = 'unsupported'
    let mime = copyMime
    if (native && ctor.isTypeSupported(copyMime)) path = 'copy'
    // decoded here only where the result can play: FLAC through the media source, and WebAssembly SIMD for the decoder
    else if (flacInMediaSource() && (SOFTWARE_CODECS.has(codec) ? wasmSimdSupported() : await canDecodeAudio(codec as AudioCodec).catch(() => false))) {
      path = 'flac'
      mime = ctor.isTypeSupported('audio/mp4; codecs="flac"') ? 'audio/mp4; codecs="flac"' : 'audio/mp4; codecs="fLaC"'
    }
    const outputChannels = path === 'flac' ? targetChannels(channels, this.deviceChannels) : channels
    return { input: t, speakers, mix, info: { index, codec, channels, outputChannels, language: t.languageCode, name: t.name, path, mime } }
  }

  // ------------------------------------------------------------------ feeding

  private start(from: number) {
    this.runAbort?.abort()
    this.audioAbort?.abort()
    const run = new AbortController()
    this.runAbort = run
    this.runFrom = from
    // a track that is still buffered at `from` resumes where its buffered range ends, instead of reading it again
    const videoFrom = Math.max(from, this.vbuf?.bufferedEnd(from) ?? from)
    // removals still queued (a track switch) make the audio buffer's ranges stale: then read from `from`
    const audioFrom = this.abuf ? (this.abuf.pendingChanges > 0 ? from : Math.max(from, this.abuf.bufferedEnd(from) ?? from)) : from
    this.videoPos = videoFrom
    this.videoDone = false
    this.audioPos = this.abuf ? audioFrom : null
    this.audioDone = !this.abuf
    this.videoRunStart = videoFrom
    this.videoSent = null
    this.restarts++
    this.dispatchEvent(new CustomEvent('feed', { detail: { from, videoFrom, audioFrom } }))
    void this.feedVideo(videoFrom, run.signal).catch((e) => this.feederFailed(e, run.signal))
    if (this.abuf) this.startAudio(audioFrom, run.signal)
  }

  private startAudio(from: number, runSignal: AbortSignal) {
    this.audioAbort?.abort()
    this.audioRunStart = from
    this.audioSent = null
    const ac = new AbortController()
    this.audioAbort = ac
    // removed again when this feeder is replaced (a track switch), so switches do not pile listeners on the run
    runSignal.addEventListener('abort', () => ac.abort(), { once: true, signal: ac.signal })
    this.audioPos = from
    this.audioDone = false
    const plan = this.plans[this._audioTrack]!
    const feed = plan.info.path === 'copy' ? this.feedAudioCopy(plan, from, ac.signal) : this.feedAudioFlac(plan, from, ac.signal)
    void feed.catch((e) => this.feederFailed(e, ac.signal))
  }

  private feederFailed(e: unknown, signal: AbortSignal) {
    if (signal.aborted || isAbort(e) || this._state === 'destroyed') return
    this.fatal(classify(e))
  }

  /** Waits until `ready()`, re-checking on the element's events and every 250 ms; rejects when aborted. */
  private waitUntil(ready: () => boolean, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortError())
    if (ready()) return Promise.resolve()
    const video = this.video
    return new Promise((resolve, reject) => {
      const events = ['timeupdate', 'seeking', 'playing', 'progress'] as const
      const check = () => {
        if (signal.aborted) finish(abortError())
        else if (ready()) finish()
      }
      const timer = setInterval(check, 250)
      const finish = (err?: unknown) => {
        clearInterval(timer)
        for (const e of events) video.removeEventListener(e, check)
        signal.removeEventListener('abort', check)
        if (err) reject(err)
        else resolve()
      }
      for (const e of events) video.addEventListener(e, check)
      signal.addEventListener('abort', check)
    })
  }

  /**
   * How far the picture is secured: the video reader's position, or the end of the video already buffered at the
   * playhead when that is further (then the video reader is not reading and the sound may read on alone).
   */
  private videoFrontier(): number | null {
    if (this.videoDone) return null
    const buffered = this.vbuf?.bufferedEnd(this.video.currentTime) ?? null
    if (this.videoPos == null) return buffered
    return buffered == null ? this.videoPos : Math.max(this.videoPos, buffered)
  }

  private canFeed(t: number, buf: TrackBuffer, budget: WindowBudget) {
    if (this.managed && this.ms?.streaming === false) return false
    const playhead = this.video.currentTime
    let ahead = aheadSeconds(budget, buf.rate.value, buf.scale)
    // the picture keeps no more seconds ahead than the sound, so both readers read the same part of the file
    if (buf === this.vbuf && this.abuf && !this.audioDone) ahead = videoAheadSeconds(ahead, aheadSeconds(this.budget('audio'), this.abuf.rate.value, this.abuf.scale))
    // fragments handed over but not yet appended count as buffered: on a fast link the append queue holds up to
    // 30 s of picture, and the reader would run that far past the window (and the sound reader)
    const end = buf.bufferedEnd(playhead)
    const sent = buf === this.vbuf ? this.videoSent : this.audioSent
    return mayFeed({
      t,
      playhead,
      bufferedEnd: end == null || sent == null ? end : Math.max(end, sent),
      ahead,
      runFrom: this.runFrom,
      queued: buf.queued,
      queueLimit: budget.queueBytes,
    })
  }

  private sinkFor(buf: TrackBuffer, track: 'video' | 'audio', signal: AbortSignal) {
    let lastStart: number | null = null
    let lastBytes = 0
    const tap = this.options.onSegment
    const current = () => !signal.aborted
    return {
      init: (d: Uint8Array) => {
        if (signal.aborted) return
        tap?.(track, d, null)
        void buf.append(d, null, current).catch((e) => this.feederFailed(e, signal))
      },
      fragment: (d: Uint8Array, start: number) => {
        if (signal.aborted) return
        tap?.(track, d, start)
        // the byte rate is counted per fragment once the next one's start tells its duration
        const seconds = lastStart == null ? 0 : start - lastStart
        if (seconds > 0) buf.rate.add(lastBytes, seconds)
        lastStart = start
        lastBytes = d.length
        if (track === 'video') this.videoSent = start
        else this.audioSent = start
        void buf.append(d, start, current).catch((e) => this.feederFailed(e, signal))
      },
    }
  }

  private async feedVideo(from: number, signal: AbortSignal) {
    const vt = this.vt!
    const buf = this.vbuf!
    const budget = this.budget('video')
    const out = fragmentedOutput(this.sinkFor(buf, 'video', signal))
    signal.addEventListener('abort', () => void out.cancel().catch(() => undefined), { once: true })
    const src = new EncodedVideoPacketSource(vt.codec!)
    out.addVideoTrack(src)
    await out.start()
    const sink = new EncodedPacketSink(vt)
    const first = (await sink.getKeyPacket(from)) ?? (await sink.getFirstPacket())
    const config = await vt.getDecoderConfig()
    let meta = config ? { decoderConfig: config } : undefined
    if (first) {
      for await (const p of sink.packets(first)) {
        if (signal.aborted) return
        // the video feeder never waits for the audio reader (a fragment must be able to close at its next key
        // frame); only its window is as short as the sound's (videoAheadSeconds)
        await this.waitUntil(() => this.canFeed(p.timestamp, buf, budget), signal)
        await src.add(p, meta)
        meta = undefined
        this.videoPos = p.timestamp
      }
    }
    if (signal.aborted) return
    await out.finalize()
    if (signal.aborted) return
    this.videoDone = true
    this.videoPos = null
    this.maybeEnd()
  }

  private async feedAudioCopy(plan: TrackPlan, from: number, signal: AbortSignal) {
    const at = plan.input
    const buf = this.abuf!
    const budget = this.budget('audio')
    const out = fragmentedOutput(this.sinkFor(buf, 'audio', signal))
    signal.addEventListener('abort', () => void out.cancel().catch(() => undefined), { once: true })
    const src = new EncodedAudioPacketSource(at.codec!)
    out.addAudioTrack(src)
    await out.start()
    const sink = new EncodedPacketSink(at)
    const first = (await sink.getPacket(from)) ?? (await sink.getFirstPacket())
    const config = await at.getDecoderConfig()
    let meta = config ? { decoderConfig: config } : undefined
    const retimer = new Retimer(at.codec ?? '', at.sampleRate)
    if (first) {
      for await (const p of sink.packets(first)) {
        if (signal.aborted) return
        await this.waitUntil(() => audioMayLead(p.timestamp, this.videoFrontier(), LOCKSTEP_LEAD) && this.canFeed(p.timestamp, buf, budget), signal)
        const { timestamp, duration } = retimer.map(p.timestamp, p.duration)
        await src.add(p.clone({ timestamp, duration }), meta)
        meta = undefined
        this.audioPos = p.timestamp
      }
    }
    if (signal.aborted) return
    await out.finalize()
    if (signal.aborted) return
    this.audioDone = true
    this.audioPos = null
    this.maybeEnd()
  }

  private async feedAudioFlac(plan: TrackPlan, from: number, signal: AbortSignal) {
    const at = plan.input
    const buf = this.abuf!
    const budget = this.budget('audio')
    const out = fragmentedOutput(this.sinkFor(buf, 'audio', signal))
    signal.addEventListener('abort', () => void out.cancel().catch(() => undefined), { once: true })
    const src = new AudioSampleSource({ codec: 'flac' })
    out.addAudioTrack(src)
    await out.start()
    const target = plan.info.outputChannels
    const rate = at.sampleRate
    const outSpeakers = target === plan.info.channels ? plan.speakers : defaultLayout(target)
    await ensureCodecs()
    if (signal.aborted) return
    let expected: number | null = null
    let resumeAt = from
    let errors = 0
    const silence = async (fromT: number, toT: number) => {
      // fills a hole in the source (a gap, or a frame that failed to decode): MSE stalls at a gap in a track
      for (let t = fromT; toT - t > 0.0005; ) {
        const frames = Math.round(Math.min(toT - t, 1) * rate)
        if (frames <= 0) break
        const quiet = new AudioSample({ data: new Float32Array(frames * target), format: 'f32-planar', numberOfChannels: target, sampleRate: rate, timestamp: t })
        try {
          await src.add(quiet)
        } finally {
          quiet.close()
        }
        t += frames / rate
      }
    }
    for (;;) {
      try {
        for await (const s of new AudioSampleSink(at).samples(resumeAt)) {
          try {
            if (signal.aborted) return
            await this.waitUntil(() => audioMayLead(s.timestamp, this.videoFrontier(), LOCKSTEP_LEAD) && this.canFeed(s.timestamp, buf, budget), signal)
            // a hole before this sample (at the start, a source gap, after a damaged frame): silence, so MSE has no gap
            const holeFrom = expected ?? from
            if (s.timestamp - holeFrom > 0.002) await silence(holeFrom, s.timestamp)
            // a sample that starts before what is already there: drop its overlapping head (the encoder counts
            // samples, so an overlap would shift all later sound)
            let sample = s
            if (expected != null && s.timestamp < expected - 0.0005) {
              const drop = Math.round((expected - s.timestamp) * rate)
              if (drop >= s.numberOfFrames) continue
              sample = s.trim(drop)
            }
            // every sample made here is closed once the encoder has it (Mediabunny warns about any it collects)
            const output = toOutput(sample, plan, target, outSpeakers)
            try {
              await src.add(output)
            } finally {
              if (output !== sample) output.close()
              if (sample !== s) sample.close()
            }
            expected = sample.timestamp + sample.duration
            this.audioPos = s.timestamp
            errors = 0
          } finally {
            s.close()
          }
        }
        break
      } catch (e) {
        // only a frame that cannot be decoded becomes silence; a failed read or a broken buffer stops the feeder
        if (signal.aborted || isAbort(e) || classify(e).kind !== 'decode') throw e
        // a frame that cannot be decoded: silence for it, then go on just after it
        if (++errors > MAX_DECODE_ERRORS) throw e
        const gapFrom = expected ?? resumeAt
        resumeAt = gapFrom + 0.05
        await silence(gapFrom, resumeAt)
        expected = resumeAt
      }
    }
    if (signal.aborted) return
    await out.finalize()
    if (signal.aborted) return
    this.audioDone = true
    this.audioPos = null
    this.maybeEnd()
  }

  private maybeEnd() {
    if (!this.videoDone || !this.audioDone || !this.ms) return
    const ms = this.ms
    const run = this.runAbort
    const tryEnd = () => {
      if (run !== this.runAbort || run?.signal.aborted || ms.readyState !== 'open') return
      const busy = Array.from(ms.sourceBuffers).find((b) => b.updating)
      if (busy) {
        busy.addEventListener('updateend', tryEnd, { once: true })
        return
      }
      try {
        ms.endOfStream()
      } catch {
        // a buffer started updating in between: try again when it is done
        setTimeout(tryEnd, 100)
      }
    }
    void Promise.all([this.vbuf?.idle(), this.abuf?.idle()]).then(tryEnd)
  }

  // ------------------------------------------------------------------ seeking, stalls and tracks

  private handleSeeking() {
    if (this._state !== 'ready' || !this.vbuf) return
    const t = this.video.currentTime
    const tracks = [{ bufferedEnd: this.vbuf.bufferedEnd(t), position: this.videoDone ? null : this.videoPos, runStart: this.videoRunStart, sent: this.videoSent }]
    if (this.abuf) {
      // ranges that a queued removal is about to take away do not count
      const end = this.abuf.pendingChanges > 0 ? null : this.abuf.bufferedEnd(t)
      tracks.push({ bufferedEnd: end, position: this.audioDone ? null : this.audioPos, runStart: this.audioRunStart, sent: this.audioSent })
    }
    if (seekNeedsRestart(t, this.runFrom, tracks, this.ms?.duration ?? Number.POSITIVE_INFINITY)) this.start(t)
  }

  /**
   * Switches to another audio track (an index into `audioTracks`) while the picture keeps playing. Calls are applied
   * in order; the buffer operations are queued at once, so a seek during a switch starts the new track's feeder after
   * them.
   */
  setAudioTrack(index: number): Promise<void> {
    const plan = this.plans[index]
    if (this._state !== 'ready') return Promise.reject(new DOMException(`cannot switch tracks in state ${this._state}`, 'InvalidStateError'))
    if (!plan || plan.info.path === 'unsupported') return Promise.reject(new Eac3PlayerError('audio-codec', 'the browser cannot play this audio track'))
    if (index === this._audioTrack || !this.abuf || !this.runAbort) return Promise.resolve()
    this.audioAbort?.abort()
    this._audioTrack = index
    // a moment ahead of the playhead, so the old sound plays until the new one is there and nothing stalls; never past
    // the end of the old sound (that would leave a hole)
    const now = this.video.currentTime
    const oldEnd = this.abuf.bufferedEnd(now)
    const from = oldEnd == null ? now : Math.min(now + 0.5, oldEnd)
    // queued at once, in this order, so a seek during the switch starts the new feeder after them
    const ops = [this.abuf.removeFrom(from), this.abuf.removeBefore(now - 0.25)]
    // (the second: nothing of the old language behind the playhead, where a seek back would find it)
    if (plan.info.mime !== this.audioMime) {
      this.audioMime = plan.info.mime
      ops.push(this.abuf.changeType(plan.info.mime))
    } else this.abuf.rate.reset()
    this.startAudio(from, this.runAbort.signal)
    this.dispatchEvent(new Event('trackschange'))
    const run = this.runAbort.signal
    return Promise.all(ops).then(
      () => undefined,
      (e: unknown) => {
        // a removal that failed because the player was destroyed or rebuilt meanwhile is no longer a failure
        if (run.aborted || this._state !== 'ready') return undefined
        const err = classify(e, 'media')
        this.fatal(err)
        throw err
      },
    )
  }

  /**
   * After an error: starts again from the playhead. A feeding error restarts the feeders; a media error (the element's
   * decoder failed) or a failure while opening builds the media source anew. Resolves when playback can go on (at once
   * when the player is not in 'error'); rejects with the new Eac3PlayerError if it fails again (the player is then
   * back in 'error' and an `error` event says the same), or with an AbortError when destroy() comes first.
   */
  async retry(): Promise<void> {
    if (this._state !== 'error') return
    const err = this.lastError
    this.lastError = null
    // feeders can simply restart when the media source is whole (both buffers made, no element error)
    const whole = !!this.vbuf && !(this.audioMime && !this.abuf) && !this.video.error && this.ms?.readyState === 'open'
    if (whole && err?.kind !== 'media') {
      this.setState('ready')
      this.start(this.video.currentTime)
      return
    }
    this.setState('opening')
    // a rebuild resets the element (load()): keep its speed and whether it was playing
    const wasPlaying = !this.video.paused
    const rate = this.video.playbackRate
    try {
      if (this.input && this.videoMime) await this.openMedia(this.video.currentTime || Math.max(0, this.options.startTime ?? 0))
      else {
        this.input?.dispose()
        this.input = null
        await this.openInner()
      }
      this.video.playbackRate = rate
      if (wasPlaying) void this.video.play().catch(() => undefined)
      this.alive()
      this.setState('ready')
    } catch (e) {
      if (isAbort(e) || (this._state as PlayerState) === 'destroyed') throw abortError()
      const failed = classify(e, 'demux')
      this.fatal(failed)
      throw failed
    }
  }

  /** Takes this player's media source off the element (before a rebuild or at destroy). */
  private detachMedia() {
    this.runAbort?.abort()
    this.audioAbort?.abort()
    this.video.removeEventListener('seeking', this.onSeeking)
    this.video.removeEventListener('waiting', this.onWaiting)
    this.video.removeEventListener('error', this.onMediaError)
    for (const b of [this.vbuf, this.abuf]) b?.sb.removeEventListener('bufferedchange', this.onSeeking)
    if (this.stallTimer) clearInterval(this.stallTimer)
    this.stallTimer = null
    if (this.objectUrl && this.video.src === this.objectUrl) {
      this.video.removeAttribute('src')
      this.video.load()
    }
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl)
    this.objectUrl = null
    this.vbuf = null
    this.abuf = null
    this.ms = null
  }

  /** Stops feeding, releases the file and, if the element still shows this player, leaves it empty for reuse. */
  destroy() {
    if (this._state === 'destroyed') return
    this.setState('destroyed')
    this.life.abort()
    this.detachMedia()
    this.input?.dispose()
    if (this.remotePlaybackBefore != null) this.video.disableRemotePlayback = this.remotePlaybackBefore
  }
}

/**
 * A decoded sample in the output layout: `target` channels, always the same (the encoder takes one layout per
 * stream, and a broadcast can switch from 5.1 to 2.0 mid-way). Passed through when it already is.
 */
function toOutput(s: AudioSample, plan: TrackPlan, target: number, outSpeakers: Speaker[]): AudioSample {
  const n = s.numberOfChannels
  const speakers = n === plan.info.channels ? plan.speakers : defaultLayout(n)
  if (n === target && speakers.every((sp, i) => sp === outSpeakers[i])) return s
  const planes: Float32Array[] = []
  for (let c = 0; c < n; c++) {
    const p = new Float32Array(s.numberOfFrames)
    s.copyTo(p, { planeIndex: c, format: 'f32-planar' })
    planes.push(p)
  }
  const mixed = n > target ? downmix(planes, speakers, target, plan.mix) : remap(planes, speakers, outSpeakers)
  const data = new Float32Array(s.numberOfFrames * mixed.length)
  mixed.forEach((p, i) => data.set(p, i * s.numberOfFrames))
  return new AudioSample({ data, format: 'f32-planar', numberOfChannels: mixed.length, sampleRate: s.sampleRate, timestamp: s.timestamp })
}

let deviceChannels: Promise<number> | null = null
/** Channels of the default output device (2 when unknown); asked once per page. */
function deviceChannelCount(): Promise<number> {
  deviceChannels ??= askDeviceChannels()
  return deviceChannels
}
async function askDeviceChannels(): Promise<number> {
  try {
    const ctx = new AudioContext()
    const n = ctx.destination.maxChannelCount || 2
    await ctx.close()
    return n
  } catch {
    return 2
  }
}

/** What this browser offers the library, including whether it decodes AC-3 / E-AC-3 itself (proven by a real decode). */
export async function probeSupport(): Promise<{ mse: boolean; managedMediaSource: boolean; wasmSimd: boolean; flacInMse: boolean; nativeAc3: boolean; nativeEac3: boolean }> {
  const ms = mediaSourceCtor()
  return {
    mse: !!ms,
    managedMediaSource: !!ms?.managed,
    wasmSimd: wasmSimdSupported(),
    flacInMse: flacInMediaSource(),
    nativeAc3: await detectNativeAc3('ac3'),
    nativeEac3: await detectNativeAc3('eac3'),
  }
}
