// Guard for a development machine someone is using (run by playwright.config.ts before any test, and by `npm run setup`): makes every Playwright browser
// launch in this repository headless and muted, whatever a test or script asks for. It wraps playwright-core's
// launch functions in node_modules (on the browser types exported by playwright-core's entry, which the test runner uses too); nothing outside this repository is touched. Set EWP_ALLOW_HEADED=1 only on a
// machine of your own where a visible window is wanted.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MARK = '/* eac3-web-player quiet-browsers guard */'
const target = join('node_modules', 'playwright-core', 'index.js')

const guard = `
${MARK}
;(() => {
  if (process.env.EWP_ALLOW_HEADED === '1') return
  const proto = module.exports.chromium && Object.getPrototypeOf(module.exports.chromium)
  if (!proto) return
  const quiet = (name, o = {}) => {
    const args = [...(o.args || [])]
    if (!args.includes('--mute-audio')) args.push('--mute-audio')
    const out = { ...o, headless: true, args, devtools: false }
    if (name === 'firefox') out.firefoxUserPrefs = { ...(o.firefoxUserPrefs || {}), 'media.volume_scale': '0.0' }
    return out
  }
  for (const fn of ['launch', 'launchPersistentContext', 'launchServer']) {
    const orig = proto[fn]
    if (typeof orig !== 'function') continue
    proto[fn] = function (...a) {
      const i = fn === 'launchPersistentContext' ? 1 : 0
      a[i] = quiet(this.name(), a[i])
      return orig.apply(this, a)
    }
  }
})();
`

if (!existsSync(target)) {
  console.log('quiet-browsers: playwright-core not installed yet, nothing to guard')
} else {
  const src = readFileSync(target, 'utf8')
  if (src.includes(MARK)) {
    // already in place
  }
  else {
    writeFileSync(target, src + guard)
    console.log('quiet-browsers: every browser launch is now headless and muted')
  }
}
