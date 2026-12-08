// Spike A3.4: pairs each flash on screen (requestVideoFrameCallback, frame pixels) with the beep in the element's
// own rendered audio (captureStream into an AudioWorklet) and reports beep-minus-flash offsets. Pipeline only:
// speakers, Bluetooth and the display are not part of it.

/** Worklet that reports the context time of each beep onset (a sample above 0.1 after 0.3 s below it). */
const ONSET_WORKLET = `registerProcessor('onset', class extends AudioWorkletProcessor {
  constructor() { super(); this.quiet = 1e9 }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) return true
    for (let i = 0; i < ch.length; i++) {
      if (Math.abs(ch[i]) > 0.1) {
        if (this.quiet > 0.3 * sampleRate) this.port.postMessage((currentFrame + i) / sampleRate)
        this.quiet = 0
      } else this.quiet++
    }
    return true
  }
})`

export interface SyncResult {
  flashes: number
  beeps: number
  /** beep heard minus flash shown, ms, per whole second matched */
  offsetsMs: number[]
  medianMs: number
  minMs: number
  maxMs: number
  outputLatencyMs: number | null
}

export async function measureSync(video: HTMLVideoElement, seconds: number): Promise<SyncResult> {
  const v = video as HTMLVideoElement & { captureStream(): MediaStream }
  video.muted = false
  const ctx = new AudioContext()
  await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([ONSET_WORKLET], { type: 'text/javascript' })))
  const node = new AudioWorkletNode(ctx, 'onset')
  const beeps: number[] = []
  node.port.onmessage = (e: MessageEvent<number>) => {
    const ts = ctx.getOutputTimestamp()
    if (ts.contextTime == null || ts.performanceTime == null) return
    beeps.push(ts.performanceTime + (e.data - ts.contextTime) * 1000)
  }
  const flashes: Array<{ media: number; shown: number }> = []
  const canvas = new OffscreenCanvas(32, 18)
  const c2d = canvas.getContext('2d', { willReadFrequently: true })!
  let wasLit = false
  const onFrame = (_now: number, meta: VideoFrameCallbackMetadata) => {
    c2d.drawImage(video, 0, 0, 32, 18)
    const px = c2d.getImageData(2, 2, 1, 1).data
    const lit = (px[0]! + px[1]! + px[2]!) / 3 > 200
    if (lit && !wasLit) flashes.push({ media: meta.mediaTime, shown: meta.expectedDisplayTime })
    wasLit = lit
    if (!video.paused) video.requestVideoFrameCallback(onFrame)
  }
  // the captured stream has an audio track only once the element has sound buffered
  if (video.readyState < 3) await new Promise((r) => video.addEventListener('canplay', r, { once: true }))
  // Firefox before 149 has only the prefixed, partial mozCaptureStream
  const m = v as HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream }
  const stream = m.captureStream ? m.captureStream() : m.mozCaptureStream!()
  for (let i = 0; i < 30 && stream.getAudioTracks().length === 0; i++) await new Promise((r) => setTimeout(r, 100))
  ctx.createMediaStreamSource(stream).connect(node)
  video.requestVideoFrameCallback(onFrame)
  await video.play()
  await ctx.resume()
  await new Promise((r) => setTimeout(r, seconds * 1000))
  video.pause()
  const offsetsMs: number[] = []
  for (const f of flashes) {
    if (f.media < 0.5) continue
    const near = beeps.filter((b) => Math.abs(b - f.shown) < 500)
    if (near.length) offsetsMs.push(Math.round((near[0]! - f.shown) * 10) / 10)
  }
  const sorted = [...offsetsMs].sort((a, b) => a - b)
  const outputLatencyMs = 'outputLatency' in ctx ? Math.round(ctx.outputLatency * 1000) : null
  await ctx.close()
  return {
    flashes: flashes.length,
    beeps: beeps.length,
    offsetsMs,
    medianMs: sorted[Math.floor(sorted.length / 2)] ?? Number.NaN,
    minMs: sorted[0] ?? Number.NaN,
    maxMs: sorted[sorted.length - 1] ?? Number.NaN,
    outputLatencyMs,
  }
}
