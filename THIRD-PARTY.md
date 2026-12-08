# Third-party components

eac3-web-player's own code is MIT ([LICENSE](LICENSE)). It uses three packages from the npm registry: two
dependencies at exact versions, and Mediabunny as a peer dependency (1.66.5 or a later 1.x). **None of their code is
copied into this package**: `dist/` imports them by name, and your bundler or npm puts them next to it. The versions
below are the ones this release is tested with.

| Component | Version | Licence | Used for | Source |
|---|---|---|---|---|
| [Mediabunny](https://github.com/Vanilagy/mediabunny) | 1.66.5 | MPL-2.0 | reading MKV/MP4, writing fragmented MP4 | [tag v1.66.5](https://github.com/Vanilagy/mediabunny/tree/v1.66.5) |
| [@mediabunny/ac3](https://github.com/Vanilagy/mediabunny/tree/v1.66.5/packages/ac3) | 1.66.5 | MPL-2.0; contains FFmpeg (LGPL-2.1-or-later) | AC-3 / E-AC-3 decoding; encoding half-second test tones to find out whether the browser decodes these codecs itself | [packages/ac3 at v1.66.5](https://github.com/Vanilagy/mediabunny/tree/v1.66.5/packages/ac3) |
| [@mediabunny/flac-encoder](https://github.com/Vanilagy/mediabunny/tree/v1.66.5/packages/flac-encoder) | 1.66.5 | MPL-2.0; contains libFLAC (BSD-3-Clause) | FLAC encoding of decoded sound | [packages/flac-encoder at v1.66.5](https://github.com/Vanilagy/mediabunny/tree/v1.66.5/packages/flac-encoder) |

All three are used unmodified. Their licence texts are in their npm packages (`LICENSE`, and `licenses/` for FFmpeg
and libFLAC).

## FFmpeg inside @mediabunny/ac3 (LGPL-2.1-or-later)

The AC-3 / E-AC-3 decoder is FFmpeg's `libavcodec`, compiled to WebAssembly. The same build also holds FFmpeg's AC-3
encoder, which the player uses only for the short test tones of its native-decode check (`nativeAc3: 'auto'`, and
`probeSupport()`); set `nativeAc3: true` or `false` to skip that check. Upstream states that the build enables no
GPL, version 3 or nonfree components. Exactly what it was built from, for version 1.66.5:

- **FFmpeg source:** commit
  [`60a2818f76dcd1fee3155b1791304af104a0fc1b`](https://github.com/FFmpeg/FFmpeg/commit/60a2818f76dcd1fee3155b1791304af104a0fc1b)
  (`n9.1-dev-2902-g60a2818f76d`), from <https://github.com/FFmpeg/FFmpeg>.
- **Patch applied to it:**
  [`patches/ffmpeg-ac3-encoder-audio-frame-queue.patch`](https://github.com/Vanilagy/mediabunny/blob/v1.66.5/packages/ac3/patches/ffmpeg-ac3-encoder-audio-frame-queue.patch)
  (also inside the npm package, under `patches/`).
- **The C bridge** between JavaScript and FFmpeg's API:
  [`src/bridge.c`](https://github.com/Vanilagy/mediabunny/blob/v1.66.5/packages/ac3/src/bridge.c)
  (also inside the npm package, under `src/`).
- **Build commands and compiler:** the
  ["Building and development" section of the package README at v1.66.5](https://github.com/Vanilagy/mediabunny/blob/v1.66.5/packages/ac3/README.md#building-and-development),
  Emscripten 4.0.21 (`d6f42310010ddec0753a69bab01a4b33aae255b7`).
- **The resulting WebAssembly binary**, SHA-256
  `490fb5ba2d4e0dd8d49762f969e831191c1f2ad636b0658fea44e6950893a1d2`.
- **FFmpeg's licence:** `licenses/ffmpeg/` in the npm package (LGPL-2.1 text and FFmpeg's `LICENSE.md`).

### Using a modified FFmpeg

The decoder runs in its own Web Worker, from a separate script (`dist/bundles/mediabunny-ac3.worker.js` in the npm
package; by default the same code is started from a `blob:` URL). To use your own build of FFmpeg:

1. Rebuild the worker with the steps linked above, from your modified FFmpeg.
2. Either host your `mediabunny-ac3.worker.js` and point the decoder to it before the first film opens:

   ```js
   globalThis[Symbol.for('@mediabunny/ac3:workerUrl')] = '/path/to/your/mediabunny-ac3.worker.js'
   ```

   or replace the whole package with your build, with npm's `overrides` in your app's `package.json`:

   ```json
   { "overrides": { "@mediabunny/ac3": "file:../my-mediabunny-ac3" } }
   ```

eac3-web-player only calls `registerAc3Decoder()` and `registerAc3Encoder()` from the package, so either way works
without changing this library.

### If you ship an app that includes this library

When your app bundles these packages and you distribute it (a web site that serves the code to its visitors counts),
the licences ask roughly this of you:

- **Notices.** Tell your users that the app contains FFmpeg (LGPL-2.1-or-later), Mediabunny (MPL-2.0) and libFLAC
  (BSD-3-Clause), with their licence texts, for example on an "About" or "Licences" page. The texts are in the npm
  packages (`LICENSE`, `licenses/ffmpeg/`, `licenses/libflac/`).
- **FFmpeg's source (LGPL-2.1 section 6).** Make the corresponding source available to everyone who gets the
  decoder: FFmpeg at the commit above, the patch, `bridge.c` and the build steps. The surest way is to offer them
  from the same place as your app, for example a source archive or a mirror you control linked from your licence
  page; another is a written offer, valid for three years, to provide them. Links to upstream pages alone may not
  be enough, since you do not control them.
- **Mediabunny's source (MPL-2.0).** Say where its source is (the tag above); you need to publish your changes only if
  you change Mediabunny's own files.
- **Replaceable and debuggable (LGPL-2.1 section 6).** Keep the decoder replaceable as described above (a bundler
  that inlines the worker into your own chunks still leaves the worker URL setting in place), and do not forbid, in
  your app's terms, modifying it for one's own use or reverse engineering it to debug such modifications.

This is a summary of what the licences ask, not legal advice.

## libFLAC inside @mediabunny/flac-encoder (BSD-3-Clause)

Used only where the browser cannot encode FLAC itself (no browser can today). Built from libFLAC commit
[`3f1ecff843dd1b8c07fbb5f59425a4ec71fe4f6c`](https://github.com/xiph/flac/commit/3f1ecff843dd1b8c07fbb5f59425a4ec71fe4f6c)
(`1.5.0-27-g3f1ecff8`), unmodified, with the package's own
[`src/bridge.c`](https://github.com/Vanilagy/mediabunny/blob/v1.66.5/packages/flac-encoder/src/bridge.c). Its licence text is in the npm
package under `licenses/libflac/`. BSD-3-Clause asks that the copyright notice
and licence text go with redistributed binaries: an app's licence page covers it.

## Development tools

The tests and the build use Vite, Vitest, Playwright, TypeScript and oxlint (devDependencies; not part of the
package). The test films are generated with [FFmpeg](https://ffmpeg.org/) on the developer's machine and never
committed.
