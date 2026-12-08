// The exact-range HTTP reader against a fake server: retries cover the body, wrong answers are caught, setup problems
// are not retried, the size is found even when Content-Range is hidden from the page, If-Range follows the validator.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpError, rangeReader, retryAfterMs, ServerSetupError } from '../../src/source/httpSource'

const FILE = new Uint8Array(1000).map((_, i) => i & 255)

type Plan = (req: { range: string | null; ifRange: string | null; method: string }, n: number) => Response | Promise<Response>
function fakeServer(plan: Plan) {
  const seen: Array<{ range: string | null; ifRange: string | null; method: string }> = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const h = new Headers(init.headers)
    const req = { range: h.get('Range'), ifRange: h.get('If-Range'), method: init.method ?? 'GET' }
    seen.push(req)
    return plan(req, seen.length)
  })
  return seen
}
const partial = (range: string, opts: { hideRange?: boolean; etag?: string; body?: Uint8Array } = {}) => {
  const [a, b] = range.replace('bytes=', '').split('-').map(Number) as [number, number]
  const headers = new Headers({ 'Content-Length': String(b - a + 1) })
  if (!opts.hideRange) headers.set('Content-Range', `bytes ${a}-${b}/${FILE.length}`)
  if (opts.etag) headers.set('ETag', opts.etag)
  return new Response((opts.body ?? FILE.slice(a, b + 1)) as Uint8Array<ArrayBuffer>, { status: 206, headers })
}
const opts = { retries: 2, cacheBytes: 1e6 }

afterEach(() => vi.unstubAllGlobals())

