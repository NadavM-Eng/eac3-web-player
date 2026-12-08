// How much each track keeps buffered ahead of and behind the playhead, from its byte rate: browsers allow
// about 150 MB of video but only about 12 MiB of audio per SourceBuffer, and half of that under memory pressure.
// Also the feeding rules (when a feeder may add data) and the seek rule (when a seek restarts the feeders).

export interface WindowBudget {
  /** bytes allowed ahead of the playhead */
  aheadBytes: number
  /** bytes kept behind the playhead (for short seeks back) */
  behindBytes: number
  /** never more than this many seconds ahead, whatever the bytes allow */
  maxAheadSeconds: number
  /** never fewer than this many seconds ahead (playback needs it even for very dense streams) */
  minAheadSeconds: number
  /** bytes that may wait in the append queue before the feeder pauses */
  queueBytes: number
}

export const DEFAULT_BUDGETS: Record<'video' | 'audio', WindowBudget> = {
  video: { aheadBytes: 100e6, behindBytes: 20e6, maxAheadSeconds: 60, minAheadSeconds: 4, queueBytes: 24e6 },
  audio: { aheadBytes: 8 * 2 ** 20, behindBytes: 2 * 2 ** 20, maxAheadSeconds: 60, minAheadSeconds: 4, queueBytes: 2 * 2 ** 20 },
}

/** Moving estimate of a track's bytes per second of media over its last fragments (reset on a track change). */
export class ByteRate {
  private samples: Array<[number, number]> = []
  private readonly keep: number
  constructor(keep = 20) {
    this.keep = keep
  }
  add(bytes: number, seconds: number) {
    if (seconds <= 0) return
    this.samples.push([bytes, seconds])
    if (this.samples.length > this.keep) this.samples.shift()
  }
  reset() {
    this.samples = []
  }
  /** bytes per second, or null before half a second of media was measured */
  get value(): number | null {
    let b = 0
    let s = 0
    for (const [bytes, seconds] of this.samples) {
      b += bytes
      s += seconds
    }
    return s > 0.5 ? b / s : null
  }
}

/** Seconds a track may be buffered ahead of the playhead. */
export function aheadSeconds(budget: WindowBudget, bytesPerSecond: number | null, scale = 1): number {
  if (bytesPerSecond == null) return budget.minAheadSeconds
  const s = (budget.aheadBytes * scale) / bytesPerSecond
  return Math.max(budget.minAheadSeconds, Math.min(budget.maxAheadSeconds, s))
}

/** Seconds a track keeps behind the playhead. */
export function behindSeconds(budget: WindowBudget, bytesPerSecond: number | null, scale = 1): number {
  if (bytesPerSecond == null) return 10
  return Math.max(1, Math.min(30, (budget.behindBytes * scale) / bytesPerSecond))
}

/**
 * The ranges to remove behind the playhead. The cut is snapped down to a fragment start (`starts`, the key frames
 * of a video track), and never past the start of the fragment that holds the playhead: MSE's coded frame removal
 * also drops frames up to the next random access point after the removed range, so a cut inside the group of
 * pictures being shown would remove the frame on screen and stall (MSE spec, coded frame removal, step 3.4).
 */
export function rangesToRemove(buffered: Array<[number, number]>, playhead: number, behind: number, starts: number[] = []): Array<[number, number]> {
  let cut = playhead - behind
  if (starts.length) {
    const atOrBefore = (t: number) => {
      let best: number | null = null
      for (const s of starts) if (s <= t + 1e-6 && (best == null || s > best)) best = s
      return best
    }
    const holding = atOrBefore(playhead)
    const snapped = atOrBefore(cut)
    if (snapped == null) return []
    cut = holding == null ? snapped : Math.min(snapped, holding)
  }
  const out: Array<[number, number]> = []
  for (const [s, e] of buffered) {
    if (s >= cut) continue
    const end = Math.min(e, cut)
    if (end - s > 0.01) out.push([s, end])
  }
  return out
}

export interface FeedState {
  /** media time of the data the feeder is about to add */
  t: number
  playhead: number
  /** end of this track's buffered range at the playhead, or null when nothing is buffered there */
  bufferedEnd: number | null
  /** this track's ahead window, seconds */
  ahead: number
  /** media time the running feeders started from */
  runFrom: number
  /** bytes waiting in this track's append queue, and the most it may hold */
  queued: number
  queueLimit: number
}

/** Longest a picture fragment may stay open (a group of pictures) before feeding counts as runaway. */
export const MAX_GOP_SECONDS = 20

