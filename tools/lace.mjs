// Packs the sound of a Matroska file from ffmpeg into laced blocks (several frames in one block, as mkvmerge writes Opus): ffmpeg reads such files but cannot write them.
import { readFileSync, writeFileSync } from 'node:fs'

const CLUSTER = 0x1f43b675
const SIMPLE_BLOCK = 0xa3

/** Reads an EBML id (marker bits kept) or size (marker bit removed) at `at`. */
function vint(b, at, keepMarker) {
  let n = 1
  while (n <= 8 && !(b[at] & (0x80 >> (n - 1)))) n++
  let v = keepMarker ? b[at] : b[at] & (0xff >> n)
  for (let i = 1; i < n; i++) v = v * 256 + b[at + i]
  return { v, n }
}
const size8 = (n) => {
  const out = Buffer.alloc(8)
  out.writeBigUInt64BE((1n << 56n) | BigInt(n))
  return out
}
/** Children of a master element's body: id, whole element, body. */
function* children(b, from, to) {
  for (let at = from; at < to; ) {
    const id = vint(b, at, true)
    const size = vint(b, at + id.n, false)
    const body = at + id.n + size.n
    yield { id: id.v, start: at, body, end: body + size.v }
    at = body + size.v
  }
}

/** One laced SimpleBlock (Xiph lacing) from the bodies of single-frame ones; the first gives track, time (less `early` ms) and flags. */
function laced(bodies, early) {
  const frames = bodies.map((x) => x.subarray(4))
  const head = Buffer.from(bodies[0].subarray(0, 4))
  head[3] = (head[3] & ~0x06) | 0x02
  head.writeInt16BE(head.readInt16BE(1) - early, 1)
  const sizes = frames.slice(0, -1).flatMap((f) => [...Array(Math.floor(f.length / 255)).fill(255), f.length % 255])
  const body = Buffer.concat([head, Buffer.from([frames.length - 1, ...sizes]), ...frames])
  return Buffer.concat([Buffer.from([SIMPLE_BLOCK]), size8(body.length), body])
}

/**
 * Rewrites `path` in place: up to `count` consecutive frames per audio track (numbers `tracks`) share a block, never
 * across a cluster. Every other run of 20 blocks is stamped 1 ms early: real files' rounded times wobble like that,
 * and the small step is what crackled. Every cluster keeps its length (the rest becomes a Void element), so the file's index stays right.
 */
export function laceAudio(path, tracks, count) {
  const b = readFileSync(path)
  const blocks = new Map()
  const segment = [...children(b, 0, b.length)].find((e) => e.id === 0x18538067)
  for (const c of children(b, segment.body, segment.end)) {
    if (c.id !== CLUSTER) continue
    /** whole elements, or the frame bodies that share a block */
    const out = []
    const open = new Map()
    for (const e of children(b, c.body, c.end)) {
      const track = e.id === SIMPLE_BLOCK ? b[e.body] & 0x7f : 0
      if (!tracks.includes(track)) {
        out.push(b.subarray(e.start, e.end))
        continue
      }
      if (b[e.body + 3] & 0x06) throw new Error('the sound is already laced')
      if (!open.has(track) || open.get(track).length === count) {
        open.set(track, [])
        out.push(open.get(track))
      }
      open.get(track).push(b.subarray(e.body, e.end))
    }
    const made = Buffer.concat(
      out.map((x) => {
        if (!Array.isArray(x)) return x
        const track = x[0][0]
        const n = blocks.get(track) ?? 0
        blocks.set(track, n + 1)
        return laced(x, Math.floor(n / 20) % 2)
      }),
    )
    const rest = c.end - c.body - made.length
    if (rest < 9) throw new Error(`a laced cluster does not fit (${rest} bytes left)`)
    made.copy(b, c.body)
    Buffer.concat([Buffer.from([0xec]), size8(rest - 9), Buffer.alloc(rest - 9)]).copy(b, c.body + made.length)
  }
  if (![...blocks.values()].some((n) => n > 1)) throw new Error('no sound block was laced')
  writeFileSync(path, b)
}
