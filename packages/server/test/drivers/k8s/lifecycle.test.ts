/**
 * The k8s driver's attach and detach: `startK8sDriver`, `stopK8sDriver`,
 * `releaseK8sDriver`.
 *
 * These tests are about order: recovery must run against a working cluster
 * that nothing is watching yet, and the reconcile loop must not start before
 * the attach completes. The informer cache, proxy stream, bootstrap and host
 * reapers are mocked at their barrels so the sequencing runs for real.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type * as substrateModule from '#drivers/k8s/substrate'
import type { DriverSinks, RuntimeHandle } from '#drivers/contract'

const order: string[] = []
const onDeltaHandlers: Array<(source: string) => void> = []
/** What the caches' first lists wait on. */
let firstLists: Promise<void>
const cacheStub = {
  onDelta: (fn: (source: string) => void) => { onDeltaHandlers.push(fn) },
  start: async () => {
    order.push('cache.start')
    await firstLists
    order.push('cache.seeded')
  },
  stop: () => { order.push('cache.stop') },
  workspacePods: () => [{ workspaceId: 'w1', projectId: 'demo', jobName: 'yaac-w1' }],
}

vi.mock('#drivers/k8s/substrate', async (importOriginal) => ({
  ...await importOriginal<typeof substrateModule>(),
  ClusterCache: class { constructor() { return cacheStub } },
  setActiveClusterCache: vi.fn((c: unknown) => { order.push(c ? 'cache.registered' : 'cache.cleared') }),
}))
vi.mock('#drivers/k8s/cluster', () => ({
  ensureMainRegistry: vi.fn().mockResolvedValue(undefined),
  ensureMountd: vi.fn(() => { order.push('agent.ensure'); return Promise.resolve() }),
  resyncSiteEndpoints: vi.fn().mockResolvedValue(undefined),
  watchMountd: vi.fn(() => {
    order.push('agent.watch')
    return () => { order.push('agent.unwatch') }
  }),
}))
vi.mock('#drivers/k8s/images', () => ({
  deleteLeakedBuilderPods: vi.fn(() => { order.push('bootstrap'); return Promise.resolve() }),
}))
vi.mock('#drivers/k8s/egress', () => ({
  proxyClient: {
    disconnect: vi.fn(() => { order.push('proxy.disconnect') }),
    rollIfStale: vi.fn(() => { order.push('proxy.roll'); return Promise.resolve() }),
  },
}))
vi.mock('#drivers/k8s/workspaces', () => ({
  PortDetectorManager: class { sync = vi.fn(); stopAll = vi.fn() },
  runtimeHandleFromPod: (p: { workspaceId: string }) => ({ workspaceId: p.workspaceId }),
  stopAllWorkspaceForwarders: vi.fn(() => { order.push('forwarders.released') }),
}))

import { startK8sDriver, stopK8sDriver, releaseK8sDriver, triggerFor } from '#drivers/k8s/lifecycle'
import { deleteLeakedBuilderPods } from '#drivers/k8s/images'
import { ensureMainRegistry, ensureMountd, resyncSiteEndpoints } from '#drivers/k8s/cluster'
import { _resetWorkspaceListChangedForTests, onWorkspaceListChanged } from '#lib/notify'
import { installId, k8sNamespace } from '#drivers/k8s/substrate'
import { apiError, fakeCluster } from '@yaac/test-utils/k8s-stub'

let reported: { triggers: string[]; workspaces: RuntimeHandle[][] }

function sinks(): DriverSinks {
  return {
    trigger: (s) => { order.push(`trigger:${s}`); reported.triggers.push(s) },
    workspacesChanged: (w) => { reported.workspaces.push(w) },
    recover: async () => { order.push('recover'); await Promise.resolve() },
    listed: () => { order.push('listed') },
    attached: () => { order.push('attached') },
  }
}

beforeEach(() => {
  order.length = 0
  firstLists = Promise.resolve()
  onDeltaHandlers.length = 0
  reported = { triggers: [], workspaces: [] }
})

afterEach(() => {
  stopK8sDriver()
  vi.clearAllMocks()
})

