// Reads the speaker layout and the downmix levels from an AC-3 or E-AC-3 frame header (ATSC A/52 BSI). The channel
// count alone is ambiguous (4 channels can be 3/1, 2/2 or 2/1 + LFE), and the stream's own centre and surround mix
// levels are the coefficients the downmix uses.

/** Channel names in the order FFmpeg's decoder outputs them (its native channel order). */
export type Speaker = 'FL' | 'FR' | 'FC' | 'LFE' | 'BL' | 'BR' | 'BC' | 'SL' | 'SR'

export interface Ac3Layout {
  speakers: Speaker[]
  /** linear gain for the centre in a stereo downmix (stream's cmixlev; -3 dB when absent) */
  centreMix: number
  /** linear gain for the surrounds in a stereo downmix (stream's surmixlev; -3 dB when absent) */
  surroundMix: number
}

// acmod → main channels (A/52 table 5.8); surrounds named as FFmpeg names them for AC-3 (SL/SR, BC for one)
const ACMOD: Speaker[][] = [
  ['FL', 'FR'], // 1+1 (dual mono): decoded as two channels
  ['FC'],
  ['FL', 'FR'],
  ['FL', 'FR', 'FC'],
  ['FL', 'FR', 'BC'],
  ['FL', 'FR', 'FC', 'BC'],
  ['FL', 'FR', 'SL', 'SR'],
  ['FL', 'FR', 'FC', 'SL', 'SR'],
]
// reserved codes as FFmpeg reads them: centre -4.5 dB, surround -6 dB
const CMIX = [Math.SQRT1_2, 10 ** (-4.5 / 20), 0.5, 10 ** (-4.5 / 20)]
const SURMIX = [Math.SQRT1_2, 0.5, 0, 0.5]
const NATIVE_ORDER: Speaker[] = ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'BC', 'SL', 'SR']

class Bits {
  private pos = 0
  private readonly b: Uint8Array
  constructor(b: Uint8Array) {
    this.b = b
  }
  read(n: number): number {
    let v = 0
    for (let i = 0; i < n; i++) {
      const byte = this.b[this.pos >> 3] ?? 0
      v = (v << 1) | ((byte >> (7 - (this.pos & 7))) & 1)
      this.pos++
    }
    return v
  }
}

/** Layout of the first frame in `frame` (bytes of one AC-3 / E-AC-3 packet), or null if it is not one. */
export function parseAc3Layout(frame: Uint8Array): Ac3Layout | null {
  if (frame.length < 8 || frame[0] !== 0x0b || frame[1] !== 0x77) return null
  const bsid = (frame[5]! >> 3) & 0x1f
  // bsid 0-10: AC-3, 11-16: E-AC-3; anything above is neither
  if (bsid > 16) return null
  const r = new Bits(frame)
  r.read(16) // syncword
  let acmod: number
  let lfeon: number
  let cmix = 0
  let surmix = 0
  if (bsid <= 10) {
    r.read(16) // crc1
    r.read(2) // fscod
    r.read(6) // frmsizecod
    r.read(5) // bsid
    r.read(3) // bsmod
    acmod = r.read(3)
    if (acmod & 1 && acmod !== 1) cmix = r.read(2)
    if (acmod & 4) surmix = r.read(2)
    if (acmod === 2) r.read(2) // dsurmod
    lfeon = r.read(1)
  } else {
    r.read(2) // strmtyp
    r.read(3) // substreamid
    r.read(11) // frmsiz
    const fscod = r.read(2)
    r.read(2) // fscod2 or numblkscod
    void fscod
    acmod = r.read(3)
    lfeon = r.read(1)
    // E-AC-3 carries its mix levels only in optional metadata: the A/52 defaults apply
  }
  const main = ACMOD[acmod] ?? ['FL', 'FR']
  const present = new Set<Speaker>(main)
  if (lfeon) present.add('LFE')
  return {
    speakers: NATIVE_ORDER.filter((s) => present.has(s)),
    centreMix: CMIX[cmix]!,
    surroundMix: SURMIX[surmix]!,
  }
}

/** The usual layout for a channel count, when no frame header is available (FFmpeg's defaults). */
export function defaultLayout(channels: number): Speaker[] {
  switch (channels) {
    case 1:
      return ['FC']
    case 2:
      return ['FL', 'FR']
    case 3:
      return ['FL', 'FR', 'FC']
    case 4:
      return ['FL', 'FR', 'SL', 'SR']
    case 5:
      return ['FL', 'FR', 'FC', 'SL', 'SR']
    case 6:
      return ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR']
    case 7:
      return ['FL', 'FR', 'FC', 'LFE', 'BC', 'SL', 'SR']
    default:
      return ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'].slice(0, channels) as Speaker[]
  }
}
