// The native-decoding check (plan D14): it must say yes for a codec the browser really decodes (AAC, the control)
// and agree with the player's choice for AC-3 / E-AC-3. The result for AC-3 here is recorded, not assumed.
import { expect, test } from '@playwright/test'

test('the real-decode check: AAC yes (control), AC-3 / E-AC-3 recorded and used by the player', async ({ page, browserName }, info) => {
  test.skip(browserName === 'webkit', 'Playwright WebKit on Windows has no Media Source Extensions')
  await page.goto('/native.html')
  await page.waitForSelector('body[data-ready="1"]', { state: 'attached' })
  const r = await page.evaluate(async () => {
    const n = (window as unknown as { native: { probeNativeAudio(c: string): Promise<boolean>; probeSupport(): Promise<Record<string, boolean>> } }).native
    return { aac: await n.probeNativeAudio('aac'), support: await n.probeSupport() }
  })
  info.annotations.push({ type: 'native AC-3 / E-AC-3', description: `${r.support.nativeAc3} / ${r.support.nativeEac3}` })
  expect(r.aac, 'the check recognises a codec the browser decodes').toBe(true)
  expect(typeof r.support.nativeAc3).toBe('boolean')
  // the player follows the check: on a browser without the decoder the sound goes the FLAC way
  await page.goto('/player.html')
  await page.waitForSelector('body[data-ready="1"]')
  const tracks = await page.evaluate(() => (window as unknown as { ewp: { open(u: string): Promise<{ tracks: Array<{ path: string }> }> } }).ewp.open('/h264-eac3-51.mkv'))
  expect(tracks.tracks[0]?.path).toBe(r.support.nativeEac3 ? 'copy' : 'flac')
})
