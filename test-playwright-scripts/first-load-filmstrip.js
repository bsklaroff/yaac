/*
 * Films page loads of a running server (docs/first-load.md): cold and warm,
 * on a fast link and on a slow one (5 Mbit/s, 80 ms), at desktop and phone
 * widths. For each load it prints when each step was reached, the bytes of
 * script and style fetched, and every distinct screen the page went through,
 * as its visible text. Screenshots of each go to $SCREENSHOT_DIR.
 *
 * Checks that:
 *  1. nothing but the empty frame shows before the view, and the view never
 *     says "Loading…", "Welcome to yaac", "No workspaces yet" or
 *     "reconnecting…" on its way;
 *  2. a warm load downloads no asset.
 *
 * The server needs a project with a running workspace, and the first such
 * project is the one opened.
 *
 * Run: node test-playwright-scripts/first-load-filmstrip.js
 *   APP_URL=…  another server, such as one built from main, to compare with.
 */
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { api, check, finish, origin, requirePlaywright, SHOTS, until } from './lib.js'

const { chromium } = requirePlaywright()

const LAYOUTS = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } }
const LINKS = { fast: null, slow: { offline: false, latency: 80, downloadThroughput: 5e6 / 8, uploadThroughput: 5e6 / 8 } }
const PREMATURE = /Loading…|Welcome to yaac|No workspaces yet|reconnecting/i
const FRAME = /^(Connecting to .*|The server is starting…)?$/

const project = (await api('/project/list')).find((p) => p.workspaceCount > 0)
if (!project) throw new Error('the server has no project with a running workspace')

/** In the page: note the visible text every frame it differs from the last. */
function record() {
  window.film = []
  const visible = () => {
    if (!document.body) return ''
    const boot = document.getElementById('boot')
    const root = boot && !boot.hidden ? boot : document.body
    return root.innerText.replace(/\s+/g, ' ').trim()
  }
  const tick = () => {
    const text = visible()
    if (document.body && text !== window.film.at(-1)?.text) window.film.push({ at: Math.round(performance.now()), text })
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

async function load(context, name, link) {
  const page = await context.newPage()
  await page.addInitScript(record)
  const cdp = await context.newCDPSession(page)
  if (link) {
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', link)
  }
  let frames = 0
  const shots = []
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    shots.push({ file: `${name}-${String(frames++).padStart(3, '0')}.jpg`, data })
    void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 50, maxWidth: 720 })
  await page.goto(`${origin}/?project=${project.id}`, { waitUntil: 'commit' })
  await until(page, (want) => window.film?.some((f) => f.text.includes(want)), project.name, 60_000)
  // The later chunks come once the page is idle.
  await page.waitForTimeout(link ? 4_000 : 1_500)
  await cdp.send('Page.stopScreencast')
  const result = await page.evaluate(() => ({
    film: window.film,
    marks: window.yaacMarks ?? {},
    bytes: performance.getEntriesByType('resource').filter((r) => /\/assets\/.*\.(js|css)/.test(r.name))
      .map((r) => ({ at: r.startTime, bytes: r.transferSize })),
  }))
  await page.close()
  await Promise.all(shots.map((s) => writeFile(path.join(SHOTS, s.file), Buffer.from(s.data, 'base64'))))
  return result
}

const browser = await chromium.launch()
for (const [layout, viewport] of Object.entries(LAYOUTS)) {
  for (const [linkName, link] of Object.entries(LINKS)) {
    const context = await browser.newContext({ viewport })
    for (const run of ['cold', 'warm']) {
      const name = `${layout}-${linkName}-${run}`
      const { film, marks, bytes } = await load(context, name, link)
      const view = film.findIndex((f) => f.text.includes(project.name))
      const kB = (rows) => `${String(Math.round(rows.reduce((n, r) => n + r.bytes, 0) / 1000))} kB`
      const first = bytes.filter((r) => r.at < film[view].at)
      console.log(`\n${name}: view at ${String(film[view].at)} ms, ${kB(first)} before it, ${kB(bytes)} in all`)
      console.log(`  marks ${JSON.stringify(marks)}`)
      for (const f of film.slice(0, view + 3)) console.log(`  ${String(f.at).padStart(6)} ms  ${JSON.stringify(f.text.slice(0, 100))}`)
      const early = film.slice(0, view).filter((f) => !FRAME.test(f.text))
      check(`${name}: only the frame before the view`, early.length === 0, JSON.stringify(early.map((f) => f.text.slice(0, 80))))
      const premature = film.filter((f) => PREMATURE.test(f.text))
      check(`${name}: nothing said too soon`, premature.length === 0, JSON.stringify(premature.map((f) => f.text.match(PREMATURE)?.[0])))
      if (run === 'warm') check(`${name}: no asset downloaded`, bytes.every((r) => r.bytes === 0), kB(bytes))
    }
    await context.close()
  }
}
await browser.close()
finish()
