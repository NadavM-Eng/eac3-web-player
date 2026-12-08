# Contributing and developing

Issues and pull requests are welcome. Please describe what you saw (browser and version, the film's container and
codecs, `player.stats()` and any error `kind`), never attach copyrighted films, and keep the change small and tested.

## Set up

You need Node.js 24 and npm, and [FFmpeg](https://ffmpeg.org/download.html) (`ffmpeg` and `ffprobe` on `PATH`) for the
test films, built with libx264, libx265, libvpx (VP9) and libsvtav1, as the common "full" builds are.

```
git clone https://github.com/NadavM-Eng/eac3-web-player.git
cd eac3-web-player
npm ci
npm run setup                    # once per clone, see below
npx playwright install msedge    # or: chrome. The tests need a browser with H.264 (Playwright's Chromium has none).
                                 # Edge is already there on Windows; on Linux and macOS this step needs admin rights.
npm run media                    # generates the test films into media/ (about 100 MB, a few minutes)
```

`npm run setup` does two things, both inside this clone only:

- points git at `.githooks/`, whose hooks run `tools/privacy-check.mjs` on every commit and commit message (local
  paths, email and IP addresses, credentials). Put words private to you, such as your name or your server's address,
  in `.privacy-local` (git-ignored; the format is described at the top of the tool).
- installs a guard in `node_modules/playwright-core` that launches every test browser headless and muted, so the tests
  never open windows or play sound on a machine someone is using. `playwright.config.ts` installs it too, so
  Playwright's `--headed`, `--ui` and `--debug` show nothing until you set `EWP_ALLOW_HEADED=1` (on a machine of your
  own).

## Build

```
npm run build      # ES modules into dist/, type declarations into dist/types/
npm pack           # builds first, then writes eac3-web-player-<version>.tgz
```

`package.json` has `"private": true` so the package cannot be published to the npm registry by accident; releases
are `.tgz` files attached to GitHub releases.

## Check

```
npm run typecheck
npm run lint
npm test                  # unit tests (Vitest): pure logic, the HTTP range reader, AC-3 header parsing, layouts
npm run test:browser      # the browser tests in headless Edge (about 6 minutes)
npm run demo              # a page to try films from your own computer: http://127.0.0.1:5711/demo.html
```

The browser tests start their own static file server for `media/` (port 5712, `EWP_TEST_PORT` to change it), which
answers range requests as a media server would. Projects: `edge` (default), `chrome`, `firefox`, `webkit`; run one
with `npx playwright test --project=chrome`. On Windows, Playwright's WebKit has no Media Source Extensions: only the
`unsupported` test runs there.

Heavier tests are opt-in:

- `node tools/make-media.mjs --long` adds a two-hour film (about 120 MB) and a 6 Mbps film (about 270 MB). With them,
  the network-failure test, the CPU test and `reading.spec.ts` (each byte read once, no restarts on a 10 Mbps link)
  run instead of being skipped.
- `EWP_LONG=1 npx playwright test long.spec.ts --project=edge --workers=1` plays the two-hour film at normal speed
  and checks there is no drift and no memory growth (two hours).
- `perf.spec.ts` measures CPU; run it with `--workers=1` on an otherwise idle machine.

## How the code is organised

| Path | |
|---|---|
| `src/player.ts` | `Eac3Player`: opens the file, plans each track (copy / FLAC / unsupported), the two feeders, seeking, stalls, track switches, errors |
| `src/support.ts` | `canPlayHere()` and the small checks it is made of |
| `src/source/httpSource.ts` | exact byte-range reads with retries, `If-Range`, and the server-setup errors |
| `src/mse/` | the SourceBuffer queue (`trackBuffer.ts`) and the buffer windows, feeding and seek rules (`window.ts`) |
| `src/audio/` | AC-3 header parsing, speaker layouts and downmix, retiming of copied sound |
| `src/fragmented.ts` | writes the fragmented MP4 (init segment and fragments) each SourceBuffer receives |
| `src/nativeProbe.ts` | finds out whether the browser decodes AC-3 / E-AC-3 itself |
| `test/unit/`, `test/browser/`, `test/pages/` | unit tests, browser tests and the pages they drive |
| `tools/` | test-film generator, privacy check, browser guard |
| `docs/DESIGN.md` | how it works and why |

The rules that keep sound and picture together (`src/mse/window.ts`) are pure functions with unit tests; a change
there needs a test that fails without it.
