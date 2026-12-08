// One SourceBuffer with an ordered queue of appends and removals, eviction behind the playhead snapped to fragment
// starts (key frames), a count of queued bytes for back-pressure, and recovery from QuotaExceededError: evict, shrink
// the window, and wait for the playhead to move (without limit while paused) before giving up.
import { behindSeconds, ByteRate, rangesToRemove, type WindowBudget } from './window.js'

export class QuotaError extends Error {}
/** The SourceBuffer failed (its error event, or it refused an operation): the media source has to be built anew. */
export class BufferError extends Error {}

/** Give up on a quota error only when playback has not moved for this long while playing. */
const QUOTA_STALL_MS = 60_000

export class TrackBuffer {
  readonly sb: SourceBuffer
  readonly rate = new ByteRate()
  /** shrinks after a quota error and grows back slowly, so windows stay below what the browser allows now */
  scale = 1
  /** bytes waiting in the queue (appends not yet done) */
  queued = 0
  /** removals and type changes queued but not done: until then `buffered` still shows what is about to go */
  pendingChanges = 0
  private chain: Promise<void> = Promise.resolve()
  /** fragment start times, sorted: key frames for video, so eviction never cuts into a group of pictures */
  private starts: number[] = []
  private okAppends = 0
  private readonly budget: WindowBudget
  private readonly media: HTMLMediaElement

  constructor(sb: SourceBuffer, budget: WindowBudget, media: HTMLMediaElement) {
    this.sb = sb
    this.budget = budget
    this.media = media
  }

  ranges(): Array<[number, number]> {
    const b = this.sb.buffered
    return Array.from({ length: b.length }, (_, i) => [b.start(i), b.end(i)] as [number, number])
  }

  /** End of the buffered range that contains `t` (a little slack after a range's end only), or null. */
  bufferedEnd(t: number): number | null {
    for (const [s, e] of this.ranges()) if (t >= s - 0.001 && t <= e + 0.1) return e
    return null
  }

  private run(op: () => Promise<void>): Promise<void> {
    const next = this.chain.then(op, op)
    this.chain = next.catch(() => undefined)
    return next
  }

  /** Calls `start` (which begins an update) and waits for its updateend; listeners only once the call returned. */
  private update(start: () => void): Promise<void> {
    try {
      start()
    } catch (e) {
      // the element or media source already failed (InvalidStateError), or the browser refuses the data
      if (e instanceof DOMException && e.name === 'InvalidStateError') return Promise.reject(new BufferError(`the SourceBuffer refused: ${e.message}`))
      return Promise.reject(e)
    }
    return new Promise((resolve, reject) => {
      const done = () => {
        this.sb.removeEventListener('updateend', done)
        this.sb.removeEventListener('error', fail)
        resolve()
      }
      const fail = () => {
        this.sb.removeEventListener('updateend', done)
        this.sb.removeEventListener('error', fail)
        reject(new BufferError('the SourceBuffer reported an error'))
      }
      this.sb.addEventListener('updateend', done)
      this.sb.addEventListener('error', fail)
    })
  }

  private async rawRemove(start: number, end: number) {
    const duration = Number.isFinite(this.media.duration) ? this.media.duration : Number.POSITIVE_INFINITY
    const s = Math.max(0, start)
    const e = Math.min(end, duration)
    if (!(e - s > 0.01)) return
    await this.update(() => this.sb.remove(s, e))
    this.starts = this.starts.filter((t) => t < s || t >= e)
  }

  private async evict(behind: number) {
    for (const [s, e] of rangesToRemove(this.ranges(), this.media.currentTime, behind, this.starts)) await this.rawRemove(s, e)
  }

  /** Waits until the playhead moves on, or `ms` passes; true when it moved. */
  private waitForProgress(ms: number): Promise<boolean> {
    const from = this.media.currentTime
    return new Promise((resolve) => {
      const check = () => {
        if (Math.abs(this.media.currentTime - from) > 0.25) finish(true)
      }
      const timer = setTimeout(() => finish(false), ms)
      const finish = (moved: boolean) => {
        clearTimeout(timer)
        this.media.removeEventListener('timeupdate', check)
        resolve(moved)
      }
      this.media.addEventListener('timeupdate', check)
    })
  }

  /** Appends an init segment (`start` null) or a fragment starting at `start`. */
  append(data: Uint8Array, start: number | null, isCurrent: () => boolean): Promise<void> {
    this.queued += data.length
    return this.run(async () => {
      try {
        if (!isCurrent()) return
        await this.evict(behindSeconds(this.budget, this.rate.value, this.scale))
        let stalledSince = Date.now()
        for (;;) {
          if (!isCurrent()) return
          try {
            await this.update(() => this.sb.appendBuffer(data as Uint8Array<ArrayBuffer>))
            if (start != null) {
              this.starts.push(start)
              this.starts.sort((a, b) => a - b)
            }
            if (++this.okAppends % 10 === 0) this.scale = Math.min(1, this.scale * 1.1)
            return
          } catch (e) {
            if (!(e instanceof DOMException && e.name === 'QuotaExceededError')) throw e
            // keep less behind and ahead from now on, drop what is behind, then wait for the playhead to move
            this.scale = Math.max(0.15, this.scale * 0.7)
            await this.evict(1)
            const moved = await this.waitForProgress(1000)
            if (moved || this.media.paused) stalledSince = Date.now()
            else if (Date.now() - stalledSince > QUOTA_STALL_MS) throw new QuotaError('the browser keeps refusing more data for this track')
          }
        }
      } finally {
        this.queued -= data.length
      }
    })
  }

  private change(op: () => Promise<void>): Promise<void> {
    this.pendingChanges++
    return this.run(async () => {
      try {
        await op()
      } finally {
        this.pendingChanges--
      }
    })
  }

  /** Removes everything from `from` on. */
  removeFrom(from: number): Promise<void> {
    return this.change(() => this.rawRemove(from, Number.POSITIVE_INFINITY))
  }

  /** Removes everything before `to` (audio only: every audio frame is a random access point). */
  removeBefore(to: number): Promise<void> {
    return this.change(() => this.rawRemove(0, to))
  }

  /** Switches the buffer to another codec (SourceBuffer.changeType); also forgets the old byte rate. */
  changeType(mime: string): Promise<void> {
    this.rate.reset()
    return this.change(async () => {
      this.sb.changeType(mime)
    })
  }

  idle(): Promise<void> {
    return this.chain
  }
}
