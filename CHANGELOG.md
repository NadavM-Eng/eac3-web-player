# Changelog

All notable changes. Versions follow [Semantic Versioning](https://semver.org/); what version 1 keeps compatible is listed under
"Stability" in the README.

## 1.0.1 (2026-12-22)

- Fixed: sound copied from Matroska files that keep several frames in one block (Opus as mkvmerge writes it) crackled,
  broke up or went silent for good, from a moment that depended on where playback, a seek or a track switch started.
  Mediabunny 1.66.5 gave the last frames of a cluster no duration and then stretched every later packet; both are
  fixed there in 1.66.7. The codec packages move to 1.66.8 and the `mediabunny` peer is now `>=1.66.7 <2`.

## 1.0.0 (2026-12-08)

First public release.

- `Eac3Player`: plays a Matroska or MP4 film from a URL (exact byte ranges) or a `File` / `Blob` in a `<video>`
  element. The picture and any sound the browser plays are copied; AC-3 / E-AC-3 the browser cannot decode is decoded
  in WebAssembly and re-packed as FLAC. Exact timestamps (to one sample), seeking, audio-track switching while playing,
  downmix to the device's channels, retries, `retry()` after errors, `stats()` for debug views.
- `canPlayHere()` (also from `eac3-web-player/support`, which loads nothing else) and `probeSupport()`.
- Changes since 0.1.3:
  - a request that breaks off resumes where its bytes stopped, and the retry count starts over whenever bytes arrive;
    an expired redirect target is left for the original address;
  - films on another origin need no CORS preflight (`If-Range` only on the page's own origin; a replaced file is
    also caught by its changed size); weak ETags are never used; `Retry-After` up to 30 s, HTTP dates read;
  - `mediabunny` is a peer dependency, so an app and the codecs share one copy;
  - types for the `bundler`, `node16` and `nodenext` resolutions; `main`, `module`, `types` and `default` fields;
  - a SourceBuffer failure is a `media` error and `retry()` builds the media source anew; `retry()` rejects when it
    fails again; error kinds come only from recognised causes (no more `network` for any `TypeError`); `setAudioTrack` reports
    its failures (and `InvalidStateError` when the player is not ready); a sound track is offered for decoding only
    where FLAC through MSE and WebAssembly SIMD are there;
  - the decoder and the FLAC encoder load only when a sound track is decoded here;
  - `Eac3PlayerError` has a `name` and a `cause`; `destroy()` gives back the element's remote-playback setting.
- Documentation for strangers: browser support, API, errors, stability, what the server must do, Content Security
  Policy, limits, licences and the exact FFmpeg source behind the decoder ([THIRD-PARTY.md](THIRD-PARTY.md)).
- The privacy check used by the git hooks is generic; private words live in a git-ignored `.privacy-local`.

## 0.1.3 (2026-12-07)

- Each byte of the film is read once at real bitrates: the picture's buffer window is no longer longer than the
  sound's, and fragments waiting to be appended count as buffered (was about twice the bytes at 6 Mbps).
- No restarts while a group of pictures is still being read during a stall (on a link not much faster than the film
  the reading restarted every 0.7 s).
- A 6 Mbps test film and a reading test.

## 0.1.2 (2026-12-07)

- A server error while opening keeps its kind `server` (was reported as `demux`).

## 0.1.1 (2026-12-07)

- Every audio sample the player makes is closed (Mediabunny warned about collected ones).

## 0.1.0 (2026-12-07)

- First package build for a host app: ES modules and type declarations, the `./support` entry, `stats().bytesRead`.
