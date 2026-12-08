# eac3-web-player

Play Matroska and MP4 films with **AC-3 and E-AC-3 sound in the browser**, with **no conversion on the media
server**.

Most browsers cannot decode AC-3 or E-AC-3. A media server then has to convert the sound (or the whole film) for every
viewer, which costs CPU, adds start-up delay and, for many home servers, is the main reason a film "buffers". This
library plays the original file as it is:

- the **picture** is copied, untouched, into an ordinary `<video>` element through Media Source Extensions (MSE);
- **sound the browser can play** (AAC, Opus, FLAC, MP3, and AC-3 where the browser has a decoder) is copied too;
- **AC-3 / E-AC-3 the browser cannot play** is decoded in WebAssembly (FFmpeg's decoder) and re-packed as FLAC,
  which every browser that needs this accepts through MSE.

Both tracks end up in the same `<video>` element, so the browser itself keeps sound and picture in sync and handles
seeking, pausing, speed, volume, picture-in-picture and the downmix to the speakers. Your own controls keep working on
the element as they always did.

```
 film.mkv / film.mp4 ──range requests──► demux (Mediabunny)
                                            ├─ picture ───────────────────────────────► SourceBuffer ┐
                                            └─ sound ─┬─ browser plays it ──── copy ──► SourceBuffer ├─► <video>
                                                      └─ AC-3 / E-AC-3 ── WASM decode ─► FLAC ─► SourceBuffer ┘
```

Sync is exact by construction: every fragment keeps the source's own timestamps (to one sample), and the tests check
that by decoding the produced FLAC back. A two-hour film played end to end shows no drift, and the JavaScript heap
grew by about 1 MB over the two hours.

## Browser support

| Browser | Status |
|---|---|
| Chrome, Edge (desktop) | **Tested**: the full browser test suite (Windows) |
| Brave (desktop) | **Tested**: playback and network reading (Windows) |
| Chrome on Android | **Tested**: E-AC-3 5.1 in Matroska and MP4, seeking (Android 17, Chrome 149) |
| Firefox | Not tested yet. The APIs it needs are there; Firefox cannot play HEVC through MSE, so HEVC films fail with `video-codec` |
| Safari (macOS), iPhone / iPad (iOS 17.1+) | Not tested yet. Safari decodes AC-3 / E-AC-3 itself, so it usually needs this library only for Matroska; the library then copies the sound. Uses `ManagedMediaSource` where `MediaSource` is missing |
| Browsers without MSE (older iPhones) | Reported as `unsupported` at once, so your app can fall back |

The picture codec must be one the browser plays through MSE (H.264 everywhere; HEVC, VP9, AV1 where the browser and
hardware support them). The library checks this when a film opens and reports `video-codec` if not.

**Sound:** AC-3 and E-AC-3 up to 5.1 are tested, including a layout change in the middle of a broadcast recording.
E-AC-3 with object audio (JOC) plays its 5.1 base; the objects are not rendered (FFmpeg does not decode them).
7.1 E-AC-3 is decoded by FFmpeg but not covered by the tests yet. DTS and TrueHD are not decoded: a track in those
codecs is listed as `unsupported`. Gaps in the source's sound and damaged sound frames are bridged with silence when
the sound is decoded here; copied sound is passed on as it is.

**Containers:** Matroska (`.mkv`, `.webm`) and MP4 (`.mp4`, `.m4v`, `.mov`). A file must have a picture track:
sound-only files are reported as `demux`.

## Install

From the [latest GitHub release](https://github.com/NadavM-Eng/eac3-web-player/releases/latest) (no build needed):

```
npm install https://github.com/NadavM-Eng/eac3-web-player/releases/download/v1.0.0/eac3-web-player-1.0.0.tgz
```

npm then installs from the npm registry `@mediabunny/ac3` and `@mediabunny/flac-encoder`, and `mediabunny` as a peer
dependency (npm 7 and later install it by itself; an app that already uses Mediabunny 1.66.5 or later shares its own
copy, so the codecs register where the player looks for them). The package is ES modules with TypeScript types for
the `bundler`, `node16` and `nodenext` module resolutions. It works with any bundler that handles dynamic `import()`;
it is used in production with Vite.

From source: `git clone`, `npm ci`, `npm run build`, then `npm pack` (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Quick start

```ts
import { Eac3Player } from 'eac3-web-player'

const video = document.querySelector('video')!
const player = new Eac3Player(video, 'https://media.example.com/films/film.mkv') // or a File / Blob

player.addEventListener('error', (e) => {
  const err = (e as CustomEvent).detail // an Eac3PlayerError: err.kind, err.message
  console.error(err.kind, err.message)
  player.destroy() // or player.retry(), see "Errors" below
})

await player.ready // the file is open and the first data is on its way (rejects on the same error)
await video.play()

player.audioTracks // [{ index, codec, channels, outputChannels, language, name, path: 'copy' | 'flac' | 'unsupported' }]
await player.setAudioTrack(1) // switch language while the picture keeps playing

// when you are done (another film, leaving the page):
player.destroy()
```

Seeking, pausing, speed and volume are done on the `<video>` element as usual (`video.currentTime = 600`).

### Use it only when a film needs it

The decoder and the FLAC encoder are about 1.5 MB together. A typical app plays most films as it always did and uses this library only for films the
browser cannot play by itself. `eac3-web-player/support` is a tiny entry that loads nothing else:

```ts
import { canPlayHere } from 'eac3-web-player/support'

// your own rule; canPlayType() is only a hint: Chromium answers "maybe" for codecs it cannot decode in a Matroska
// file, so the library's probeSupport() (below) decodes a test tone to be sure
const browserPlaysIt = filmPlaysNatively(film)

if (!browserPlaysIt && canPlayHere()) {
  const { Eac3Player } = await import('eac3-web-player') // loaded only now
  const player = new Eac3Player(video, fileUrl, { audioTrack: 0, startTime: resumeSeconds })
  player.addEventListener('error', () => {
    player.destroy() // gives the element back, empty
    fallBackToServerConversion() // see "Errors" below
  })
} else if (!browserPlaysIt) {
  fallBackToServerConversion()
} else {
  video.src = fileUrl
}
```

`canPlayHere()` is synchronous and cheap: it checks for a media source, WebAssembly SIMD and FLAC through MSE.
`probeSupport()` (from the main entry) also finds out whether the browser decodes AC-3 / E-AC-3 itself: it encodes a
short test tone with the bundled encoder and plays it silently, which takes up to a few seconds and loads the decoder
package. The player does the same check itself (`nativeAc3: 'auto'`) for films with AC-3 / E-AC-3 sound, so such a
film loads the decoder package once even where the browser then plays the sound itself; pass `nativeAc3: true` where
you know the browser decodes these codecs (Safari), or `false` where you know it does not.

## API

### `new Eac3Player(video, source, options?)`

- `video`: the `HTMLVideoElement` to play in. The player sets its `src` to a media source; `destroy()` gives the
  element back empty.
- `source`: an `http(s)` URL (read with range requests, see [What the server must do](#what-the-server-must-do)),
  or a `File` / `Blob` (for example from a file picker; nothing is uploaded).
- `options`:

| Option | Default | Meaning |
|---|---|---|
| `audioTrack` | first playable | which of the file's audio tracks to play (index among audio tracks only); by default the first track that is not `unsupported` |
| `startTime` | `0` | where to start, in seconds |
| `requestInit` | none | passed to every range request, e.g. `{ headers: { Authorization: '…' } }` or `{ credentials: 'include' }`; fixed for the player's life (for a token that expires, put it in the URL or make a new player) |
| `maxChannels` | device | most channels to output; by default the output device's channel count (2 on most laptops and headphones) |
| `nativeAc3` | `'auto'` | whether the browser decodes AC-3 / E-AC-3 itself: `true`, `false`, or `'auto'` to find out with a real decode |
| `cacheBytes` | 32 MiB | the reader's cache; also the minimum (less makes the picture and sound readers fetch bytes twice) |
| `networkRetries` | `5` | retries of a failed range request (exponential back-off, honours `Retry-After`) |
| `budgets` | see source | advanced, outside semver: override the buffer windows per track (`WindowBudget`) |
| `onSegment` | none | diagnostics, outside semver: called with every MP4 init segment and fragment the player produces |

### Properties

| Property | |
|---|---|
| `ready: Promise<void>` | the first opening: resolves when the file is open and feeding has started; rejects with an `Eac3PlayerError`, or with a `DOMException` named `AbortError` when `destroy()` comes first. It is not renewed by `retry()`: await the promise `retry()` returns instead |
| `state` | `'opening'`, `'ready'`, `'error'` or `'destroyed'` |
| `audioTracks` | every audio track of the file: `{ index, codec, channels, outputChannels, language, name, path, mime }`. `path` says how it is played: `'copy'` (the browser decodes it), `'flac'` (decoded here), `'unsupported'` |
| `audioTrack` | index of the track playing |
| `videoTrack` | `{ codec, width, height, mime }` of the picture, once open |
| `video`, `source` | what the player was made with |

### Methods

| Method | |
|---|---|
| `setAudioTrack(index): Promise<void>` | switches the sound while the picture keeps playing; resolves when the old sound is cleared and the new track queued. Rejects with an `audio-codec` error for an `unsupported` track, with a `DOMException` named `InvalidStateError` unless `state` is `'ready'`, and with the error itself if the switch fails (the player then goes to `'error'` too) |
| `retry(): Promise<void>` | after an error, starts again from the current position: feeding resumes, or, when the element or its media source failed, the media source is built anew. Resolves when playback can go on (at once when the player is not in `'error'`); rejects with the new `Eac3PlayerError` if it fails again (the player is then back in `'error'`, and an `error` event says the same), or with an `AbortError` when `destroy()` comes first |
| `stats(): PlayerStats` | diagnostics for a debug view, outside semver: buffered ranges, seconds buffered ahead per track, stream rates, `bytesRead`, `restarts`, last error |
| `destroy()` | stops reading and decoding, releases the file and its cache, removes the player's listeners from the element and leaves it empty for reuse. Call it when you stop using a player, also after an error you do not `retry()` |

### Events (the player is an `EventTarget`)

| Event | |
|---|---|
| `statechange` | `state` changed |
| `trackschange` | `audioTracks` or `audioTrack` changed |
| `error` | a `CustomEvent` whose `detail` is an `Eac3PlayerError`; the player is now in state `'error'` |
| `feed` | diagnostics, outside semver: reading started (at opening, after a seek or stall outside what is buffered, at `retry()`); `detail` has `from` and where each track resumed |

### Errors

`Eac3PlayerError` (its `name` is `'Eac3PlayerError'`; `cause` holds the original error where there is one) has a
`kind`. Later minor versions may add kinds, so give a `switch` on it a `default` branch.

| `kind` | Meaning | What to do |
|---|---|---|
| `unsupported` | no media source in this browser | play another way |
| `video-codec` | the browser cannot play the picture's codec through MSE | play another way |
| `audio-codec` | the chosen sound track can be neither copied nor decoded (DTS, TrueHD) | pick another track or play another way |
| `server` | the server does not answer range requests, hides `Content-Range` from the page, or the file changed | fix the server, or play another way |
| `network` | the network failed after the retries | `retry()` when the connection is back |
| `demux` | the file could not be read or understood | play another way |
| `decode` | the sound could not be decoded (a few damaged frames are bridged with silence first) | `retry()` or play another way |
| `quota` | the browser kept refusing data (memory pressure) | `retry()` |
| `media` | the `<video>` element or its media source failed (the browser's decoder, or a buffer that broke) | `retry()` once (it builds the media source anew), then play another way |

A robust app calls `destroy()` and falls back to its old playback path (server conversion) on any error that `retry()`
cannot fix.

### Stability

Version 1 keeps the constructor, the options except `budgets` and `onSegment`, the properties, the methods, the
`statechange`, `trackschange` and `error` events, `Eac3PlayerError`, `canPlayHere()` and `probeSupport()` compatible.
The diagnostics (`stats()`, the `feed` event, `budgets`, `onSegment`) may change in a minor version.

## What the server must do

The film is read in exact byte ranges (`Range: bytes=a-b`), each byte about once. Any static file server, CDN or media
server that streams the original file works if it:

- answers range requests with `206 Partial Content` (a `200` with the whole file is reported as `server`);
- keeps the file in place while it plays (a replaced file is reported as `server`: detected with `If-Range` on the
  page's own origin, and by a changed total size in `Content-Range` anywhere);
- when the page is on another origin: allows it (`Access-Control-Allow-Origin`) and exposes the size with
  `Access-Control-Expose-Headers: Content-Range`. Without that, the size is taken from a `HEAD` request's
  `Content-Length`, and if that fails too, the error message names the missing header.

Cross-origin reads carry only a `Range` header, which needs no CORS preflight. Headers you add in `requestInit` (such
as `Authorization`) do need one: the server must answer `OPTIONS` with `Access-Control-Allow-Headers` naming them, and
should send `Access-Control-Max-Age`, or each read may cost an extra round trip. With `credentials: 'include'` it must
also send `Access-Control-Allow-Credentials: true` and name the page's origin instead of `*`. Timeouts, `408`, `429`,
`5xx` and broken connections are retried (`Retry-After` is honoured, up to 30 s); a request that breaks off resumes
where its bytes stopped.

### Content Security Policy

If your page sends a CSP, it must allow:

- `script-src 'wasm-unsafe-eval'` (the decoder is WebAssembly);
- `worker-src blob:` (the decoder and the FLAC encoder run in workers started from `blob:` URLs). For a stricter
  policy, serve `mediabunny-ac3.worker.js` and `mediabunny-flac-encoder.worker.js` (in those packages' `dist/bundles/`)
  yourself and set `globalThis[Symbol.for('@mediabunny/ac3:workerUrl')]` and
  `globalThis[Symbol.for('@mediabunny/flac-encoder:workerUrl')]` to their URLs before the first film opens;
- `media-src blob:` (the `<video>` plays a media source);
- `connect-src` for the film's origin (it is read with `fetch`).

## Limits

- **Memory.** Ahead of the playhead: the sound up to 8 MiB (about 40 s of 5.1 decoded to FLAC, at most 60 s) and the
  picture as many seconds as the sound (at most 100 MB); behind it, up to 20 MB of picture and 2 MiB of sound for short
  seeks back; up to 24 MB of picture and 2 MiB of sound waiting to be appended; and a 32 MiB read cache. The MSE
  buffers live outside the JavaScript heap; the heap stays around 70 MB.
- **CPU.** Decoding 5.1 E-AC-3 and encoding FLAC takes a few percent of one desktop core; it runs ahead of playback
  in short bursts.
- **Start-up** takes about 1 s on a fast connection. A read is used once it has arrived in full, and reads grow to
  8 MiB while a film plays sequentially, so on a slow link the first picture can take several seconds (about 12 s at
  10 Mbps for a 6 Mbps film).
  The first film with sound decoded here also loads the decoder (about 1.5 MB, cached by the browser afterwards).
- **Remote playback.** On Safari / iOS (`ManagedMediaSource`) the element's remote playback (AirPlay) is turned off,
  which `ManagedMediaSource` requires.
- **Not handled:** live or still-growing files, HLS / DASH manifests, sound-only files, subtitle tracks (show them
  with your own renderer; the player ignores them), DRM.
- **Sound quality.** The decoder outputs floating-point samples; FLAC stores them as 24-bit integers. That is far
  below audibility but not bit-exact. Surround is downmixed to the device's channels with the film's own mix levels.

## Licences

- This library's own code: **MIT** ([LICENSE](LICENSE)).
- Its dependencies keep their own licences: Mediabunny and its extensions are **MPL-2.0**; the AC-3 decoder inside
  `@mediabunny/ac3` is **FFmpeg (LGPL-2.1-or-later)**; the FLAC encoder contains **libFLAC (BSD-3-Clause)**.
  [THIRD-PARTY.md](THIRD-PARTY.md) has the details, the links to FFmpeg's exact source, patch and C bridge, and what
  an app that ships this library needs to do.

**Patents.** AC-3 and E-AC-3 are names of audio codecs; this project is not affiliated with or endorsed by any codec
licensor. The library decodes these formats, and encodes half-second AC-3 and E-AC-3 test tones for its native-decode check
(skipped with `nativeAc3: true` or `false`). Patents on AC-3 have expired in many countries; patents on E-AC-3 may
still apply in some. Whether you need a licence where you distribute your app is for you to check. This is not legal
advice.

## More

- [CONTRIBUTING.md](CONTRIBUTING.md): building, the test films, the unit and browser tests.
- [CHANGELOG.md](CHANGELOG.md): what changed in each version.
- [docs/DESIGN.md](docs/DESIGN.md): how it works, the decisions behind it, and how it is tested.
- Try it locally: `npm run demo` opens a page where you can drop a film from your computer (it never leaves the
  page), switch sound tracks and watch what the player does.
