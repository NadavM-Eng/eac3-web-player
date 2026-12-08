import { describe, expect, it } from 'vitest'
import { defaultLayout, parseAc3Layout } from '../../src/audio/ac3Header'
import { downmix, remap, targetChannels } from '../../src/audio/downmix'
import { frameDuration, Retimer } from '../../src/audio/retime'
import { aheadSeconds, audioMayLead, behindSeconds, ByteRate, DEFAULT_BUDGETS, MAX_GOP_SECONDS, mayFeed, rangesToRemove, seekNeedsRestart, videoAheadSeconds } from '../../src/mse/window'

describe('Retimer: copied audio laid end to end', () => {
  it('turns millisecond-rounded AAC stamps into exact 1024-sample frames (the A3 drift)', () => {
    const r = new Retimer('aac', 48000)
    const exact = 1024 / 48000
    let last = { timestamp: 0, duration: 0 }
    for (let k = 0; k < 480; k++) last = r.map(Math.round(k * exact * 1000) / 1000, k % 3 === 2 ? 0.022 : 0.021)
    expect(last.timestamp).toBeCloseTo(479 * exact, 9)
    expect(last.duration).toBeCloseTo(exact, 12)
  })
  it('re-anchors at a real gap and keeps exact frames after it', () => {
    const r = new Retimer('ac3', 48000)
    r.map(0, 0.032)
    r.map(0.032, 0.032)
    expect(r.map(5, 0.032).timestamp).toBe(5)
    expect(r.map(5.032, 0.032).timestamp).toBeCloseTo(5 + 1536 / 48000, 12)
  })
  it('handles negative start times (decoder delay) like any other anchor', () => {
    const r = new Retimer('aac', 48000)
    expect(r.map(-0.021, 0.021).timestamp).toBe(-0.021)
    expect(r.map(0, 0.021).timestamp).toBeCloseTo(-0.021 + 1024 / 48000, 12)
  })
  it('falls back to the container duration for an unknown frame size', () => {
    expect(frameDuration('pcm-s16', 48000, 0.01)).toBe(0.01)
    expect(frameDuration('aac', 44100, 0.023)).toBeCloseTo(1024 / 44100, 12)
  })
})

/** Writes A/52 header fields MSB first. */
function frame(fields: Array<[number, number]>): Uint8Array {
  const bits: number[] = []
  for (const [v, n] of fields) for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1)
  const out = new Uint8Array(Math.ceil(bits.length / 8) + 8)
  bits.forEach((b, i) => {
    if (b) out[i >> 3]! |= 0x80 >> (i & 7)
  })
  return out
}
const ac3 = (acmod: number, lfeon: number, cmix = 0, surmix = 0) => {
  const f: Array<[number, number]> = [[0x0b77, 16], [0, 16], [0, 2], [0, 6], [8, 5], [0, 3], [acmod, 3]]
  if (acmod & 1 && acmod !== 1) f.push([cmix, 2])
  if (acmod & 4) f.push([surmix, 2])
  if (acmod === 2) f.push([0, 2])
  f.push([lfeon, 1])
  return frame(f)
}
const eac3 = (acmod: number, lfeon: number) => frame([[0x0b77, 16], [0, 2], [0, 3], [100, 11], [0, 2], [3, 2], [acmod, 3], [lfeon, 1], [16, 5]])

