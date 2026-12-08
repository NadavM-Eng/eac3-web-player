// Guards the project setup itself: each Playwright project really runs the engine it is named after.
import { expect, test } from '@playwright/test'

test('the project runs the engine it is named after', async ({ page, browserName }, info) => {
  await page.goto('/index.html')
  const ua = await page.evaluate(() => navigator.userAgent)
  const engine = /Firefox\//.test(ua) ? 'firefox' : /Edg\//.test(ua) ? 'edge' : /Chrome\//.test(ua) ? 'chromium' : 'webkit'
  const expected: Record<string, [string, string]> = { edge: ['chromium', 'edge'], chrome: ['chromium', 'chromium'], firefox: ['firefox', 'firefox'], webkit: ['webkit', 'webkit'] }
  const [name, uaName] = expected[info.project.name]!
  expect(browserName).toBe(name)
  expect(engine).toBe(uaName)
})
