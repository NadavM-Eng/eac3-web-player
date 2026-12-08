// Folds decoded multichannel sound down to the channels the device can play: fewer channels keep the
// dialogue (centre) audible on stereo devices and shrink the FLAC stream for the small audio buffer. The speaker
// layout comes from the stream's frame header (ac3Header.ts), not from the channel count, and AC-3's own centre and
// surround mix levels are used; E-AC-3 and unknown streams use the A/52 defaults (-3 dB). LFE is not mixed into
// stereo (A/52 Lo/Ro). The stereo sum is scaled so it can never exceed full scale.
import type { Speaker } from './ac3Header.js'

/** The channel count to decode to: the source count when the device has that many, else 5.1 (from 7.1 on a 5.1 device) or stereo. */
export function targetChannels(source: number, device: number): number {
  if (source <= device) return source
  if (device >= 6 && source >= 7) return 6
  return Math.min(source, 2)
}

export interface MixLevels {
  centre: number
  surround: number
}
const DEFAULT_MIX: MixLevels = { centre: Math.SQRT1_2, surround: Math.SQRT1_2 }

/**
 * Downmixes planar float channels laid out as `speakers` to `target` channels; returns the input when nothing
 * changes. target 2: Lo/Ro; target 6 from 7.1: the back pair folded into the side pair at -3 dB each.
 */
export function downmix(planes: Float32Array[], speakers: Speaker[], target: number, mix: MixLevels = DEFAULT_MIX): Float32Array[] {
  const n = planes.length
  if (target >= n) return planes
  const len = planes[0]?.length ?? 0
  const at = (s: Speaker) => {
    const i = speakers.indexOf(s)
    return i >= 0 ? planes[i] : undefined
  }
  if (target === 6) {
    const z = new Float32Array(len)
    const bc = at('BC')
    const fold = (side: Speaker, back: Speaker) => {
      const a = at(side)
      // 6.1: the back centre goes into both sides at -3 dB
      const b = at(back) ?? (bc ? scaled(bc, Math.SQRT1_2) : undefined)
      if (!b) return a ?? z
      if (!a) return b
      const out = new Float32Array(len)
      for (let i = 0; i < len; i++) out[i] = (a[i]! + b[i]!) * Math.SQRT1_2
      return out
    }
    return [at('FL') ?? z, at('FR') ?? z, at('FC') ?? z, at('LFE') ?? z, fold('SL', 'BL'), fold('SR', 'BR')]
  }
  // stereo
  const left: Array<[Float32Array, number]> = []
  const right: Array<[Float32Array, number]> = []
  const add = (s: Speaker, l: number, r: number) => {
    const p = at(s)
    if (!p) return
    if (l) left.push([p, l])
    if (r) right.push([p, r])
  }
  add('FL', 1, 0)
  add('FR', 0, 1)
  add('FC', mix.centre, mix.centre)
  add('SL', mix.surround, 0)
  add('SR', 0, mix.surround)
  add('BL', mix.surround, 0)
  add('BR', 0, mix.surround)
  add('BC', mix.surround * Math.SQRT1_2, mix.surround * Math.SQRT1_2)
  const gain = (side: Array<[Float32Array, number]>) => side.reduce((s, [, g]) => s + g, 0)
  const g = 1 / Math.max(1, gain(left), gain(right))
  const sum = (side: Array<[Float32Array, number]>) => {
    const out = new Float32Array(len)
    for (const [p, w] of side) for (let i = 0; i < len; i++) out[i]! += p[i]! * w * g
    return out
  }
  return [sum(left), sum(right)]
}

function scaled(p: Float32Array, g: number): Float32Array {
  const out = new Float32Array(p.length)
  for (let i = 0; i < p.length; i++) out[i] = p[i]! * g
  return out
}

/**
 * Puts planar channels laid out as `from` into the layout `to`: a speaker missing from the source is silent, a
 * speaker the target lacks is dropped. Used to keep the channel count constant when a stream changes layout
 * mid-way (a 2.0 advert inside a 5.1 programme): the encoder accepts only one layout per stream.
 */
export function remap(planes: Float32Array[], from: Speaker[], to: Speaker[]): Float32Array[] {
  const len = planes[0]?.length ?? 0
  return to.map((s) => {
    const i = from.indexOf(s)
    if (i >= 0) return planes[i]!
    // a mono source feeds both fronts
    if (from.length === 1 && from[0] === 'FC' && (s === 'FL' || s === 'FR')) return planes[0]!
    return new Float32Array(len)
  })
}
