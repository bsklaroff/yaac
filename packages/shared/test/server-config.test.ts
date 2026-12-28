import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {
  IdentityRejectedError,
  normalizeServerUrl,
  probeServer,
  readServerConfig,
  registerServer,
  serverConfigPath,
  withServerSelected,
  writeServerConfig,
} from '#server-config'
import { readInstallRecord, recordInstall } from '#install-record'
import { clientLocalRoot, setDataDir } from '#paths'

describe('server config store', () => {
  let dir: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaac-remote-'))
    setDataDir(dir)
  })

  afterEach(async () => {
    setDataDir('')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('round-trips the config at mode 0600', async () => {
    const cfg = {
      url: 'https://srv.ts.net',
      saved: [{ url: 'https://srv.ts.net' }],
    }
    await writeServerConfig(cfg)
    expect(await readServerConfig()).toEqual(cfg)
    const stat = await fs.stat(serverConfigPath())
    expect(stat.mode & 0o777).toBe(0o600)
  })

  it('returns null when absent or malformed', async () => {
    expect(await readServerConfig()).toBeNull()

    await fs.mkdir(clientLocalRoot(), { recursive: true })
    await fs.writeFile(serverConfigPath(), 'not json')
    expect(await readServerConfig()).toBeNull()
    await fs.writeFile(serverConfigPath(), JSON.stringify({ saved: [] }))
    expect(await readServerConfig()).toBeNull()
  })

  it('folds the active remote into saved and drops malformed saved entries', async () => {
    await fs.mkdir(clientLocalRoot(), { recursive: true })
    await fs.writeFile(serverConfigPath(), JSON.stringify({ url: 'https://old.ts.net' }))
    expect((await readServerConfig())?.saved).toEqual([{ url: 'https://old.ts.net' }])

    await fs.writeFile(serverConfigPath(), JSON.stringify({
      url: 'https://a.ts.net',
      saved: [{ url: 'https://b.ts.net' }, { host: 'c' }, 'junk'],
    }))
    expect((await readServerConfig())?.saved).toEqual([
      { url: 'https://a.ts.net' },
      { url: 'https://b.ts.net' },
    ])
  })

  it('reads a legacy `enabled: false` as nothing selected, and the next write drops it', async () => {
    await fs.mkdir(clientLocalRoot(), { recursive: true })
    await fs.writeFile(serverConfigPath(), JSON.stringify({
      url: 'https://a.ts.net', enabled: false, saved: [{ url: 'https://b.ts.net' }],
    }))
    const cfg = await readServerConfig()
    expect(cfg).toEqual({ url: '', saved: [{ url: 'https://a.ts.net' }, { url: 'https://b.ts.net' }] })
    await writeServerConfig(cfg!)
    expect(JSON.parse(await fs.readFile(serverConfigPath(), 'utf8'))).toEqual(cfg)
  })

  it('reads a file that still carries tokens, and the next write drops them', async () => {
    await fs.mkdir(clientLocalRoot(), { recursive: true })
    await fs.writeFile(serverConfigPath(), JSON.stringify({
      url: 'https://a.ts.net', token: 'ta',
      saved: [{ url: 'https://a.ts.net', token: 'ta' }],
    }))
    const cfg = await readServerConfig()
    expect(cfg).toEqual({ url: 'https://a.ts.net', saved: [{ url: 'https://a.ts.net' }] })
    await writeServerConfig(cfg!)
    expect(await fs.readFile(serverConfigPath(), 'utf8')).not.toContain('token')
  })

  it('holds only the selection: a record is never written here', async () => {
    await recordInstall({ driver: 'k8s', installId: 'i-1' })
    await writeServerConfig(withServerSelected(await readServerConfig(), 'https://b.ts.net'))
    const raw = async (): Promise<unknown> => JSON.parse(await fs.readFile(serverConfigPath(), 'utf8'))
    expect(await raw()).toEqual({
      url: 'https://b.ts.net', saved: [{ url: 'https://b.ts.net' }],
    })
    await writeServerConfig({ url: '', saved: [{ url: 'https://b.ts.net' }] })
    expect(await raw()).toEqual({ url: '', saved: [{ url: 'https://b.ts.net' }] })
    expect(await readInstallRecord()).toEqual({ driver: 'k8s', installId: 'i-1' })
  })
})

describe('registerServer', () => {
  let dir: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaac-register-'))
    setDataDir(dir)
  })

  afterEach(async () => {
    setDataDir('')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('selects the origin and records the driver, keeping the other saved servers and the install record', async () => {
    await writeServerConfig({ url: '', saved: [{ url: 'https://srv.ts.net' }] })
    await fs.writeFile(path.join(dir, 'install.json'), JSON.stringify({ driver: 'containerless', installId: 'i-1' }))
    await registerServer('http://127.0.0.1:8787', 'k8s')
    expect(await readServerConfig()).toEqual({
      url: 'http://127.0.0.1:8787',
      saved: [{ url: 'http://127.0.0.1:8787' }, { url: 'https://srv.ts.net' }],
    })
    expect(await readInstallRecord()).toEqual({ driver: 'k8s', installId: 'i-1', origin: 'http://127.0.0.1:8787' })
  })

  it('on a restart or re-install, leaves a selection of another server alone unless the origin is new', async () => {
    const host = 'http://127.0.0.1:8787'
    const cluster = 'http://127.0.0.1:8790'
    await writeServerConfig({ url: host, saved: [{ url: host }, { url: cluster }] })
    await registerServer(cluster, 'k8s', { keepSelection: true })
    expect(await readServerConfig()).toMatchObject({ url: host })
    // A first install's origin is new, so it is selected.
    await registerServer('https://srv.ts.net', 'k8s', { keepSelection: true })
    expect(await readServerConfig()).toMatchObject({ url: 'https://srv.ts.net' })
    // With nothing selected, a restart selects its server.
    await writeServerConfig({ url: '', saved: [{ url: host }, { url: cluster }] })
    await registerServer(cluster, 'k8s', { keepSelection: true })
    expect(await readServerConfig()).toMatchObject({ url: cluster })
    // A start always selects.
    await registerServer(host, 'containerless')
    expect(await readServerConfig()).toMatchObject({ url: host })
  })
})

