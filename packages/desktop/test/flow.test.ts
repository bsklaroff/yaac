import { describe, expect, it, vi } from 'vitest'
import type { ServerTarget } from '@yaac/shared/server-api'
import type { FlowDeps } from '#flow'
import { runFlow } from '#flow'

const LOCAL: ServerTarget = { baseUrl: 'http://127.0.0.1:8787' }
const REMOTE: ServerTarget = { baseUrl: 'https://srv.ts.net' }

interface FakeOptions {
  resolve?: Array<ServerTarget | Error>
  ensure?: (target: ServerTarget) => Promise<void>
  probe?: (origin: string) => Promise<unknown>
  rendererBaseUrl?: string
}

function fakeDeps(opts: FakeOptions = {}) {
  const resolutions = [...(opts.resolve ?? [LOCAL])]
  const ensure = vi.fn(opts.ensure ?? (() => Promise.resolve()))
  const probe = vi.fn(opts.probe ?? (() => Promise.resolve({ buildId: 'b' })))
  const deps: FlowDeps = {
    resolveTarget: () => {
      const next = resolutions.shift()
      if (!next) return Promise.reject(new Error('No yaac server selected.'))
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
    },
    ensureAuthDaemon: ensure,
    probe,
    rendererBaseUrl: opts.rendererBaseUrl,
  }
  return { deps, probe, ensure }
}

describe('runFlow', () => {
  it('happy path: resolve, ensure auth daemon, one probe, bare origin', async () => {
    const { deps, probe, ensure } = fakeDeps()
    expect(await runFlow(deps)).toEqual({ ok: true, url: `${LOCAL.baseUrl}/` })
    expect(ensure).toHaveBeenCalledTimes(1)
    expect(ensure).toHaveBeenCalledWith(LOCAL)
    expect(probe.mock.calls).toEqual([[LOCAL.baseUrl]])
  })

  it('a server elsewhere takes the identical path', async () => {
    const { deps, ensure } = fakeDeps({ resolve: [REMOTE] })
    expect(await runFlow(deps)).toEqual({ ok: true, url: `${REMOTE.baseUrl}/` })
    expect(ensure).toHaveBeenCalledWith(REMOTE)
  })

  it('nothing selected → the Servers page failure, with no server ever contacted', async () => {
    // The hint points at the Servers page, not a terminal.
    const { deps, ensure } = fakeDeps({
      resolve: [new Error(
        'No yaac server selected.\n'
        + '    Start one on this machine with `yaac server start`,\n'
        + '    or connect to one with `yaac remote connect <url>` (`yaac remote list` shows them).',
      )],
    })
    const result = await runFlow(deps)
    expect(result).toMatchObject({
      ok: false,
      error: { title: 'No yaac server selected' },
    })
    if (result.ok) return
    // The heading is not repeated as the first line of the body, but the
    // commands the resolver names survive, un-indented.
    expect(result.error.detail).not.toMatch(/^No yaac server selected/)
    expect(result.error.detail).toMatch(/^Start one on this machine/)
    expect(result.error.detail).toContain('yaac remote connect <url>')
    expect(result.error.hint).toMatch(/Pick a server below/)
    // Nothing resolved, so there is no target to point the daemon at.
    expect(ensure).not.toHaveBeenCalled()
  })

  it('keeps an unfamiliar resolver message whole', async () => {
    const { deps } = fakeDeps({ resolve: [new Error('something else entirely')] })
    const result = await runFlow(deps)
    if (result.ok) return
    expect(result.error.detail).toBe('something else entirely')
  })

  it('an unreachable server → its own failure, naming the origin', async () => {
    const { deps } = fakeDeps({
      probe: () => Promise.reject(new Error('cannot reach the yaac server at http://127.0.0.1:8787')),
    })
    const result = await runFlow(deps)
    expect(result).toMatchObject({
      ok: false,
      error: {
        title: 'Could not connect to http://127.0.0.1:8787',
        detail: 'cannot reach the yaac server at http://127.0.0.1:8787',
      },
    })
    // A server on this machine: the hint points at the Servers page's and the
    // tray's Start.
    if (!result.ok) {
      expect(result.error.hint).toMatch(/Start it below or from the Yaac menu-bar icon/)
      expect(result.error.hint).toMatch(/pick a different server/)
    }
  })

  it('an unidentified device surfaces the server message verbatim', async () => {
    const refusal = 'tailscale serve sent no user identity: this device is a tagged device'
    const { deps } = fakeDeps({ resolve: [REMOTE], probe: () => Promise.reject(new Error(refusal)) })
    const result = await runFlow(deps)
    expect(result).toMatchObject({
      ok: false,
      error: { title: 'Could not connect to https://srv.ts.net', detail: refusal },
    })
    if (!result.ok) expect(result.error.hint).not.toMatch(/Start it/)
  })

  it('a failed auth-daemon ensure never fails the flow', async () => {
    const { deps, ensure } = fakeDeps({
      ensure: () => Promise.reject(new Error('spawn yaac ENOENT')),
    })
    expect(await runFlow(deps)).toEqual({ ok: true, url: `${LOCAL.baseUrl}/` })
    expect(ensure).toHaveBeenCalledTimes(1)
  })

  it('rendererBaseUrl overrides the landing origin (Vite dev), not the target', async () => {
    const { deps, probe } = fakeDeps({ rendererBaseUrl: 'http://localhost:1420/' })
    expect(await runFlow(deps)).toEqual({ ok: true, url: 'http://localhost:1420/' })
    // The probe still talked to the real target.
    expect(probe).toHaveBeenCalledWith(LOCAL.baseUrl)
  })
})
