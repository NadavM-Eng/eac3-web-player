// A Mediabunny output that writes fragmented MP4 and hands over its init segment (ftyp + moov) and each fragment
// (moof + mdat) as soon as they exist, instead of a file.
import { Mp4OutputFormat, NullTarget, Output } from 'mediabunny'

export interface FragmentSink {
  init(data: Uint8Array): void
  fragment(data: Uint8Array, start: number): void
}

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export function fragmentedOutput(sink: FragmentSink, minimumFragmentDuration = 1): Output {
  const init: Uint8Array[] = []
  let moof: Uint8Array | null = null
  let moofT = 0
  const format = new Mp4OutputFormat({
    fastStart: 'fragmented',
    minimumFragmentDuration,
    onFtyp: (d) => void init.push(d.slice()),
    onMoov: (d) => {
      init.push(d.slice())
      sink.init(concat(init))
    },
    onMoof: (d, _pos, t) => {
      moof = d.slice()
      moofT = t
    },
    onMdat: (d) => {
      if (!moof) return
      sink.fragment(concat([moof, d.slice()]), moofT)
      moof = null
    },
  })
  return new Output({ format, target: new NullTarget() })
}
