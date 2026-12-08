// Exact timestamps for audio packets that are copied (not decoded). Matroska stores times in whole milliseconds, so
// a 21.33 ms AAC frame is stamped 21 or 22 ms and copied audio drifts (measured: -31 ms per second). Frames are laid
// end to end from an anchor instead, and the anchor moves only at a real discontinuity (a gap or an overlap larger
// than the container's rounding).

/** Samples per frame of the codecs whose frame size is fixed. */
const FRAME_SAMPLES: Record<string, number[]> = {
  aac: [1024, 2048, 960],
  ac3: [1536],
  eac3: [1536, 768, 512, 256],
  mp3: [1152, 576],
  opus: [960, 1920, 2880, 480, 240, 120],
  flac: [4096, 4608, 1152, 2304, 576, 192],
}

/**
 * The frame duration (seconds) that best explains a packet's container duration: the candidate sample count for the
 * codec nearest to `duration * sampleRate`, or the container duration itself when no candidate is within 1.5 ms.
 */
export function frameDuration(codec: string, sampleRate: number, containerDuration: number): number {
  const counts = FRAME_SAMPLES[codec] ?? []
  let best = containerDuration
  let bestErr = 0.0015
  for (const n of counts) {
    const d = n / sampleRate
    const err = Math.abs(d - containerDuration)
    if (err < bestErr) {
      bestErr = err
      best = d
    }
  }
  return best
}

export class Retimer {
  private next: number | null = null
  private readonly codec: string
  private readonly sampleRate: number

  constructor(codec: string, sampleRate: number) {
    this.codec = codec
    this.sampleRate = sampleRate
  }

  /** Returns the exact timestamp for a packet stamped `t` with container duration `duration` (both in seconds). */
  map(t: number, duration: number): { timestamp: number; duration: number } {
    const d = frameDuration(this.codec, this.sampleRate, duration)
    // tolerance: container rounding is at most half a millisecond; anything beyond a quarter frame is a real jump
    const tolerance = Math.max(0.002, d / 4)
    if (this.next === null || Math.abs(t - this.next) > tolerance) this.next = t
    const timestamp = this.next
    this.next = timestamp + d
    return { timestamp, duration: d }
  }

  /** Forget the anchor (after a seek or a track change). */
  reset() {
    this.next = null
  }
}