describe('startK8sDriver', () => {
  it('recovers against a usable substrate before anything watches it', async () => {
    await startK8sDriver(sinks())

    // Recovery rebuilds what the last server left running, so it needs the
    // cluster bootstrapped first and must finish before deltas start.
    // `listed` waits for the caches' first lists, so no client is told a
    // partial set, and `attached`, which starts the reconcile loop, is last.
    expect(order.indexOf('bootstrap')).toBeLessThan(order.indexOf('recover'))
    expect(order.indexOf('recover')).toBeLessThan(order.indexOf('cache.start'))
    expect(order.indexOf('recover')).toBeLessThan(order.indexOf('cache.seeded'))
    expect(order.indexOf('cache.seeded')).toBeLessThan(order.indexOf('listed'))
    expect(order.indexOf('listed')).toBeLessThan(order.indexOf('attached'))
    // An upgrade rolls the proxy and mountd at once rather than at
    // the next launch, and the server starts reading the agents' reports,
    // which decide the nodes a start may use.
    expect(order).toContain('proxy.roll')
    expect(order).toContain('agent.ensure')
    expect(order.indexOf('agent.watch')).toBeLessThan(order.indexOf('attached'))
  })

  it('tells clients the list while the registry is still coming up, and starts what needs it only then', async () => {
    let registryUp!: () => void
    vi.mocked(ensureMainRegistry).mockReturnValueOnce(new Promise((resolve) => { registryUp = resolve }))
    const attaching = startK8sDriver(sinks())
    await vi.waitFor(() => { expect(order).toContain('listed') })
    // The queue launches from the registry's images, and the rollouts pull them.
    for (const later of ['attached', 'proxy.roll', 'agent.ensure']) expect(order).not.toContain(later)

    registryUp()
    await attaching
    for (const later of ['attached', 'proxy.roll', 'agent.ensure']) expect(order).toContain(later)
  })

  it('attaches without the first lists when they do not come, unless it was stopped meanwhile', async () => {
    vi.useFakeTimers()
    try {
      firstLists = new Promise(() => {})
      const attaching = startK8sDriver(sinks())
      await vi.advanceTimersByTimeAsync(9_999)
      expect(order).not.toContain('attached')
      await vi.advanceTimersByTimeAsync(1)
      await attaching
      expect(order).toContain('attached')

      order.length = 0
      const stopped = startK8sDriver(sinks())
      await vi.advanceTimersByTimeAsync(5_000)
      stopK8sDriver()
      await vi.advanceTimersByTimeAsync(5_000)
      await stopped
      expect(order).not.toContain('listed')
      expect(order).not.toContain('attached')
    } finally {
      vi.useRealTimers()
    }
  })

  it('attaches without waiting on mountd\'s rollout, and survives its failure', async () => {
    vi.mocked(ensureMountd).mockImplementationOnce(() => Promise.reject(new Error('rollout timed out')))

    await startK8sDriver(sinks())

    expect(order).toContain('attached')
  })

  it('reports the workspace set as handles, never as pods', async () => {
    await startK8sDriver(sinks())
    onDeltaHandlers.forEach((fn) => fn('workspace-pods'))

    // The layers above know nothing of pods, so pods are mapped to
    // workspaces here.
    expect(reported.workspaces).toEqual([[{ workspaceId: 'w1' }]])
    expect(reported.triggers).toContain('workspaces')
  })

  it('routes the proxy’s outputs: records to the snapshot, a captured rotation to the pass', async () => {
    _resetWorkspaceListChangedForTests()
    let notified = 0
    onWorkspaceListChanged(() => { notified += 1 })
    await startK8sDriver(sinks())

    // A blocked host only updates the UI; it is not reconcile work.
    onDeltaHandlers.forEach((fn) => fn('proxy-state'))
    expect(notified).toBe(1)
    expect(reported.triggers).not.toContain('proxy-state')
    // `credential-adopt` waits on captured credential rotations.
    onDeltaHandlers.forEach((fn) => fn('proxy-refreshed'))
    expect(reported.triggers).toContain('proxy-refreshed')
    expect(notified).toBe(1)
    _resetWorkspaceListChangedForTests()
  })

  it('re-points the sites at netd when a netd pod changes, raising no reconcile work', async () => {
    await startK8sDriver(sinks())
    onDeltaHandlers.forEach((fn) => fn('netd-pods'))
    expect(resyncSiteEndpoints).toHaveBeenCalledTimes(1)
    expect(reported.triggers).toEqual([])
    // A failed rewrite is logged, never thrown out of the watch.
    vi.mocked(resyncSiteEndpoints).mockRejectedValueOnce(new Error('apiserver down'))
    onDeltaHandlers.forEach((fn) => fn('netd-pods'))
    await vi.waitFor(() => { expect(resyncSiteEndpoints).toHaveBeenCalledTimes(2) })
  })

  it('attaches even when the cluster bootstrap fails', async () => {
    vi.mocked(ensureMainRegistry).mockRejectedValueOnce(new Error('no cluster'))

    await startK8sDriver(sinks())

    // A server without a working cluster still serves projects and auth, so a
    // failed bootstrap must not fail the attach.
    expect(order).toContain('attached')
  })

  it('labels what an older install left with its install id before the leaked-builder sweep and the watches', async () => {
    vi.stubEnv('YAAC_LEGACY_DATA_DIR_HASH', '0123456789abcdef')
    fakeCluster.seed({
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name: 'builder-1', namespace: k8sNamespace(), labels: { 'yaac.role': 'builder', 'yaac.data-dir-hash': '0123456789abcdef' } },
    })
    vi.mocked(deleteLeakedBuilderPods).mockImplementationOnce(() => {
      order.push(`bootstrap:${fakeCluster.get<{ metadata: { labels: Record<string, string> } }>('Pod', 'builder-1')?.metadata.labels['yaac.install-id'] ?? 'unlabelled'}`)
      return Promise.resolve()
    })

    await startK8sDriver(sinks())

    expect(order).toContain(`bootstrap:${installId()}`)
    vi.unstubAllEnvs()
  })

  it('fails the start rather than watch with a relabel undone, which would read live workspaces as gone', async () => {
    vi.stubEnv('YAAC_LEGACY_DATA_DIR_HASH', '0123456789abcdef')
    fakeCluster.intercept((c) => { if (c.verb === 'list' && c.kind === 'Job') throw apiError(403, 'forbidden') })

    await expect(startK8sDriver(sinks())).rejects.toThrow(/forbidden/)

    expect(order).not.toContain('recover')
    expect(order).not.toContain('cache.start')
    expect(order).not.toContain('attached')
    vi.unstubAllEnvs()
  })

  it('still bootstraps the rest when the leaked builder pods cannot be deleted', async () => {
    vi.mocked(deleteLeakedBuilderPods).mockRejectedValueOnce(new Error('forbidden'))

    await startK8sDriver(sinks())

    expect(vi.mocked(ensureMainRegistry)).toHaveBeenCalled()
  })
})

describe('stopK8sDriver', () => {
  it('clears the registered cache before stopping it, so nothing reads a dead one', async () => {
    await startK8sDriver(sinks())
    order.length = 0
    stopK8sDriver()

    expect(order.indexOf('cache.cleared')).toBeLessThan(order.indexOf('cache.stop'))
    expect(order).toContain('agent.unwatch')
  })

  it('is safe to call without a start, and twice', () => {
    expect(() => { stopK8sDriver(); stopK8sDriver() }).not.toThrow()
  })
})

describe('releaseK8sDriver', () => {
  it('lets go of the host only here, never during stop', async () => {
    await startK8sDriver(sinks())
    order.length = 0
    stopK8sDriver()
    // Forwarders and the control tunnel survive until release, since a reap
    // during the reconcile drain between stop and release still tears down
    // its workspace's forwards.
    expect(order).not.toContain('forwarders.released')

    releaseK8sDriver()
    expect(order).toContain('forwarders.released')
    expect(order).toContain('proxy.disconnect')
  })
})

describe('triggerFor', () => {
  it('translates the two substrate edges the mediators name', () => {
    expect(triggerFor('workspace-pods')).toBe('workspaces')
    expect(triggerFor('workspace-jobs')).toBe('units')
  })

})