describe('rangeReader', () => {
  it('asks for exact ranges and returns exactly those bytes', async () => {
    const seen = fakeServer((r) => partial(r.range!))
    const reader = rangeReader('http://x/film.mkv', opts)
    expect(await reader.getSize()).toBe(1000)
    const data = await reader.read(100, 200)
    expect(Array.from(data)).toEqual(Array.from(FILE.slice(100, 200)))
    expect(seen.map((s) => s.range)).toEqual(['bytes=0-1', 'bytes=100-199'])
  })

  it('when the body breaks off mid-way, asks again for only the bytes still missing', async () => {
    const seen = fakeServer((r, n) => (n === 2 ? partial(r.range!, { body: FILE.slice(100, 150) }) : partial(r.range!)))
    const reader = rangeReader('http://x/film.mkv', opts)
    await reader.getSize()
    expect(Array.from(await reader.read(100, 200))).toEqual(Array.from(FILE.slice(100, 200)))
    expect(seen.map((s) => s.range)).toEqual(['bytes=0-1', 'bytes=100-199', 'bytes=150-199'])
  }, 10_000)

  it('hands each piece on as it arrives, before the whole range is there', async () => {
    let finish = () => {}
    const later = new Promise<void>((r) => (finish = r))
    fakeServer((r) => {
      if (r.range === 'bytes=0-1') return partial(r.range)
      const body = new ReadableStream<Uint8Array>({
        start: async (c) => {
          c.enqueue(FILE.slice(0, 10))
          await later
          c.enqueue(FILE.slice(10, 100))
          c.close()
        },
      })
      return new Response(body, { status: 206, headers: { 'Content-Range': `bytes 0-99/${FILE.length}` } })
    })
    const reader = rangeReader('http://x/film.mkv', opts)
    await reader.getSize()
    const r = reader.stream(0, 100).getReader()
    const first = await r.read()
    expect(first.value?.length).toBe(10)
    finish()
    let n = first.value!.length
    for (let x = await r.read(); !x.done; x = await r.read()) n += x.value.length
    expect(n).toBe(100)
  })

  it('counts the retries afresh whenever bytes arrive: a link that keeps breaking off still finishes', async () => {
    // every answer breaks off after 20 bytes; with 2 retries a whole-request retry would give up
    const seen = fakeServer((r) => {
      if (r.range === 'bytes=0-1') return partial(r.range)
      const [a] = r.range!.replace('bytes=', '').split('-').map(Number) as [number]
      return partial(r.range!, { body: FILE.slice(a, a + 20) })
    })
    const reader = rangeReader('http://x/film.mkv', { ...opts, retries: 1 })
    await reader.getSize()
    expect(Array.from(await reader.read(0, 100))).toEqual(Array.from(FILE.slice(0, 100)))
    // the size, then five pieces of 20 bytes
    expect(seen).toHaveLength(1 + 5)
  }, 30_000)

  it('retries when the server answers another range than the one asked for', async () => {
    fakeServer((r, n) => (n === 2 ? partial('bytes=300-399') : partial(r.range!)))
    const reader = rangeReader('http://x/film.mkv', opts)
    await reader.getSize()
    expect(Array.from(await reader.read(100, 200))).toEqual(Array.from(FILE.slice(100, 200)))
  }, 10_000)

  it('a server that ignores ranges (200) is a setup error, not retried', async () => {
    const seen = fakeServer(() => new Response(FILE as Uint8Array<ArrayBuffer>, { status: 200 }))
    await expect(rangeReader('http://x/film.mkv', opts).getSize()).rejects.toBeInstanceOf(ServerSetupError)
    // (the size request asks for two bytes: some servers mistake bytes=0-0 for the whole file)
    expect(seen).toHaveLength(1)
  })

  it('404 is a setup error, 503 is retried and then a network error', async () => {
    fakeServer(() => new Response('', { status: 404 }))
    await expect(rangeReader('http://x/a', opts).getSize()).rejects.toBeInstanceOf(ServerSetupError)
    const seen = fakeServer(() => new Response('', { status: 503 }))
    await expect(rangeReader('http://x/a', opts).getSize()).rejects.toBeInstanceOf(HttpError)
    expect(seen).toHaveLength(3)
  }, 10_000)

  it('finds the size with HEAD when Content-Range is hidden from the page (cross-origin)', async () => {
    fakeServer((r) => (r.method === 'HEAD' ? new Response(null, { status: 200, headers: { 'Content-Length': '1000' } }) : partial(r.range!, { hideRange: true })))
    expect(await rangeReader('http://x/film.mkv', opts).getSize()).toBe(1000)
  })

  it('says what the server must change when the size cannot be seen at all', async () => {
    fakeServer((r) => (r.method === 'HEAD' ? new Response(null, { status: 405 }) : partial(r.range!, { hideRange: true })))
    await expect(rangeReader('http://x/film.mkv', opts).getSize()).rejects.toThrow(/Access-Control-Expose-Headers/)
  })

  it('on its own origin, sends If-Range with the file validator; a replaced file is reported, not mixed in', async () => {
    vi.stubGlobal('location', { origin: 'http://x' })
    const seen = fakeServer((r, n) => (n === 1 ? partial(r.range!, { etag: '"v1"' }) : new Response(FILE as Uint8Array<ArrayBuffer>, { status: 200 })))
    const reader = rangeReader('http://x/film.mkv', opts)
    await reader.getSize()
    await expect(reader.read(0, 10)).rejects.toThrow(/changed/)
    expect(seen[1]?.ifRange).toBe('"v1"')
  })

  it('cross-origin, sends only Range (no preflight); a replaced file is still caught by its changed size', async () => {
    vi.stubGlobal('location', { origin: 'http://app' })
    const seen = fakeServer((r, n) => {
      if (n === 1) return partial(r.range!, { etag: '"v1"' })
      // the file was replaced by a longer one
      const res = partial(r.range!)
      res.headers.set('Content-Range', res.headers.get('Content-Range')!.replace('/1000', '/2000'))
      return res
    })
    const reader = rangeReader('http://x/film.mkv', opts)
    await reader.getSize()
    await expect(reader.read(0, 10)).rejects.toThrow(/changed/)
    expect(seen.every((s) => s.ifRange === null)).toBe(true)
  })

  it('never uses a weak ETag in If-Range (a strict server would answer it with the whole file)', async () => {
    vi.stubGlobal('location', { origin: 'http://x' })
    const seen = fakeServer((r) => {
      const res = partial(r.range!, { etag: 'W/"v1"' })
      res.headers.set('Last-Modified', 'Sun, 06 Dec 2026 22:03:20 GMT')
      return res
    })
    const reader = rangeReader('http://x/film.mkv', opts)
    await reader.getSize()
    await reader.read(0, 10)
    expect(seen[1]?.ifRange).toBe('Sun, 06 Dec 2026 22:03:20 GMT')
  })
})

describe('redirects', () => {
  it('an expired redirect target is left for the original address, which redirects anew', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      urls.push(url)
      const range = new Headers(init.headers).get('Range')!
      if (url === 'http://x/film.mkv') {
        const res = partial(range)
        Object.defineProperty(res, 'redirected', { value: true })
        Object.defineProperty(res, 'url', { value: `http://cdn/signed-${urls.length}` })
        return res
      }
      // the first signed address expires after the size request
      return url === 'http://cdn/signed-1' && urls.length >= 2 ? new Response('', { status: 403 }) : partial(range)
    })
    const reader = rangeReader('http://x/film.mkv', opts)
    await reader.getSize()
    expect(Array.from(await reader.read(0, 10))).toEqual(Array.from(FILE.slice(0, 10)))
    expect(urls).toEqual(['http://x/film.mkv', 'http://cdn/signed-1', 'http://x/film.mkv'])
  }, 10_000)
})

describe('Retry-After', () => {
  it('reads seconds and HTTP dates, and waits at most 30 s', () => {
    expect(retryAfterMs('2')).toBe(2000)
    expect(retryAfterMs('3600')).toBe(30_000)
    expect(retryAfterMs('Tue, 08 Dec 2026 00:00:05 GMT', Date.parse('Tue, 08 Dec 2026 00:00:00 GMT'))).toBe(5000)
    expect(retryAfterMs('soon')).toBe(0)
    expect(retryAfterMs(null)).toBe(0)
  })
})
