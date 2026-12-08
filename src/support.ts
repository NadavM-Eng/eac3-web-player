// A quick, synchronous check that the library can run in this browser, without loading the demuxer or any codec:
// a host can ask it while it builds its own capability list and import the player itself only when a film needs it.
// It does not say whether the browser decodes AC-3 / E-AC-3 itself (that needs a real decode: probeSupport()).

interface MediaSourceLike {
  isTypeSupported(type: string): boolean
}

// the smallest module that uses a SIMD instruction (v128.const): the decoder is built with SIMD
const SIMD_MODULE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 22, 1, 20, 0, 253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 11])

/** MediaSource, else ManagedMediaSource (iPhone has only the latter). */
export function mediaSourceType(): { ctor: MediaSourceLike; managed: boolean } | null {
  const w = globalThis as unknown as { ManagedMediaSource?: MediaSourceLike; MediaSource?: MediaSourceLike }
  if (w.MediaSource) return { ctor: w.MediaSource, managed: false }
  if (w.ManagedMediaSource) return { ctor: w.ManagedMediaSource, managed: true }
  return null
}

export function wasmSimdSupported(): boolean {
  try {
    return typeof WebAssembly === 'object' && WebAssembly.validate(SIMD_MODULE)
  } catch {
    return false
  }
}

export function flacInMediaSource(): boolean {
  const ms = mediaSourceType()
  if (!ms) return false
  try {
    return ms.ctor.isTypeSupported('audio/mp4; codecs="flac"') || ms.ctor.isTypeSupported('audio/mp4; codecs="fLaC"')
  } catch {
    return false
  }
}

/**
 * True when the player can work here: a media source, WebAssembly with SIMD (the decoder), and FLAC in MP4 through
 * the media source (where decoded sound goes). Picture codecs are checked per film when it opens.
 */
export function canPlayHere(): boolean {
  return !!mediaSourceType() && wasmSimdSupported() && flacInMediaSource()
}
