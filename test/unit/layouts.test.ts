// The frame-header parser against real AC-3 / E-AC-3 streams written by ffmpeg in every test layout: the speakers it
// reads must be ffmpeg's own layout for that file. Skipped when the generated media is not there (npm run media).
import { existsSync, readFileSync } from 'node:fs'
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from 'mediabunny'
import { describe, expect, it } from 'vitest'
import { parseAc3Layout } from '../../src/audio/ac3Header'

const EXPECTED: Record<string, string[]> = {
  'layout-ac3-3.0': ['FL', 'FR', 'FC'],
  'layout-ac3-2.1': ['FL', 'FR', 'LFE'],
  'layout-ac3-quad': ['FL', 'FR', 'SL', 'SR'],
  'layout-ac3-4.0': ['FL', 'FR', 'FC', 'BC'],
  'layout-ac3-4.1': ['FL', 'FR', 'FC', 'LFE', 'BC'],
  'layout-ac3-5.0': ['FL', 'FR', 'FC', 'SL', 'SR'],
  'h264-ac3-51': ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'],
  'h264-eac3-51': ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'],
  'vp9-eac3-stereo': ['FL', 'FR'],
}

describe.skipIf(!existsSync('media/manifest.json'))('frame header of real streams', () => {
  for (const [name, speakers] of Object.entries(EXPECTED)) {
    it(`${name}: ${speakers.join(' ')}`, async () => {
      const file = readFileSync(`media/${name}.mkv`)
      const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(file.buffer.slice(file.byteOffset, file.byteOffset + file.length)) })
      const track = (await input.getAudioTracks())[0]!
      const packet = await new EncodedPacketSink(track).getFirstPacket()
      const layout = parseAc3Layout(packet!.data)
      expect(layout?.speakers).toEqual(speakers)
      expect(layout?.speakers.length).toBe(track.numberOfChannels)
      input.dispose()
    })
  }
})
