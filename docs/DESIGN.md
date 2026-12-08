# How eac3-web-player works

This note is for people who want to change the library or understand its choices. The README describes how to use
it.

## The idea

Browsers already play video well: they keep sound and picture together, handle seeking, speed, volume, picture in
picture and output latency (Bluetooth included). The one thing most of them cannot do is decode AC-3 / E-AC-3. So the
library changes as little as possible: it feeds the browser's own pipeline through Media Source Extensions (MSE) and
only replaces the part the browser lacks.

```text
 HTTP range reads ──► demux (Mediabunny): picture packets and sound packets, read side by side
                         │                    │
                         │        browser decodes it? ──yes──► copy
                         │                    │ no (AC-3 / E-AC-3)
                         │          WASM decode (FFmpeg) ──► FLAC encode (libFLAC)
                         ▼                    ▼
              fragmented MP4 (copy)   fragmented MP4 sound
                         ▼                    ▼
                 SourceBuffer picture  SourceBuffer sound
                         └──────► <video> ◄───┘   the browser keeps them in sync
```

There is no clock in the library. An earlier design that played decoded sound through Web Audio beside a muted
`<video>` was rejected: it would have had to re-implement drift correction, stalls and speed changes, and it would
lose the browser's handling of output latency.

## Decisions

| Topic | Choice | Why |
|---|---|---|
| Sound output | FLAC in fragmented MP4, appended to an audio SourceBuffer | every browser that lacks AC-3 accepts FLAC through MSE; lossless apart from storing the decoder's float samples as 24-bit integers |
| Timestamps | every fragment keeps the source's own timestamps, to one sample; copied sound from Matroska is re-timed from sample counts (Matroska stores whole milliseconds, which made copied AAC drift by 31 ms per second) | exact sync by construction; the tests decode the produced FLAC back and check each test beep's position |
| Channels | decode to at most the output device's channel count (`AudioContext.destination.maxChannelCount`), downmixing with the stream's own centre and surround levels | keeps dialogue, follows the film's own mix, and makes the sound 3-4x smaller for the small audio buffer quota |
| Native first | a track is decoded here only when a real decode test shows the browser cannot: a half-second tone is encoded, appended to a hidden, muted element through the same kind of media source, and counts as decoded when the element plays on and (where the browser counts them) reports decoded audio bytes | `isTypeSupported` and friends report presence, not decoding |
| Reading | exact byte ranges (`bytes=a-b`) through Mediabunny's cache (32 MiB minimum); a broken request resumes where it stopped | Mediabunny's own URL reader asks for open-ended ranges and throws most of what arrives away (1.66x the file read). Handing ranges on as streams would start sooner on slow links, but Mediabunny then asks again for bytes still arriving (1.6x); not done yet |
| Buffers | windows in bytes and seconds per track: sound up to 8 MiB ahead (browsers allow about 12 MiB per audio SourceBuffer), picture as many seconds ahead as the sound (at most 100 MB) | the two readers stay at the same place in the file, so each byte is fetched once; no quota errors |
| Feeding | the sound reader may not run more than 2 s past the picture reader; the picture never waits for the sound reader, only its window follows the sound's | a picture fragment must always be able to close at its next key frame, or the two could wait on each other |
| Seeks and stalls | a pure rule (`src/mse/window.ts`, unit-tested) decides per track whether the feeders must start over at the playhead | the many edge cases (key frames before the target, data dropped behind the playhead, a group of pictures still being read) are easy to get wrong |
| Errors | typed `error` events with a kind; never silent; the host picks its fallback | a library cannot know what the host does instead |
| Loading | the decoder and the FLAC encoder load when a sound track is decoded here (and the codec package once for the native check of a film with AC-3 / E-AC-3 sound) | films with other sound never need them |
| Names | codec names only (AC-3, E-AC-3); no trademarks in the name or the documentation | trademark law |

## Not in this library

Video codecs no browser decodes (MPEG-2, VC-1), DTS and TrueHD sound, subtitles (Mediabunny reads no subtitle tracks;
hosts render them themselves), live or still-growing files, encrypted media, AVI and MPEG-TS.

## How it is tested

- **Unit tests** (Vitest, Node): the buffer-window, feeding and seek rules; the SourceBuffer queue against a fake
  SourceBuffer; the HTTP range reader against a fake server (retries, resumes, wrong answers, replaced files, CORS);
  AC-3 header parsing against real streams.
- **Browser tests** (Playwright, headless and muted): generated films with a frame counter and a beep on every whole
  second, one per codec and layout; the FLAC the player produces is decoded back and every beep must land on its
  second. Damaged frames, gaps, long key-frame intervals, track switches during seeks, network failures, slow links,
  `destroy()` at every stage.
- **Long run** (opt-in): a two-hour film at normal speed, checked for drift and memory growth.
- **Reading** (opt-in): a 6 Mbps film must be read once, with no restarts on a 10 Mbps link.

Some test files and comments carry labels from the library's development: `a2-*` and `a3-*` are the first experiments
(the decoder alone, then decoded sound through MSE beside a copied picture), and "review 3" to "review 6" are the
independent code reviews whose findings a test guards against.
