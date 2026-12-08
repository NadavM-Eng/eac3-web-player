// TrackBuffer against a fake SourceBuffer and media element: ordered operations, eviction snapped to fragment starts,
// quota recovery that waits while paused instead of failing, and listeners that never leak on a synchronous throw.
import { describe, expect, it } from 'vitest'
import { TrackBuffer } from '../../src/mse/trackBuffer'
import { DEFAULT_BUDGETS } from '../../src/mse/window'

class FakeRanges {
  private r: Array<[number, number]>
  constructor(r: Array<[number, number]>) {
    this.r = r
  }
  get length() {
    return this.r.length
  }
  start(i: number) {
    return this.r[i]![0]
  }
  end(i: number) {
    return this.r[i]![1]
  }
}

class FakeSourceBuffer extends EventTarget {
  ranges: Array<[number, number]> = []
  updating = false
  removed: Array<[number, number]> = []
  appended: number[] = []
  /** appends throw QuotaExceededError while this is > 0 */
  quotaFailures = 0
  /** each append adds this media range */
  nextRange: [number, number] | null = null
  get buffered() {
    return new FakeRanges(this.ranges) as unknown as TimeRanges
  }
  appendBuffer(data: Uint8Array) {
    if (this.quotaFailures > 0) {
      this.quotaFailures--
      throw new DOMException('full', 'QuotaExceededError')
    }
    this.updating = true
    this.appended.push(data.length)
    queueMicrotask(() => {
      if (this.nextRange) this.ranges.push(this.nextRange)
      this.updating = false
      this.dispatchEvent(new Event('updateend'))
    })
  }
  remove(s: number, e: number) {
    this.updating = true
    this.removed.push([s, e])
    queueMicrotask(() => {
      this.ranges = this.ranges.flatMap(([a, b]): Array<[number, number]> => {
        if (b <= s || a >= e) return [[a, b]]
        const out: Array<[number, number]> = []
        if (a < s) out.push([a, s])
        if (b > e) out.push([e, b])
        return out
      })
      this.updating = false
      this.dispatchEvent(new Event('updateend'))
    })
  }
  changeType() {}
  listenerCount = 0
  override addEventListener(...a: Parameters<EventTarget['addEventListener']>) {
    this.listenerCount++
    super.addEventListener(...a)
  }
  override removeEventListener(...a: Parameters<EventTarget['removeEventListener']>) {
    this.listenerCount--
    super.removeEventListener(...a)
  }
}

class FakeMedia extends EventTarget {
  currentTime = 0
  paused = false
  duration = 100
}

const setup = () => {
  const sb = new FakeSourceBuffer()
  const media = new FakeMedia()
  const tb = new TrackBuffer(sb as unknown as SourceBuffer, { ...DEFAULT_BUDGETS.video, behindBytes: 1 }, media as unknown as HTMLMediaElement)
  return { sb, media, tb }
}

describe('TrackBuffer', () => {
  it('appends in order and counts queued bytes until done', async () => {
    const { sb, tb } = setup()
    const a = tb.append(new Uint8Array(10), null, () => true)
    const b = tb.append(new Uint8Array(20), 0, () => true)
    expect(tb.queued).toBe(30)
    await Promise.all([a, b])
    expect(sb.appended).toEqual([10, 20])
    expect(tb.queued).toBe(0)
  })

  it('skips appends of a run that was replaced', async () => {
    const { sb, tb } = setup()
    await tb.append(new Uint8Array(10), 0, () => false)
    expect(sb.appended).toEqual([])
    expect(tb.queued).toBe(0)
  })

  it('evicts only up to a fragment start, never into the group of pictures on screen', async () => {
    const { sb, media, tb } = setup()
    for (const s of [0, 5, 10, 15, 20]) {
      sb.nextRange = [s, s + 5]
      await tb.append(new Uint8Array(1000), s, () => true)
    }
    sb.ranges = [[0, 25]]
    media.currentTime = 27.5
    sb.nextRange = [25, 30]
    // no byte rate yet: 10 s kept behind; the cut at 17.5 snaps down to the key frame at 15, not into 15-20
    await tb.append(new Uint8Array(1000), 25, () => true)
    expect(sb.removed.at(-1)).toEqual([0, 15])
  })

  it('on a quota error while paused it waits instead of failing, then appends', async () => {
    const { sb, media, tb } = setup()
    media.paused = true
    sb.quotaFailures = 2
    const p = tb.append(new Uint8Array(10), 0, () => true)
    // each failure waits up to 1 s for progress; paused, so it keeps trying
    await new Promise((r) => setTimeout(r, 2300))
    await p
    expect(sb.appended).toEqual([10])
    expect(tb.scale).toBeLessThan(1)
  }, 10_000)

  it('leaves no listeners behind when appendBuffer throws synchronously', async () => {
    const { sb, media, tb } = setup()
    media.paused = true
    sb.quotaFailures = 1
    await tb.append(new Uint8Array(10), 0, () => true)
    expect(sb.listenerCount).toBe(0)
  }, 10_000)

  it('never removes past the duration', async () => {
    const { sb, media, tb } = setup()
    media.duration = 30
    sb.ranges = [[0, 30]]
    await tb.removeFrom(29.8)
    expect(sb.removed.at(-1)).toEqual([29.8, 30])
    await tb.removeFrom(30.2)
    expect(sb.removed).toHaveLength(1)
  })
})
