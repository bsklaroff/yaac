/*
 * Verifies the webapp pads its chrome by non-zero `env(safe-area-inset-*)`,
 * as the iPhone app's web view reports them (ios/README.md "Layout"): an
 * iPhone 14 portrait (390x844, top 47 / bottom 34) and landscape (844x390,
 * left/right 47, bottom 21). Insets are injected with CDP's
 * Emulation.setSafeAreaInsetsOverride, so `env()` itself resolves non-zero;
 * nothing in the page is patched. Checks that the env() values reached the
 * page, and that the screen showing and its visible content stay inside the
 * safe area and off the home indicator. Then checks the settings dialog, which
 * is portaled outside the shell, the same way. In portrait it also opens New
 * workspace, for the pane screen, and checks it at rest and with a faked soft
 * keyboard, which the screen must sit flush on.
 * Screenshots go to $SCREENSHOT_DIR (default /tmp/yaac-shots).
 *
 * Needs a running server with at least one project (see lib.js):
 *   node test-playwright-scripts/ios-safe-area-test.js
 */
import { SHOTS, api, check, finish, openMenuItem, origin, requirePlaywright } from './lib.js'

const { chromium } = requirePlaywright()
const project = (await api('/project/list'))[0]?.name
if (!project) throw new Error('no project — add one first')

/** The empty top edge `safe-area-inset` lets a screen sit into the inset by. */
const TOP_SLACK = 6
/** How far up from the display's bottom edge the home indicator reaches, in
 *  both orientations. The bottom inset is larger, and may be used down to it. */
const INDICATOR = 13

/** Whether a box stays off the home indicator and inside the other insets,
 *  the top one less `topSlack`. The top is rounded up, since a header's 1px
 *  border puts its centred controls half a pixel high. */
const clears = (r, insets, viewport, topSlack = 0) =>
  Math.ceil(r.top) >= Math.max(0, insets.top - topSlack) && r.left >= insets.left
    && r.right <= viewport.width - insets.right && r.bottom <= viewport.height - INDICATOR

/** The screen showing: hidden phone screens are inert. */
const SCREEN = '.safe-area-inset:not([inert])'

/*
 * In the page: an element's box inside any inset border, and the extent of
 * its visible content: each leaf clipped to the scrolling boxes it sits in.
 */
function measure(selector) {
  const root = document.querySelector(selector)
  const inner = (e) => {
    const r = e.getBoundingClientRect()
    const st = getComputedStyle(e)
    return {
      top: r.top + parseFloat(st.borderTopWidth),
      left: r.left + parseFloat(st.borderLeftWidth),
      bottom: r.bottom - parseFloat(st.borderBottomWidth),
      right: r.right - parseFloat(st.borderRightWidth),
    }
  }
  const visibleRect = (e) => {
    const r = e.getBoundingClientRect()
    let v = { top: r.top, left: r.left, bottom: r.bottom, right: r.right }
    for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) {
      if (getComputedStyle(a).overflow === 'visible') continue
      const c = inner(a)
      v = {
        top: Math.max(v.top, c.top), left: Math.max(v.left, c.left),
        bottom: Math.min(v.bottom, c.bottom), right: Math.min(v.right, c.right),
      }
    }
    return v
  }
  const rects = [...root.querySelectorAll('button, a, input, textarea, select, h1, h2, span, svg')]
    .filter((e) => getComputedStyle(e).visibility !== 'hidden' && !e.closest('.sr-only'))
    .map(visibleRect)
    .filter((r) => r.right > r.left && r.bottom > r.top)
  return {
    root: inner(root),
    content: {
      top: Math.min(...rects.map((b) => b.top)),
      left: Math.min(...rects.map((b) => b.left)),
      bottom: Math.max(...rects.map((b) => b.bottom)),
      right: Math.max(...rects.map((b) => b.right)),
    },
  }
}

const cases = [
  { name: 'portrait', viewport: { width: 390, height: 844 }, insets: { top: 47, bottom: 34, left: 0, right: 0 } },
  { name: 'landscape', viewport: { width: 844, height: 390 }, insets: { top: 0, bottom: 21, left: 47, right: 47 } },
]

const browser = await chromium.launch()
try {
  for (const { name, viewport, insets } of cases) {
    const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 3 })
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets })
    await page.goto(origin)
    await page.waitForSelector('#root *', { timeout: 20_000 })
    await page.waitForTimeout(1500)

    const env = await page.evaluate(() => {
      const el = document.createElement('div')
      el.style.cssText = 'position:fixed;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'
      document.body.append(el)
      const s = getComputedStyle(el)
      const px = { top: s.paddingTop, right: s.paddingRight, bottom: s.paddingBottom, left: s.paddingLeft }
      el.remove()
      return px
    })
    check(`${name}: env() reports the injected insets`,
      Object.entries(insets).every(([side, px]) => env[side] === `${px}px`), JSON.stringify(env))

    const checkClear = async (what, selector) => {
      const box = await page.evaluate(measure, selector)
      check(`${name}: the ${what} clears the insets`, clears(box.root, insets, viewport, TOP_SLACK), JSON.stringify(box.root))
      check(`${name}: the ${what}'s content clears the insets`, clears(box.content, insets, viewport), JSON.stringify(box.content))
      await page.screenshot({ path: `${SHOTS}/ios-safe-area-${name}-${what.replaceAll(' ', '-')}.png` })
    }
    await checkClear('first screen', SCREEN)

    await openMenuItem(page, 'Settings')
    const dialog = page.locator('[role="dialog"]').first()
    await dialog.waitFor({ state: 'visible', timeout: 10_000 })
    await page.waitForTimeout(500)
    await checkClear('settings dialog', '[role="dialog"]')

    if (name === 'portrait') {
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 5_000 })
      const tap = (selector) => page.locator(selector).locator('visible=true').first().tap({ timeout: 5_000 })
      await tap(`button:has(> span.truncate):has-text("${project}")`)
      await tap('[title="New workspace"]')
      await page.getByPlaceholder('Message the agent').locator('visible=true').first().waitFor({ timeout: 5_000 })
      await checkClear('pane screen', SCREEN)

      await page.evaluate(() => {
        Object.defineProperty(window.visualViewport, 'height', { value: 500 })
        window.visualViewport.dispatchEvent(new Event('resize'))
      })
      const { root } = await page.evaluate(measure, SCREEN)
      check('portrait: the pane screen sits flush on the keyboard', root.bottom === 500, `${root.bottom}px`)
    }
    await context.close()
  }
} finally {
  await browser.close()
}
finish()
