// Public types of the library: options, track descriptions and error kinds.
import type { WindowBudget } from './mse/window.js'

export type Eac3ErrorKind =
  /** no Media Source Extensions (or managed media source) in this browser */
  | 'unsupported'
  /** the browser cannot play the picture's codec through MSE (e.g. HEVC in Firefox) */
  | 'video-codec'
  /** the chosen audio track can be neither copied nor decoded */
  | 'audio-codec'
  /** the file could not be read or understood */
  | 'demux'
  /** the network failed after the retries */
  | 'network'
  /** decoding or re-encoding the sound failed */
  | 'decode'
  /** the browser kept refusing data (buffer quota) */
  | 'quota'
  /** the media element itself reported an error */
  | 'media'
  /** the server's setup prevents playback: ranges ignored, Content-Range hidden from this page, file changed */
  | 'server'

export interface Eac3PlayerOptions {
  /** index among the file's audio tracks (default: the first track that is not 'unsupported') */
  audioTrack?: number
  /** where to start, in seconds (default 0) */
  startTime?: number
  /** passed to every range request (headers such as authorization); no signal */
  requestInit?: Omit<RequestInit, 'signal'>
  /** most channels to output; default: the output device's channel count */
  maxChannels?: number
  /** the browser decodes AC-3 / E-AC-3 itself: true / false, or 'auto' (default) to find out with a real decode */
  nativeAc3?: boolean | 'auto'
  /** read cache of the reader, bytes (default and minimum 32 MiB: less makes the two readers fetch bytes twice) */
  cacheBytes?: number
  /** how many times a failed range request is retried before an error (default 5) */
  networkRetries?: number
  /** diagnostics: called with every init segment (start = null) and fragment (its start, may be negative) */
  onSegment?: (track: 'video' | 'audio', data: Uint8Array, start: number | null) => void
  /** override buffer windows per track */
  budgets?: Partial<Record<'video' | 'audio', Partial<WindowBudget>>>
}

export interface AudioTrackInfo {
  /** index among the file's audio tracks */
  index: number
  codec: string
  channels: number
  /** channels sent to the browser (fewer when the sound is downmixed to the device) */
  outputChannels: number
  language: string
  name: string | null
  /** 'copy': the browser decodes it; 'flac': decoded here and re-encoded as FLAC; 'unsupported': neither */
  path: 'copy' | 'flac' | 'unsupported'
  /** the SourceBuffer type used for it */
  mime: string
}

export type PlayerState = 'opening' | 'ready' | 'error' | 'destroyed'

export interface VideoTrackInfo {
  codec: string
  width: number
  height: number
  /** the SourceBuffer type used for it */
  mime: string
}

export interface PlayerStats {
  state: PlayerState
  videoBuffered: Array<[number, number]>
  audioBuffered: Array<[number, number]>
  /** seconds buffered ahead of the playhead */
  videoAhead: number
  audioAhead: number | null
  videoBytesPerSecond: number | null
  audioBytesPerSecond: number | null
  /** feeder restarts (seeks outside the buffer, stalls) since opening */
  restarts: number
  /** bytes read over the network since opening (null for a local file) */
  bytesRead: number | null
  lastError: { kind: Eac3ErrorKind; message: string } | null
}