describe('AC-3 / E-AC-3 frame header', () => {
  it('reads the layout the channel count alone cannot tell', () => {
    expect(parseAc3Layout(ac3(3, 0))?.speakers).toEqual(['FL', 'FR', 'FC'])
    expect(parseAc3Layout(ac3(2, 1))?.speakers).toEqual(['FL', 'FR', 'LFE'])
    expect(parseAc3Layout(ac3(4, 0))?.speakers).toEqual(['FL', 'FR', 'BC'])
    expect(parseAc3Layout(ac3(5, 0))?.speakers).toEqual(['FL', 'FR', 'FC', 'BC'])
    expect(parseAc3Layout(ac3(6, 0))?.speakers).toEqual(['FL', 'FR', 'SL', 'SR'])
    expect(parseAc3Layout(ac3(3, 1))?.speakers).toEqual(['FL', 'FR', 'FC', 'LFE'])
    expect(parseAc3Layout(ac3(6, 1))?.speakers).toEqual(['FL', 'FR', 'LFE', 'SL', 'SR'])
    expect(parseAc3Layout(ac3(7, 1))?.speakers).toEqual(['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'])
    expect(parseAc3Layout(eac3(7, 1))?.speakers).toEqual(['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'])
    expect(parseAc3Layout(eac3(2, 0))?.speakers).toEqual(['FL', 'FR'])
  })
  it("reads AC-3's own centre and surround mix levels", () => {
    const l = parseAc3Layout(ac3(7, 1, 2, 1))!
    expect(l.centreMix).toBeCloseTo(0.5, 6)
    expect(l.surroundMix).toBeCloseTo(0.5, 6)
    expect(parseAc3Layout(ac3(7, 1, 0, 2))!.surroundMix).toBe(0)
  })
  it('rejects bytes that are not a sync frame', () => {
    expect(parseAc3Layout(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toBeNull()
    expect(defaultLayout(6)).toEqual(['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'])
  })
})

describe('downmix by speaker layout', () => {
  const plane = (v: number, n = 4) => new Float32Array(n).fill(v)
  const only = (speakers: string[], hot: string) => speakers.map((s) => plane(s === hot ? 1 : 0))
  it('decides the target from the device', () => {
    expect(targetChannels(6, 8)).toBe(6)
    expect(targetChannels(8, 6)).toBe(6)
    expect(targetChannels(6, 2)).toBe(2)
    expect(targetChannels(1, 2)).toBe(1)
  })
  it('5.1 to stereo: centre equal on both sides, LFE dropped, never above full scale', () => {
    const sp = defaultLayout(6)
    const [l, r] = downmix(only(sp, 'FC'), sp, 2) as [Float32Array, Float32Array]
    expect(l[0]).toBeGreaterThan(0.2)
    expect(l[0]).toBeCloseTo(r[0]!, 9)
    const [l2, r2] = downmix(only(sp, 'LFE'), sp, 2) as [Float32Array, Float32Array]
    expect(l2[0]).toBe(0)
    expect(r2[0]).toBe(0)
    const [lf, rf] = downmix(sp.map(() => plane(1)), sp, 2) as [Float32Array, Float32Array]
    expect(lf[0]!).toBeLessThanOrEqual(1 + 1e-6)
    expect(rf[0]!).toBeLessThanOrEqual(1 + 1e-6)
  })
  it('2/1 + LFE (4 channels): LFE is not mistaken for a surround', () => {
    const sp = parseAc3Layout(ac3(4, 1))!.speakers
    expect(sp).toEqual(['FL', 'FR', 'LFE', 'BC'])
    const [l, r] = downmix(only(sp, 'LFE'), sp, 2) as [Float32Array, Float32Array]
    expect(l[0]).toBe(0)
    expect(r[0]).toBe(0)
    const [lb, rb] = downmix(only(sp, 'BC'), sp, 2) as [Float32Array, Float32Array]
    expect(lb[0]).toBeGreaterThan(0)
    expect(lb[0]).toBeCloseTo(rb[0]!, 9)
  })
  it('3/0 (3 channels): the third channel is the centre, on both sides', () => {
    const sp = parseAc3Layout(ac3(3, 0))!.speakers
    const [l, r] = downmix(only(sp, 'FC'), sp, 2) as [Float32Array, Float32Array]
    expect(l[0]).toBeCloseTo(r[0]!, 9)
    expect(l[0]).toBeGreaterThan(0)
  })
  it('uses the stream mix levels', () => {
    const sp = defaultLayout(6)
    const loud = downmix(only(sp, 'FC'), sp, 2, { centre: 0.7071, surround: 0.7071 })[0]![0]!
    const quiet = downmix(only(sp, 'FC'), sp, 2, { centre: 0.5, surround: 0.5 })[0]![0]!
    expect(quiet).toBeLessThan(loud)
  })
  it('7.1 to 5.1 folds the back pair into the sides at -3 dB each', () => {
    const sp = defaultLayout(8)
    const six = downmix(only(sp, 'BL'), sp, 6)
    expect(six).toHaveLength(6)
    expect(six[4]![0]).toBeCloseTo(Math.SQRT1_2, 6)
  })
})

describe('buffer windows and feeding rules', () => {
  it('sizes the audio window from the byte rate, inside its quota', () => {
    const s = aheadSeconds(DEFAULT_BUDGETS.audio, 5.5e6 / 8)
    expect(s * (5.5e6 / 8)).toBeLessThanOrEqual(DEFAULT_BUDGETS.audio.aheadBytes + 1)
    expect(aheadSeconds(DEFAULT_BUDGETS.audio, null)).toBe(DEFAULT_BUDGETS.audio.minAheadSeconds)
    expect(behindSeconds(DEFAULT_BUDGETS.audio, 5.5e6 / 8)).toBeLessThan(behindSeconds(DEFAULT_BUDGETS.audio, 2e5 / 8))
  })
  it('the byte rate follows the last fragments and can be reset (track switch)', () => {
    const b = new ByteRate(4)
    for (let i = 0; i < 4; i++) b.add(16_000, 1)
    expect(b.value).toBe(16_000)
    for (let i = 0; i < 4; i++) b.add(690_000, 1)
    expect(b.value).toBe(690_000)
    b.reset()
    expect(b.value).toBeNull()
  })
  it('eviction snaps to a key frame and never cuts the group of pictures on screen', () => {
    // key frames every 5 s; playhead 33, behind window 2 s: cut at 31 snaps to 30
    expect(rangesToRemove([[0, 60]], 33, 2, [0, 5, 10, 15, 20, 25, 30, 35])).toEqual([[0, 30]])
    // behind 0.5 s at 30.2: the cut at 29.7 snaps to 25 (it would otherwise land in the GOP before the one on screen)
    expect(rangesToRemove([[0, 60]], 30.2, 0.5, [0, 5, 10, 15, 20, 25, 30, 35])).toEqual([[0, 25]])
    // no fragment start before the cut: nothing to remove
    expect(rangesToRemove([[10, 60]], 12, 1, [10, 20])).toEqual([])
    // without fragment starts (audio): plain cut
    expect(rangesToRemove([[0, 50]], 40, 10)).toEqual([[0, 30]])
  })
  const base = { t: 30, playhead: 0, bufferedEnd: 10 as number | null, ahead: 20, runFrom: 0, queued: 0, queueLimit: 1e6 }
  it('a feeder waits while its buffer is far enough ahead', () => {
    expect(mayFeed({ ...base, bufferedEnd: 25 })).toBe(false)
    // buffered 10 s ahead: go on, even with the reader 30 s in (an open fragment, sparse key frames)
    expect(mayFeed(base)).toBe(true)
  })
  it('a feeder with nothing buffered at the playhead is still bounded (start, seek)', () => {
    expect(mayFeed({ ...base, bufferedEnd: null, t: 20 + MAX_GOP_SECONDS - 1 })).toBe(true)
    expect(mayFeed({ ...base, bufferedEnd: null, t: 20 + MAX_GOP_SECONDS + 1 })).toBe(false)
    expect(mayFeed({ ...base, bufferedEnd: null, runFrom: 300, playhead: 0, t: 310 })).toBe(true)
  })
  it('a full append queue stops the feeder', () => {
    expect(mayFeed({ ...base, queued: 2e6 })).toBe(false)
  })
  it('lockstep is one way: audio waits for video, never the reverse', () => {
    expect(audioMayLead(15, 12, 2)).toBe(false)
    expect(audioMayLead(13, 12, 2)).toBe(true)
    expect(audioMayLead(100, null, 2)).toBe(true)
  })
  it("the picture's window is never longer than the sound's while the sound is read, so both readers stay together", () => {
    // 6 Mbps picture, 5.1 decoded to FLAC at about 214 KB/s
    const video = aheadSeconds(DEFAULT_BUDGETS.video, 676e3)
    const audio = aheadSeconds(DEFAULT_BUDGETS.audio, 214e3)
    expect(video).toBe(60)
    expect(audio).toBeLessThan(40)
    expect(videoAheadSeconds(video, audio)).toBe(audio)
    // sound read to the end, or no sound: the picture's own window
    expect(videoAheadSeconds(video, null)).toBe(60)
    // a light sound track never lengthens the picture's window
    expect(videoAheadSeconds(30, 60)).toBe(30)
  })
})

describe('when a seek or a stall restarts the feeders (per track)', () => {
  const tr = (bufferedEnd: number | null, position: number | null) => ({ bufferedEnd, position })
  it('not when both tracks are buffered comfortably past the playhead', () => {
    expect(seekNeedsRestart(50, 0, [tr(60, 61), tr(58, 59)])).toBe(false)
  })
  it('not at or just past where the feeders are about to deliver', () => {
    expect(seekNeedsRestart(0, 0, [tr(null, 0.5), tr(null, 0)])).toBe(false)
    expect(seekNeedsRestart(58.5, 0, [tr(60, 60), tr(58.6, 58.6)])).toBe(false)
  })
  it('a seek backwards into evicted data restarts', () => {
    expect(seekNeedsRestart(30, 0, [tr(null, 134), tr(null, 132)])).toBe(true)
  })
  it('a seek far ahead, or when the feeders have finished, restarts', () => {
    expect(seekNeedsRestart(300, 0, [tr(null, 60), tr(null, 58)])).toBe(true)
    expect(seekNeedsRestart(10, 0, [tr(null, null), tr(null, null)])).toBe(true)
    expect(seekNeedsRestart(100, 300, [tr(null, 300), tr(null, 300)])).toBe(true)
  })
  it('review 4 N1: inside an old buffered range with the feeders far behind, the stall at its end restarts', () => {
    // buffer [580, 660] left from before; feeders reading near 160 after a seek back
    expect(seekNeedsRestart(590, 100, [tr(660, 160), tr(660, 158)])).toBe(true)
    expect(seekNeedsRestart(660, 100, [tr(660, 160), tr(660, 158)])).toBe(true)
  })
  it('review 4 N2: one missing track is enough, whatever the other track feeder does', () => {
    // video buffered and its reader just past t; audio has nothing and its feeder is far away
    expect(seekNeedsRestart(40, 0, [tr(70, 40.3), tr(null, 90)])).toBe(true)
  })
  it('review 5: just after a restart the video reader sits at the key frame before the target: still delivering', () => {
    // restart at 300.4; the reader is at the key frame 298.0, nothing buffered yet
    expect(seekNeedsRestart(300.4, 300.4, [tr(null, 298.0), tr(null, 300.4)])).toBe(false)
    // much later in the same run, a reader that far behind the playhead is stuck: restart
    expect(seekNeedsRestart(340, 300.4, [tr(null, 330), tr(null, 341)])).toBe(true)
  })
  it('a reader in the middle of a group of pictures past the playhead is still delivering', () => {
    const at = (bufferedEnd: number | null, position: number, runStart: number, sent: number | null) => ({ bufferedEnd, position, runStart, sent })
    // start on a slow link: 1.6 s of the first group read, nothing buffered yet (restarted every 700 ms before)
    expect(seekNeedsRestart(0, 0, [at(null, 1.6, 0, null), at(1.0, 1.0, 0, 0)])).toBe(false)
    // a stall in steady play: 0.3 s left, the next group being read
    expect(seekNeedsRestart(100, 0, [at(100.3, 102, 0, 98.3), at(100.4, 100.4, 0, 99.4)])).toBe(false)
    // a short seek back into data already dropped: the run had sent past it, so it is gone and must be read again
    expect(seekNeedsRestart(119, 0, [at(null, 130, 0, 128), at(null, 121, 0, 120)])).toBe(true)
    // the run began after a hole (an old range ends at 62, this run started reading at 70; checked on its own here,
    // with the run's target before the playhead)
    expect(seekNeedsRestart(62, 0, [at(62, 75, 70, 72), at(80, 80, 0, 79)])).toBe(true)
    // more than a group past what is buffered: stuck, restart
    expect(seekNeedsRestart(50, 0, [at(null, 50 + MAX_GOP_SECONDS + 1, 0, null), at(60, 60, 0, 59)])).toBe(true)
  })
  it('at the end of the media nothing restarts', () => {
    expect(seekNeedsRestart(599.9, 0, [tr(600, null), tr(600, null)], 600)).toBe(false)
  })
})

describe('header details (review 4)', () => {
  it('reserved mix codes read as FFmpeg does: centre -4.5 dB, surround -6 dB', () => {
    const l = parseAc3Layout(ac3(7, 0, 3, 3))!
    expect(l.centreMix).toBeCloseTo(10 ** (-4.5 / 20), 6)
    expect(l.surroundMix).toBeCloseTo(0.5, 6)
  })
  it('dual mono decodes as two channels; a stream id above 16 is rejected', () => {
    expect(parseAc3Layout(ac3(0, 0))?.speakers).toEqual(['FL', 'FR'])
    const bad = eac3(7, 1)
    bad[5] = (bad[5]! & 0x07) | (20 << 3)
    expect(parseAc3Layout(bad)).toBeNull()
  })
})

describe('constant output layout (review 4 N5)', () => {
  const plane = (v: number, n = 4) => new Float32Array(n).fill(v)
  it('a 2.0 sample inside a 5.1 stream fills the fronts and silences the rest', () => {
    const out = remap([plane(0.3), plane(0.4)], ['FL', 'FR'], defaultLayout(6))
    expect(out).toHaveLength(6)
    expect(out[0]![0]).toBeCloseTo(0.3, 6)
    expect(out[1]![0]).toBeCloseTo(0.4, 6)
    expect(out[2]![0]).toBe(0)
  })
  it('6.1 to 5.1 keeps the back centre in both sides', () => {
    const sp = ['FL', 'FR', 'FC', 'LFE', 'BC', 'SL', 'SR'] as const
    const six = downmix(sp.map((s) => plane(s === 'BC' ? 1 : 0)), [...sp], 6)
    expect(six[4]![0]).toBeGreaterThan(0.3)
    expect(six[4]![0]).toBeCloseTo(six[5]![0]!, 9)
  })
})
