// Reads a film over HTTP with exact byte ranges ("bytes=start-end"). Mediabunny's own URL reader asks for open-ended
// ranges ("bytes=start-") and stops reading when it has enough; on a fast link most of the rest of the file has
// arrived by then and is thrown away (measured: 1.66x the file read for one playback). Here every request is bounded,
// and Mediabunny's cache and network prefetching work on top, so each byte is fetched about once.
//
// A request that fails or breaks off is asked again from where its bytes stopped (each read is a resumable stream,
// collected before it is handed to Mediabunny: handed on as a stream, Mediabunny asked again for bytes that were still
// arriving, 1.6x the file read at 6 Mbps). Each answer's Content-Range is
// checked against the request and against the file's size; a file replaced mid-playback is detected (If-Range with a
// strong validator on the same origin, and a changed total size anywhere); Retry-After is honoured (up to 30 s). A
// cross-origin server must expose Content-Range (Access-Control-Expose-Headers), otherwise the size comes from a HEAD
// request's Content-Length, and a clear configuration error is raised when neither is visible. Cross-origin reads send
// only a Range header (plus what requestInit adds), so they need no CORS preflight.
import { CustomSource } from 'mediabunny'

export interface HttpSourceOptions {
  requestInit?: Omit<RequestInit, 'signal'>
  /** retries of a failed request before an error (exponential back-off, at most 8 s) */
  retries: number
  cacheBytes: number
  /** told the size of every body that arrived (diagnostics: bytes read) */
  onBytes?: (n: number) => void
}

/** A failure the network may recover from (retried, then reported as kind 'network'). */
export class HttpError extends Error {}
/** The server's setup prevents playback (ranges ignored, headers hidden from this page, file changed): not retried. */
export class ServerSetupError extends Error {}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t)
      reject(signal.reason)
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })

/** Retry-After in milliseconds (seconds or an HTTP date), at most 30 s; 0 when absent or unreadable. */
export function retryAfterMs(value: string | null, now = Date.now()): number {
  if (!value) return 0
  const s = Number(value)
  const ms = Number.isFinite(s) ? s * 1000 : Date.parse(value) - now
  return Number.isFinite(ms) && ms > 0 ? Math.min(30_000, ms) : 0
}

/**
 * Whether `url` is on this page's own origin. If-Range is not a CORS-safelisted request header: sent cross-origin it
 * would make every read wait for a preflight, which a plain range-serving server does not answer.
 */
function sameOrigin(url: string): boolean {
  const here = (globalThis as { location?: { origin?: string } }).location?.origin
  if (!here) return false
  try {
    return new URL(url, here).origin === here
  } catch {
    return false
  }
}

