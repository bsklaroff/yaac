/*
 * Verifies the Webhook row under Settings → Project → General, in a real
 * browser, against a running server:
 *
 *  1. with none set, it offers only a URL field;
 *  2. setting an http-to-loopback URL shows the 64-hex signing secret once,
 *     with a Copy button that puts it on the clipboard and a note that it
 *     will not be shown again; the last delivery reads as none yet;
 *  3. after a reload the secret is gone and the URL is still set;
 *  4. a plain-http URL to a public host is refused with the server's reason;
 *  5. changing the URL shows no secret, and rotating (after confirming)
 *     shows a new one;
 *  6. removing it (after confirming) leaves the server with none.
 *
 * It creates a throwaway hosted project and deletes it at the end, so it
 * leaves the server's other projects alone. Screenshots go to SHOTS.
 *
 * Run: node test-playwright-scripts/project-webhook.js
 */
import path from 'node:path'
import { SHOTS, api, check, finish, openMenuItem, origin, requirePlaywright, projectPage } from './lib.js'

const project = await api('/project/create', { method: 'POST', body: { name: `webhook-test-${Date.now() % 100000}` } })
const stored = async () => (await api(`/project/${project.id}/webhook`)).webhook
/** Poll `fn` until it answers true, or give up after 10s and answer false. */
const eventually = async (fn) => {
  for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    if (await fn()) return true
  }
  return false
}
const { chromium } = requirePlaywright()
const browser = await chromium.launch()
try {
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  const page = await context.newPage()
  page.on('pageerror', (err) => console.log(`  [page error] ${err.message}`))
  const openGeneral = async () => {
    await page.goto(`${origin}/?project=${project.id}`)
    await openMenuItem(page, 'Settings')
    await projectPage(page, 'General').click()
  }
  await openGeneral()

  const input = page.getByRole('textbox', { name: 'Webhook URL' })
  await input.waitFor()
  check('with none set, only the URL field is offered',
    await page.getByRole('button', { name: 'Rotate secret' }).count() === 0
      && await page.getByRole('button', { name: 'Remove webhook' }).count() === 0)

  await input.fill('http://127.0.0.1:9/hook')
  await page.getByRole('button', { name: 'Set URL' }).click()
  const shown = page.getByRole('status').filter({ hasText: 'Signing secret' })
  await shown.waitFor()
  const secret = (await shown.locator('code').last().textContent()) ?? ''
  check('setting a URL shows a 64-hex secret', /^[0-9a-f]{64}$/.test(secret), secret)
  check('it says the secret will not be shown again', await shown.getByText(/will not be shown again/).count() === 1)
  check('the last delivery reads as none yet', await page.getByText('None since the server started').count() === 1)
  await page.screenshot({ path: path.join(SHOTS, 'webhook-secret.png') })
  await shown.getByRole('button', { name: 'Copy' }).click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  check('Copy puts the secret on the clipboard', copied === secret)
  check('Copy says it copied', await shown.getByRole('button', { name: 'Copied' }).count() === 1)

  await openGeneral()
  check('after a reload the URL is kept and the secret gone',
    await eventually(async () => await input.inputValue() === 'http://127.0.0.1:9/hook')
      && await page.getByText(secret).count() === 0)

  await input.fill('http://example.com/hook')
  await page.getByRole('button', { name: 'Save URL' }).click()
  await page.getByText(/must be https/).waitFor()
  check('a plain-http public URL is refused', (await stored()).url === 'http://127.0.0.1:9/hook')

  await input.fill('https://example.com/hook')
  await page.getByRole('button', { name: 'Save URL' }).click()
  check('changing the URL saves it and shows no secret',
    await eventually(async () => (await stored()).url === 'https://example.com/hook') && await shown.count() === 0)

  await page.getByRole('button', { name: 'Rotate secret' }).click()
  await page.getByRole('button', { name: 'Rotate', exact: true }).click()
  await shown.waitFor()
  const rotated = (await shown.locator('code').last().textContent()) ?? ''
  check('rotating shows a new secret', /^[0-9a-f]{64}$/.test(rotated) && rotated !== secret)
  await page.screenshot({ path: path.join(SHOTS, 'webhook-rotated.png') })

  await page.getByRole('button', { name: 'Remove webhook' }).click()
  await page.getByRole('button', { name: 'Remove', exact: true }).click()
  await page.getByRole('button', { name: 'Set URL' }).waitFor()
  check('removing leaves the server with none and hides the secret',
    await eventually(async () => await stored() === null) && await shown.count() === 0)
  await page.screenshot({ path: path.join(SHOTS, 'webhook-removed.png') })
} finally {
  await browser.close()
  await api(`/project/${project.id}`, { method: 'DELETE' })
}
finish()