/**
 * Whether a feeder may add data now, from its own track alone: the append queue has room, and the buffer ahead
 * of the playhead is shorter than the window. The window counts what is buffered, not the reader's position, so a
 * picture fragment that closes only at the next key frame can always close. With nothing buffered at the playhead
 * (start, seek) the reader may still go at most the window plus one group of pictures past where it must deliver.
 */
export function mayFeed(s: FeedState): boolean {
  if (s.queued > s.queueLimit) return false
  if (s.bufferedEnd != null) return s.bufferedEnd - s.playhead <= s.ahead
  return s.t - Math.max(s.playhead, s.runFrom) <= s.ahead + MAX_GOP_SECONDS
}

/**
 * Lockstep, one way: the audio feeder may not run more than `lead` seconds past the video reader, so both read the
 * file near the same place (each byte fetched once). The video feeder never waits for audio: a picture fragment
 * must be able to close at its next key frame however far that is, and audio is small.
 */
export function audioMayLead(t: number, videoPos: number | null, lead: number): boolean {
  return videoPos == null || t - videoPos <= lead
}

/**
 * The picture's window in seconds, no longer than the sound's while the sound is still being read. The sound's
 * window is usually the shorter (8 MiB; 5.1 decoded to FLAC is about 200 KB/s, so about 40 s against the picture's
 * 60 s); a longer picture window puts the picture reader that many seconds ahead of the sound reader in the file,
 * past what the read cache holds, and the bytes are fetched twice (measured 1.9x at 6 Mbps). Only the window's length
 * depends on the sound, not the sound reader's progress, so the picture never waits for it.
 */
export function videoAheadSeconds(video: number, audio: number | null): number {
  return audio == null ? video : Math.min(video, audio)
}

/** A track at a seek or stall: its buffered end at the playhead (null: nothing there) and its live feeder (null: done). */
export interface TrackAt {
  bufferedEnd: number | null
  position: number | null
  /** where the feeder's current run began reading this track */
  runStart?: number | null
  /** start of the last fragment the current run handed to the buffer (null: none yet) */
  sent?: number | null
}

/** How much must be buffered after the playhead for a track to count as fine without a feeder extending it. */
export const COVER_MARGIN = 0.5

/**
 * Whether a seek (or a stall) at `t` needs the feeders to start over there, judged per track (a single smallest
 * position across tracks would hide a missing track). A track is fine when:
 * - it is buffered comfortably past `t`, and its live feeder (if any) is not stuck behind the playhead; or
 * - its live feeder is about to deliver at `t`: at or just before it, or inside the range that ends at `t`; or
 * - it is buffered to the end of the media.
 * Any track that is not fine restarts both feeders (each resumes where its own buffered range ends, so this is cheap).
 */
export function seekNeedsRestart(t: number, runFrom: number, tracks: TrackAt[], duration = Number.POSITIVE_INFINITY): boolean {
  return tracks.some((tr) => !trackFine(t, runFrom, tr, duration))
}

function trackFine(t: number, runFrom: number, { bufferedEnd: end, position: pos, runStart, sent }: TrackAt, duration: number): boolean {
  const feederBehind = pos != null && pos < t - 1
  if (end != null && end - t > COVER_MARGIN && !feederBehind) return true
  if (end != null && end >= duration - 0.25) return true
  if (pos == null) return false
  // just after a restart the video reader starts at the key frame before the target, up to one group of pictures
  // early, and nothing is buffered until that group closes: still delivering (otherwise restarts churn every 700 ms
  // on a slow link while it catches up)
  const lowest = t - runFrom < MAX_GOP_SECONDS ? Math.min(t - 0.5, runFrom - MAX_GOP_SECONDS) : t - 0.5
  const covered = end ?? t
  // a picture fragment reaches the buffer only when the next key frame closes it, so the reader can be up to a group
  // of pictures past what is buffered while it still delivers there: when its run began at or before that point and
  // has handed nothing past it to the buffer (otherwise the data was there and is gone, or the run left a hole).
  // Without this a stall restarted the feeders every 700 ms on a link slower than a group's bytes in 0.7 s, each
  // restart throwing away the group half read.
  const inFlight = runStart != null && runStart <= covered + 0.05 && (sent == null || sent <= covered) && pos <= covered + MAX_GOP_SECONDS
  const delivering = pos >= lowest && (pos <= covered + 1 || inFlight)
  return t >= runFrom - 0.1 && delivering
}
