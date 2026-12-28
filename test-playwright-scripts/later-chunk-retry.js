/*
 * Verifies that a chunk loaded after the first view survives a dropped
 * request (docs/first-load.md "The bundle"). Every request for the settings
 * chunk is answered 404 at first, as during the idle fetch after the reveal.
 *
 *  1. Opening Settings then says it did not load, over a page that is
 *     otherwise untouched.
 *  2. Once the chunk can be had again, Settings opens by itself, with no
 *     reload. (Chromium remembers a failed `import()`, so this fails if one
 *     was attempted too early.)
 *
 * Needs a running server with a built webapp (see lib.js).
 *
 * Run: node test-playwright-scripts/later-chunk-retry.js
 */
import { check, finish, origin, requirePlaywright, SHOTS } from './lib.js'

const { chromium } = requirePlaywright()
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  let broken = true
  let refused = 0
  await page.route(/SettingsDialog-.*\.js/, (route) => {
    if (!broken) return route.continue()
    refused++
    return route.fulfill({ status: 404, body: '' })
  })
  await page.goto(origin)
  await page.waitForFunction(() => document.getElementById('boot') === null)
  await page.waitForTimeout(3_500)
  check('the idle fetch asked for the chunk', refused > 0, String(refused))
  check('the page is unharmed', !(await page.innerText('body')).includes('Something went wrong'))

  await page.getByRole('button', { name: 'yaac menu' }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  const failure = page.getByText('This part of the page did not load')
  await failure.waitFor({ timeout: 10_000 })
  check('Settings says it did not load', await failure.isVisible())
  check('the page behind it stays', !(await page.innerText('body')).includes('Something went wrong'))
  await page.screenshot({ path: `${SHOTS}/later-chunk-failed.png` })

  broken = false
  await page.getByText('General', { exact: true }).first().waitFor({ timeout: 10_000 })
  check('Settings opens by itself once the chunk is there', await failure.count() === 0)
  await page.screenshot({ path: `${SHOTS}/later-chunk-recovered.png` })
} finally {
  await browser.close()
}
finish()
