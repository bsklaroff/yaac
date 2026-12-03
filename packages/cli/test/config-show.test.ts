import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { configShow } from '#commands/config-show'
import { ME, startFakeApi, serveProjects, type FakeApi } from './fake-api'

/*
 * `yaac config show` against a fake containerless server, which answers
 * every setting it reads as empty except the webhook.
 */
let api: FakeApi
let logged: string[]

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
  serveProjects(api, [])
  api.on('GET /api/project/list', { json: [{
    id: 'id-demo', name: 'demo', owner: ME, repos: [], portForwards: [],
    scratchDirs: { dirs: [], sizeGiB: 32, ignoredTracked: [] },
  }] })
  api.on('GET /api/health', { json: { driver: 'containerless' } })
  api.on('GET /api/project/id-demo/env', { json: { vars: [] } })
  api.on('GET /api/project/id-demo/run-secrets', { json: { secrets: [] } })
  api.on('GET /api/workflow/list', { json: [] })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('configShow', () => {
  it('lists the webhook to its owner, and leaves the row out for a caller the server refuses it', async () => {
    api.on('GET /api/project/id-demo/webhook', { json: { webhook: {
      url: 'https://hooks.example.com/yaac', createdAt: 0, lastDelivery: null,
    } } })
    await configShow('demo')
    expect(logged).toContainEqual(expect.stringMatching(/^ {2}webhook +https:\/\/hooks\.example\.com\/yaac$/))

    logged = []
    api.on('GET /api/project/id-demo/webhook', {
      status: 403, json: { error: { code: 'FORBIDDEN', message: 'not your project' } },
    })
    await configShow('demo')
    expect(logged.some((line) => line.includes('webhook'))).toBe(false)
    expect(logged).toContainEqual(expect.stringMatching(/^ {2}workspace-auto-delete +off$/))
  })
})
