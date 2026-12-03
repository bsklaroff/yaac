import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { configWebhook } from '#commands/config-webhook'
import { serveProjects, startFakeApi, type FakeApi } from './fake-api'

/*
 * `yaac config webhook` against a fake server: what it refuses before
 * asking the server anything, the change each form sends, and what it
 * prints back. The URL rules are the server's, so they are not here.
 */
let api: FakeApi
let logged: string[]

const SECRET = 'ab'.repeat(32)
const HOOK = { url: 'https://hooks.example.com/yaac', createdAt: 0, lastDelivery: null }

beforeAll(async () => {
  api = await startFakeApi()
  vi.stubEnv('YAAC_SERVER_URL', api.url)
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await api.close()
})

beforeEach(() => {
  api.reset()
  logged = []
  vi.spyOn(console, 'log').mockImplementation((msg: unknown) => { logged.push(String(msg)) })
  serveProjects(api, [['id-demo', 'demo']])
  api.on('GET /api/project/id-demo/webhook', { json: { webhook: null } })
  api.on('DELETE /api/project/id-demo/webhook', {})
  api.on('PUT /api/project/id-demo/webhook', (req) => {
    const { url, rotateSecret } = req.body as { url?: string; rotateSecret?: boolean }
    return { json: { webhook: { ...HOOK, url: url ?? HOOK.url }, ...(rotateSecret === true ? { secret: SECRET } : {}) } }
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

const sent = (): string[] => api.requests
  .filter((r) => r.route.includes('/webhook'))
  .map((r) => `${r.route.split(' ')[0]} ${JSON.stringify(r.body ?? null)}`)

describe('configWebhook', () => {
  it('refuses --unset beside a URL or --rotate-secret, sending nothing', async () => {
    for (const [url, opts] of [
      ['https://x.example.com', { unset: true }],
      [undefined, { unset: true, rotateSecret: true }],
      ['https://x.example.com', { unset: true, rotateSecret: true }],
    ] as const) {
      await expect(configWebhook('demo', url, opts)).rejects.toThrow('Pass --unset on its own')
    }
    expect(api.requests).toEqual([])
  })

  it('sends a URL, a rotate or both, printing a secret only when one comes back', async () => {
    await configWebhook('demo', 'https://a.example.com/h', {})
    await configWebhook('demo', undefined, { rotateSecret: true })
    await configWebhook('demo', 'https://b.example.com/h', { rotateSecret: true })
    expect(sent()).toEqual([
      'PUT {"url":"https://a.example.com/h"}',
      'PUT {"rotateSecret":true}',
      'PUT {"url":"https://b.example.com/h","rotateSecret":true}',
    ])
    expect(logged).toEqual([
      'demo now posts its agents\' events to https://a.example.com/h.',
      `demo now posts its agents' events to ${HOOK.url}.`,
      'Its new signing secret, shown only this once:',
      SECRET,
      'demo now posts its agents\' events to https://b.example.com/h.',
      'Its new signing secret, shown only this once:',
      SECRET,
    ])
  })

  it('shows none, a webhook with each kind of last delivery, and unsets it', async () => {
    await configWebhook('demo', undefined, {})
    for (const lastDelivery of [
      null,
      { at: Date.UTC(2026, 11, 3, 9, 30, 5), status: 204 },
      { at: Date.UTC(2026, 11, 3, 9, 31, 0), error: 'connect ECONNREFUSED 127.0.0.1:9' },
    ]) {
      api.on('GET /api/project/id-demo/webhook', { json: { webhook: { ...HOOK, lastDelivery } } })
      await configWebhook('demo', undefined, {})
    }
    await configWebhook('demo', undefined, { unset: true })
    expect(sent()).toEqual(['GET null', 'GET null', 'GET null', 'GET null', 'DELETE null'])
    expect(logged).toEqual([
      'demo has no webhook.',
      `demo posts its agents' events to ${HOOK.url}.`,
      'Last delivery: none since the server started',
      `demo posts its agents' events to ${HOOK.url}.`,
      'Last delivery: HTTP 204 at 2026-12-03 09:30:05 UTC',
      `demo posts its agents' events to ${HOOK.url}.`,
      'Last delivery: failed at 2026-12-03 09:31:00 UTC: connect ECONNREFUSED 127.0.0.1:9',
      'demo no longer posts its agents\' events anywhere.',
    ])
  })
})
