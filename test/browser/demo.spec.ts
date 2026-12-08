// The demo page as a person uses it: a film chosen with the file picker (a local file, read as a Blob) plays, its
// sound tracks are listed and can be switched, and the status panel fills in. Saves a screenshot for a look.
import { expect, test } from '@playwright/test'

test('demo: a local film plays, tracks switch, the status panel fills in', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.goto('/demo.html')
  await page.waitForSelector('body[data-ready="1"]')
  await page.locator('#file').setInputFiles('media/h264-aac-plus-eac3.mkv')
  await expect(page.locator('#state')).toHaveText('ready', { timeout: 15_000 })
  await expect(page.locator('#tracks button')).toHaveCount(2)
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).currentTime > 2, null, { timeout: 15_000 })
  await page.locator('#tracks button').nth(1).click()
  await expect(page.locator('#tracks button').nth(1)).toHaveAttribute('aria-pressed', 'true')
  await page.waitForFunction(() => (document.getElementById('v') as HTMLVideoElement).currentTime > 5, null, { timeout: 15_000 })
  await expect(page.locator('#sound')).toContainText('FLAC')
  await expect(page.locator('#error')).toBeHidden()
  await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).pause())
  await page.screenshot({ path: '.output/demo.png' })
})