/** The range logic, without Mediabunny (unit-tested with a fake fetch). */
export function rangeReader(url: string, opts: HttpSourceOptions) {
  const abort = new AbortController()
  // after a redirect, later ranges go straight to where the file is
  let target = url
  /**
   * A strong ETag (or else Last-Modified) from the first answer, for If-Range: a replaced file then answers 200 instead
   * of mixing bytes of two files. A weak ETag (W/...) is never used: RFC 9110 servers answer it with the whole file.
   */
  let validator: string | null = null
  /** the file's size, once known: every later Content-Range must name the same total */
  let size: number | null = null

  const headersFor = (range: string) => {
    const h = new Headers(opts.requestInit?.headers)
    h.set('Range', range)
    if (validator && sameOrigin(target)) h.set('If-Range', validator)
    return h
  }

  /** After a failed attempt: waits and returns to retry it, or throws when it must not (or may no longer) be retried. */
  const afterFailure = async (e: unknown, attempt: number) => {
    if (abort.signal.aborted || e instanceof ServerSetupError) throw e
    if (attempt >= opts.retries) throw e instanceof HttpError ? e : new HttpError(`network: ${e instanceof Error ? e.message : String(e)}`)
    const wait = (e as { retryAfterMs?: number }).retryAfterMs || Math.min(8000, 500 * 2 ** attempt)
    await sleep(wait, abort.signal)
  }

  /** One ranged request up to its headers (one attempt): the answer must be 206 with exactly the range asked for. */
  const open = async (start: number, end: number): Promise<Response> => {
    const range = `bytes=${start}-${end - 1}`
    const headers = headersFor(range)
    const res = await fetch(target, { ...opts.requestInit, headers, signal: abort.signal })
    if (res.redirected) target = res.url
    if (res.status === 200) {
      await res.body?.cancel()
      throw new ServerSetupError(headers.has('If-Range') ? 'the file changed on the server during playback' : 'the server does not answer range requests (HTTP 200 instead of 206)')
    }
    if (res.status !== 206) {
      await res.body?.cancel()
      const err = new HttpError(`HTTP ${res.status} for ${range}`)
      // a redirect target that has expired (a signed URL): ask the original address again, which redirects anew
      if (target !== url && [401, 403, 404, 410].includes(res.status)) {
        target = url
        throw err
      }
      if (![408, 429, 500, 502, 503, 504].includes(res.status)) throw new ServerSetupError(err.message)
      throw Object.assign(err, { retryAfterMs: retryAfterMs(res.headers.get('Retry-After')) })
    }
    // the answer must be the range that was asked for (a confused proxy could send another one of the same length),
    // of a file of the same size (a replaced file, where If-Range cannot be sent)
    const cr = res.headers.get('Content-Range')
    const m = cr ? /bytes (\d+)-(\d+)\/(\d+|\*)/.exec(cr) : null
    if (m && size != null && m[3] !== '*' && Number(m[3]) !== size) {
      await res.body?.cancel()
      throw new ServerSetupError(`the file changed on the server during playback (its size is now ${m[3]} bytes)`)
    }
    if (m && (Number(m[1]) !== start || Number(m[2]) !== end - 1)) {
      await res.body?.cancel()
      throw new HttpError(`the server answered ${cr} for ${range}`)
    }
    return res
  }

  /**
   * The bytes [start, end) as a stream of the pieces as they arrive. A request that fails or breaks off is asked again
   * from where the bytes stopped, so nothing is read twice; the retry count starts over whenever bytes arrive.
   */
  const stream = (start: number, end: number): ReadableStream<Uint8Array> => {
    let pos = start
    let attempt = 0
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
    const drop = () => {
      void reader?.cancel().catch(() => undefined)
      reader = null
    }
    return new ReadableStream<Uint8Array>({
      pull: async (ctrl) => {
        for (;;) {
          try {
            if (!reader) {
              const res = await open(pos, end)
              if (!res.body) throw new HttpError(`no body for bytes=${pos}-${end - 1}`)
              reader = res.body.getReader()
            }
            const { done, value } = await reader.read()
            if (done) throw new HttpError(`short read: ${pos - start} of ${end - start} bytes`)
            const piece = value.length > end - pos ? value.subarray(0, end - pos) : value
            if (piece.length === 0) continue
            pos += piece.length
            attempt = 0
            opts.onBytes?.(piece.length)
            ctrl.enqueue(piece)
            if (pos >= end) {
              drop()
              ctrl.close()
            }
            return
          } catch (e) {
            drop()
            await afterFailure(e, attempt++)
          }
        }
      },
      cancel: () => drop(),
    })
  }

  /** The bytes [start, end) in one array (the stream, collected). */
  const read = async (start: number, end: number): Promise<Uint8Array> => {
    const out = new Uint8Array(end - start)
    let at = 0
    const r = stream(start, end).getReader()
    for (;;) {
      const { done, value } = await r.read()
      if (done) return out
      out.set(value, at)
      at += value.length
    }
  }

  return {
    getSize: async () => {
      // never ask for exactly "bytes=0-0": some servers (sirv, which Vite uses) read the end 0 as "no end" and send
      // the whole file; two bytes are asked for
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await open(0, 2)
          await res.body?.cancel()
          const etag = res.headers.get('ETag')
          validator = etag && !etag.startsWith('W/') ? etag : res.headers.get('Last-Modified')
          const total = Number(res.headers.get('Content-Range')?.split('/')[1])
          if (Number.isFinite(total) && total > 0) return (size = total)
          // Content-Range is not readable cross-origin unless the server exposes it; Content-Length of a HEAD is
          const head = await fetch(target, { ...opts.requestInit, method: 'HEAD', signal: abort.signal }).catch(() => null)
          const length = Number(head?.headers.get('Content-Length'))
          if (head?.ok && Number.isFinite(length) && length > 0) return (size = length)
          throw new ServerSetupError('the file size is not visible to this page: the server must send Access-Control-Expose-Headers: Content-Range (or answer HEAD with Content-Length)')
        } catch (e) {
          await afterFailure(e, attempt)
        }
      }
    },
    read,
    stream,
    dispose: () => abort.abort(),
  }
}

export function httpSource(url: string, opts: HttpSourceOptions): CustomSource {
  const r = rangeReader(url, opts)
  return new CustomSource({ getSize: r.getSize, read: r.read, dispose: r.dispose, maxCacheSize: opts.cacheBytes, prefetchProfile: 'network' })
}