describe('withServerSelected', () => {
  it('starts a fresh config from null', () => {
    expect(withServerSelected(null, 'https://a.ts.net')).toEqual({
      url: 'https://a.ts.net',
      saved: [{ url: 'https://a.ts.net' }],
    })
  })

  it('keeps other saved remotes and moves a re-set one to the front', () => {
    const existing = {
      url: 'https://a.ts.net',
      saved: [{ url: 'https://a.ts.net' }, { url: 'https://b.ts.net' }],
    }
    expect(withServerSelected(existing, 'https://b.ts.net')).toEqual({
      url: 'https://b.ts.net',
      saved: [{ url: 'https://b.ts.net' }, { url: 'https://a.ts.net' }],
    })
  })
})

describe('probeServer', () => {
  afterEach(() => vi.unstubAllGlobals())

  /** A server answering each probed route once, in either order. */
  function serve(health: Response, whoami: Response): string[] {
    const asked: string[] = []
    vi.stubGlobal('fetch', (url: string) => {
      asked.push(url)
      return Promise.resolve(url.endsWith('/health') ? health : whoami)
    })
    return asked
  }
  const HEALTHY = (): Response => Response.json({ ok: true, buildId: 'b1' })

  it('asks /health and /whoami, and returns the build id and who this device is', async () => {
    const asked = serve(HEALTHY(), Response.json({ kind: 'tailnet', login: 'bob@x', name: 'Bob' }))
    expect(await probeServer('https://srv.ts.net')).toEqual({
      buildId: 'b1', principal: { kind: 'tailnet', login: 'bob@x', name: 'Bob' },
    })
    expect(asked.sort()).toEqual(['https://srv.ts.net/api/health', 'https://srv.ts.net/api/whoami'])
  })

  it('throws prescriptively on unreachable or unhealthy servers', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))
    const unreachable = await probeServer('https://down.ts.net').catch((e: unknown) => e)
    expect(String(unreachable)).toMatch(/cannot reach/)
    expect(unreachable).not.toBeInstanceOf(IdentityRejectedError)
    // The cause marks a request that got no answer, unlike an HTTP error status.
    expect((unreachable as Error).cause).toEqual(new Error('ECONNREFUSED'))

    serve(Response.json({}, { status: 500 }), Response.json({}, { status: 500 }))
    await expect(probeServer('https://srv.ts.net')).rejects.toThrow(/HTTP 500/)
  })

  it('gives up when its caller does', async () => {
    vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason as Error))
    }))
    const caller = new AbortController()
    const probe = probeServer('https://slow.ts.net', caller.signal)
    caller.abort()
    await expect(probe).rejects.toThrow(/cannot reach https:\/\/slow\.ts\.net/)
  })

  it('names a refused identity, and a refused start, in the server\'s words', async () => {
    // A tagged device through tailscale serve: the fix is on the tailnet,
    // and the server's message says so.
    serve(HEALTHY(), Response.json({ error: { code: 'UNAUTHENTICATED', message: 'a tagged device, or Funnel' } }, { status: 401 }))
    const err = await probeServer('https://srv.ts.net').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(IdentityRejectedError)
    expect(String(err)).toMatch(/refused to identify this device: a tagged device, or Funnel/)

    serve(HEALTHY(), Response.json({ error: { code: 'START_REFUSED', message: 'secret.key is missing' } }, { status: 503 }))
    const refused = await probeServer('https://srv.ts.net').catch((e: unknown) => e)
    expect(refused).not.toBeInstanceOf(IdentityRejectedError)
    expect(String(refused)).toMatch(/secret\.key is missing/)
  })
})

describe('normalizeServerUrl', () => {
  it('canonicalizes to a bare origin', () => {
    expect(normalizeServerUrl('https://srv.ts.net/')).toBe('https://srv.ts.net')
    expect(normalizeServerUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787')
    expect(normalizeServerUrl('HTTPS://SRV.TS.NET')).toBe('https://srv.ts.net')
  })

  it('rejects non-http(s) schemes, paths, queries, and garbage', () => {
    expect(() => normalizeServerUrl('ftp://srv')).toThrow(/http\(s\)/)
    expect(() => normalizeServerUrl('https://srv.ts.net/api')).toThrow(/bare origin/)
    expect(() => normalizeServerUrl('https://srv.ts.net/?x=1')).toThrow(/bare origin/)
    expect(() => normalizeServerUrl('not a url')).toThrow(/invalid server URL/)
  })
})
