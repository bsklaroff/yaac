/*
 * Measures how responsive the webapp's main thread stays in a chat
 * workspace: how long a keystroke in the composer takes to reach the screen,
 * how busy the main thread is while the page is left alone, and what one
 * pointer move of a pane-tab drag costs. It reports each for four states:
 *
 *   short       a workspace with one turn, nothing else running
 *   long        a workspace with TURNS turns of history, nothing else running
 *   long+bg     the same, while BG other workspaces stream replies in panes
 *               that are mounted but hidden
 *   long+self   the same workspace while its own agent streams a reply
 *
 * Needs no credentials. The script serves a mock OpenAI-compatible model on
 * MOCK_PORT and adds it as provider `mock` to PROJECT's pi models.json
 * (PROJECT is a name or id, default `yaac`). The mock answers `hist <n>`
 * with a short markdown reply at once, and `stream` with CHUNKS chunks of
 * about 15 characters, RATE a second, which is how a claude reply arrives.
 * It stops its workspaces and puts models.json back at the end. The server
 * must be containerless, so a workspace can reach the mock on the host's
 * loopback, and must serve a `dist/` built from the code under test.
 *
 * With PROFILE=1 it also samples the main thread during each part and
 * prints the functions the most time was spent under, which reads best
 * against a build made with `vite build --minify false`.
 *
 * Numbers are from headless Chromium on the machine that runs the script,
 * so compare the states with each other, not with a desktop browser.
 *
 * Run: YAAC_DATA_DIR=... node test-playwright-scripts/ui-responsiveness-profile.js
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { DATA_DIR, api, createWorkspace, origin, requirePlaywright, resolveProject, until } from './lib.js'

const PROJECT = (await resolveProject(process.env.PROJECT ?? 'yaac')).id
const MOCK_PORT = Number(process.env.MOCK_PORT ?? 18799)
const TURNS = Number(process.env.TURNS ?? 80)
const BG = Number(process.env.BG ?? 3)
const RATE = Number(process.env.RATE ?? 20)
const CHUNKS = Number(process.env.CHUNKS ?? 6000)
const KEYS = Number(process.env.KEYS ?? 40)
const PROFILE = process.env.PROFILE === '1'

const lastUserText = (body) => {
  const user = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')
  const c = user?.content
  return typeof c === 'string' ? c : (c ?? []).map((p) => p.text ?? '').join(' ')
}

const mock = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => { raw += d })
  req.on('end', async () => {
    const text = lastUserText(JSON.parse(raw || '{}'))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({
      id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'mock-1',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`)
    send({ role: 'assistant', content: '' })
    const hist = /hist (\d+)/.exec(text)
    if (hist) {
      const n = hist[1]
      const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')
      send({ content: `Reply ${n}. ${words}\n\n- first point about \`thing${n}\`\n- second point, **bold**\n- third point\n\n` })
      send({ content: `\`\`\`js\nconst value${n} = compute(${n})\nconsole.log(value${n})\n\`\`\`\n\ndone-${n}.` })
    } else {
      for (let i = 0; i < CHUNKS && !res.destroyed; i++) {
        send({ content: i % 40 === 39 ? ` chunk-${i} end.\n\n` : ` chunk-${i} lorem` })
        await new Promise((resolve) => setTimeout(resolve, 1000 / RATE))
      }
    }
    send({}, 'stop')
    res.end('data: [DONE]\n\n')
  })
})
await new Promise((resolve) => mock.listen(MOCK_PORT, '127.0.0.1', resolve))

const modelsFile = path.join(DATA_DIR, 'global', 'projects', PROJECT, 'pi', 'agent', 'models.json')
fs.mkdirSync(path.dirname(modelsFile), { recursive: true })
const original = fs.existsSync(modelsFile) ? fs.readFileSync(modelsFile, 'utf8') : undefined
const models = original !== undefined ? JSON.parse(original) : {}
models.providers = {
  ...models.providers,
  mock: { baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, api: 'openai-completions', apiKey: 'x', models: [{ id: 'mock-1' }] },
}
fs.writeFileSync(modelsFile, JSON.stringify(models, null, 2) + '\n')

const created = []
const create = async (title, prompt) => {
  const id = await createWorkspace({ project: PROJECT, tool: 'pi', mode: 'acp', model: 'mock/mock-1', title, prompt })
  created.push(id)
  return id
}

const { chromium } = requirePlaywright()
const browser = await chromium.launch()
const results = []
try {
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage()
  page.on('pageerror', (err) => console.log(`  [page error] ${err.message}`))
  // Event Timing reports how long each key event took from the press to the
  // next paint, and long tasks how often the main thread was held 50ms+.
  await page.addInitScript(() => {
    window.__perf = { events: [], longtasks: [] }
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.name === 'keydown' || e.name === 'input') {
          window.__perf.events.push({ name: e.name, duration: e.duration, delay: e.processingStart - e.startTime })
        }
      }
    }).observe({ type: 'event', durationThreshold: 16, buffered: true })
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__perf.longtasks.push(e.duration)
    }).observe({ type: 'longtask', buffered: true })
  })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]))
  const composer = () => page.getByPlaceholder('Message the agent…').locator('visible=true').first()
  const open = async (id) => {
    await page.goto(`${origin}/?project=${PROJECT}&workspace=${id}`)
    await composer().waitFor({ state: 'visible', timeout: 60_000 })
    await page.waitForTimeout(3000)
  }
  const pct = (xs, p) => xs.length === 0 ? 0 : [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]

  /** Run `fn` and return what the main thread spent during it, in ms. */
  const spent = async (fn) => {
    const a = await metrics()
    const t0 = Date.now()
    await fn()
    const b = await metrics()
    return {
      wallMs: Date.now() - t0,
      taskMs: (b.TaskDuration - a.TaskDuration) * 1000,
      scriptMs: (b.ScriptDuration - a.ScriptDuration) * 1000,
      layoutMs: (b.LayoutDuration - a.LayoutDuration + b.RecalcStyleDuration - a.RecalcStyleDuration) * 1000,
    }
  }

  /**
   * Run `fn`; with PROFILE, print the app and library functions the main
   * thread spent the most time under meanwhile (a function counts once per
   * sample however deep it recurses), and how much of it was layout and GC.
   */
  const profiled = async (name, fn) => {
    if (!PROFILE) return fn()
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.setSamplingInterval', { interval: 500 })
    await cdp.send('Profiler.start')
    const out = await fn()
    const { profile } = await cdp.send('Profiler.stop')
    const byId = new Map(profile.nodes.map((n) => [n.id, n]))
    const parent = new Map()
    for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
    const under = new Map()
    const self = new Map()
    let busy = 0
    profile.samples.forEach((id, i) => {
      const ms = profile.timeDeltas[i] / 1000
      const leaf = byId.get(id).callFrame.functionName
      if (leaf === '(idle)' || leaf === '(program)') return
      busy += ms
      self.set(leaf || '(anonymous)', (self.get(leaf || '(anonymous)') ?? 0) + ms)
      const seen = new Set()
      for (let at = id; at !== undefined; at = parent.get(at)) {
        const f = byId.get(at).callFrame
        if (f.functionName && f.url.startsWith('http')) seen.add(`${f.functionName}:${f.lineNumber}`)
      }
      for (const k of seen) under.set(k, (under.get(k) ?? 0) + ms)
    })
    const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${Math.round(v)}`).join(', ')
    console.log(`  profile ${name}: ${Math.round(busy)}ms in script\n    under: ${top(under, 28)}\n    self: ${top(self, 12)}`)
    return out
  }

  const measure = async (label) => {
    const dom = await page.evaluate(() => document.querySelectorAll('*').length)
    // Left alone.
    await page.evaluate(() => { window.__perf.longtasks.length = 0 })
    const idle = await profiled(`${label} idle`, () => spent(() => page.waitForTimeout(6000)))
    const idleLong = await page.evaluate(() => window.__perf.longtasks.slice())
    // Typing.
    await composer().click()
    await page.evaluate(() => { window.__perf.events.length = 0 })
    const typing = await profiled(`${label} typing`, () => spent(async () => {
      for (let i = 0; i < KEYS; i++) {
        await page.keyboard.type('abcdefghij'[i % 10])
        await page.waitForTimeout(100)
      }
    }))
    await page.waitForTimeout(300)
    // An event faster than the 16ms threshold is not reported: count it as 8.
    const reported = await page.evaluate(() => window.__perf.events.filter((e) => e.name === 'keydown').map((e) => e.duration))
    const keys = [...reported, ...Array(Math.max(0, KEYS - reported.length)).fill(8)]
    for (let i = 0; i < KEYS; i++) await page.keyboard.press('Backspace')
    // Dragging a pane tab, without leaving its own column.
    const tab = page.locator('button.cursor-grab').locator('visible=true').first()
    const box = await tab.boundingBox()
    const y = box.y + box.height / 2
    const x0 = box.x + box.width / 2
    await page.mouse.move(x0, y)
    await page.mouse.down()
    await page.mouse.move(x0 + 10, y)
    const MOVES = 60
    const drag = await profiled(`${label} drag`, () => spent(async () => {
      for (let i = 0; i < MOVES; i++) {
        await page.mouse.move(x0 + 10 + (i % 20) * 4, y + 30)
        await page.waitForTimeout(16)
      }
    }))
    await page.mouse.move(x0, y)
    await page.mouse.up()
    const row = {
      state: label,
      domNodes: dom,
      idleBusyPct: Math.round(100 * idle.taskMs / idle.wallMs),
      idleScriptPct: Math.round(100 * idle.scriptMs / idle.wallMs),
      idleLayoutPct: Math.round(100 * idle.layoutMs / idle.wallMs),
      idleLongTasks: idleLong.length,
      keyP50ms: pct(keys, 0.5),
      keyP90ms: pct(keys, 0.9),
      keyMaxms: Math.max(...keys),
      typingTaskMsPerKey: Math.round(typing.taskMs / KEYS),
      typingScriptMsPerKey: Math.round(typing.scriptMs / KEYS),
      typingLayoutMsPerKey: Math.round(typing.layoutMs / KEYS),
      dragTaskMsPerMove: Math.round(10 * drag.taskMs / MOVES) / 10,
    }
    results.push(row)
    console.log(JSON.stringify(row))
  }

  // short: one turn.
  const short = await create('PW perf short', 'hist 0')
  await open(short)
  await until(page, () => document.body.innerText.includes('done-0.'), undefined, 60_000)
  await measure('short')

  // long: TURNS turns, sent through the composer.
  const long = await create('PW perf long', 'hist 0')
  await open(long)
  await until(page, () => document.body.innerText.includes('done-0.'), undefined, 60_000)
  for (let i = 1; i < TURNS; i++) {
    await composer().fill(`hist ${i}`)
    await page.keyboard.press('Enter')
    await until(page, (marker) => document.body.innerText.includes(marker), `done-${i}.`, 60_000)
  }
  await open(long)
  await measure('long')

  // long+bg: BG other workspaces streaming, in panes this page mounts hidden.
  for (let i = 0; i < BG; i++) await create(`PW perf bg ${i}`, 'stream')
  await open(long)
  await page.waitForTimeout(5000)
  const hidden = await page.evaluate(() => [...document.querySelectorAll('.invisible')].filter((el) => el.textContent.includes('chunk-')).length)
  console.log(`hidden panes showing a stream: ${hidden}`)
  await measure(`long+bg(${BG}x${RATE}/s)`)

  // long+self: the bg workspaces stopped, this one's own agent streaming.
  for (const id of created.slice(2)) await api('/workspace/stop', { method: 'POST', body: { workspaceId: id } }).catch(() => {})
  await page.waitForTimeout(5000)
  await open(long)
  await composer().fill('stream')
  await page.keyboard.press('Enter')
  await until(page, () => document.body.innerText.includes('chunk-40 '), undefined, 60_000)
  await measure(`long+self(${RATE}/s)`)
} finally {
  await browser.close()
  for (const id of created) await api('/workspace/stop', { method: 'POST', body: { workspaceId: id } }).catch(() => {})
  if (original !== undefined) fs.writeFileSync(modelsFile, original)
  else fs.rmSync(modelsFile, { force: true })
  mock.close()
}
console.table(results)
process.exit(0)
