// Copied sound keeps its real packet lengths: laced Matroska frames at the end of a cluster, and one odd step in the times, once stretched every later packet (crackle, or silence after a track switch).
import { ALL_FORMATS, EncodedAudioPacketSource, EncodedPacket, EncodedPacketSink, FilePathSource, Input } from 'mediabunny'
import { existsSync } from 'node:fs'
import { expect, it } from 'vitest'
import { Retimer } from '../../src/audio/retime'
import { fragmentedOutput } from '../../src/fragmented'

const FILM = 'media/h264-opus-laced-2tracks.mkv'

interface Box {
  type: string
  body: number
  end: number
}
const boxes = (v: DataView, from: number, to: number): Box[] => {
  const out: Box[] = []
  for (let at = from; at < to; at += v.getUint32(at)) out.push({ type: String.fromCharCode(...[4, 5, 6, 7].map((i) => v.getUint8(at + i))), body: at + 8, end: at + v.getUint32(at) })
  return out
}

/** The length in samples of every packet of a fragment (moof + mdat): its own, or the fragment's default. */
function packetLengths(data: Uint8Array): number[] {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const traf = boxes(v, 0, data.length).filter((b) => b.type === 'moof').flatMap((m) => boxes(v, m.body, m.end)).filter((b) => b.type === 'traf')
  return traf.flatMap((t) => {
    const kids = boxes(v, t.body, t.end)
    const head = kids.find((b) => b.type === 'tfhd')!
    const hf = v.getUint32(head.body)
    const standard = hf & 0x8 ? v.getUint32(head.body + 8 + (hf & 0x1 ? 8 : 0) + (hf & 0x2 ? 4 : 0)) : 0
    return kids.filter((b) => b.type === 'trun').flatMap((r) => {
      const f = v.getUint32(r.body)
      const size = [0x100, 0x200, 0x400, 0x800].reduce((n, bit) => n + (f & bit ? 4 : 0), 0)
      const first = r.body + 8 + (f & 0x1 ? 4 : 0) + (f & 0x4 ? 4 : 0)
      return Array.from({ length: v.getUint32(r.body + 4) }, (_, i) => (f & 0x100 ? v.getUint32(first + i * size) : standard))
    })
  })
}

/** Muxes Opus packets as the player's copy feeder does and returns the packet lengths it would append. */
async function mux(packets: AsyncIterable<EncodedPacket> | EncodedPacket[], config: AudioDecoderConfig) {
  const lengths: number[] = []
  const out = fragmentedOutput({ init: () => {}, fragment: (d) => void lengths.push(...packetLengths(d)) })
  const src = new EncodedAudioPacketSource('opus')
  out.addAudioTrack(src)
  await out.start()
  const retimer = new Retimer('opus', 48000)
  for await (const p of packets) await src.add(p.clone(retimer.map(p.timestamp, p.duration)), { decoderConfig: config })
  await out.finalize()
  return lengths
}

it.skipIf(!existsSync(FILM))('laced Opus: every packet stays 20 ms long, wherever playback starts', async () => {
  const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource(FILM) })
  for (const track of await input.getAudioTracks()) {
    const sink = new EncodedPacketSink(track)
    const config = (await track.getDecoderConfig())!
    for (const from of [0.5, 3.1, 7.9]) {
      const lengths = await mux(sink.packets((await sink.getPacket(from))!), config)
      expect(lengths.length).toBeGreaterThan(1500)
      // the film's last packet is cut short by the encoder
      expect(new Set(lengths.slice(0, -1)), `from ${from} s`).toEqual(new Set([960]))
    }
  }
  input.dispose()
})

it('one longer step does not stretch the packets after it', async () => {
  // a 1 s hole after the 100th packet
  const packets = Array.from({ length: 300 }, (_, i) => new EncodedPacket(new Uint8Array([0xfc, 0xff, 0xfe]), 'key', i * 0.02 + (i >= 100 ? 1 : 0), 0.02))
  const lengths = await mux(packets, { codec: 'opus', numberOfChannels: 2, sampleRate: 48000 })
  expect(lengths[99], 'the packet before the hole reaches over it').toBe(960 + 48000)
  expect(new Set(lengths.toSpliced(99, 1))).toEqual(new Set([960]))
})
