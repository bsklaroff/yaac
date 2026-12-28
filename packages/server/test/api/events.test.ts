import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type * as QueuedWorkspaces from '#domain/workspaces/queued-workspaces'

vi.mock('#domain/workspaces/list', () => ({
  listActiveWorkspaces: vi.fn().mockResolvedValue({ workspaces: [], stale: [], gitAuthFailures: {} }),
}))

vi.mock('#domain/projects/list', () => ({
  listProjects: vi.fn().mockResolvedValue([]),
}))

// The real slices read the credential store and trigger upstream
// refreshes; keep snapshot builds inert.
vi.mock('#domain/auth/plan-usage', () => ({
  planUsageForSnapshot: vi.fn().mockResolvedValue({ planUsage: {}, codexPlanUsage: {} }),
}))

vi.mock('#domain/workspaces/queued-workspaces', async (importOriginal) => ({
  ...await importOriginal<typeof QueuedWorkspaces>(),
  listHeldWorkspaces: vi.fn().mockResolvedValue([]),
}))

import { EventHub, buildSnapshot } from '#api/events'
import type { WsLike } from '#api/events'
import { listActiveWorkspaces } from '#domain/workspaces/list'
import { beginSettling, workspacesListed } from '#runtime/status'
import { listHeldWorkspaces } from '#domain/workspaces/queued-workspaces'
import {
  claimProvisioning, failProvisioning, registerProvisioning, removeProvisioning,
  clearAllProvisioningForTests,
} from '#domain/workspaces/provisioning'
import { installFakeWorkspaceDriver } from '#test/support/fake-driver'
import { recordWorkspaceCreated, recordWorkspaceStopped } from '#db/workspace-store'
import { BUILT_IN_USER_ID, createWorkspaceGroup, insertImage, insertImageBuild, insertImageRevision } from '#db'
import { insertQueuedWorkspace } from '#db/queued-workspace-store'
import { insertDraftWorkspace } from '#db/draft-workspace-store'
import {
  CONVERSATION_PROMPT_PREVIEW_LENGTH, MAX_PROMPT_BYTES, PROMPT_PREVIEW_LENGTH, type ImageBuildStatus, type ServerSnapshot,
} from '@yaac/shared/types'

function emptySnapshot(): ServerSnapshot {
  return {
    driver: 'k8s',
    feedbackHost: null,
    startedAtMs: 0,
    settling: false,
    workspaces: [], workspaceGroups: [], stale: [], projects: [], provisioning: [], projectAdds: [], gitAuthFailures: {},
    queuedWorkspaces: [], heldWorkspaces: [], draftWorkspaces: [], routines: [], workflows: [], sites: [],
    imageBuilds: [],
    planUsage: {},
    codexPlanUsage: {},
  }
}

function snapshotWithProject(projectId: string): ServerSnapshot {
  return {
    ...emptySnapshot(),
    projects: [{ id: projectId, name: 'demo', addedAt: '2026-01-01', owner: 'u1', workspaceCount: 0, stoppedCount: 0, deaths: 0, deathsSeenBy: {}, createDefaults: {}, repos: [], scratchDirs: { dirs: [], sizeGiB: 32, ignoredTracked: [] }, portForwards: [], cacheVolumes: {}, npmCache: true }],
  }
}

class FakeWs implements WsLike {
  sent: string[] = []
  closed = false
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
  }
}

class ThrowingWs implements WsLike {
  send(): void {
    throw new Error('socket closed')
  }
  close(): void {}
}

describe('EventHub', () => {
  it('tracks connection membership', async () => {
    const hub = new EventHub(() => Promise.resolve(emptySnapshot()))
    const a = new FakeWs()
    await hub.add(a)
    expect(hub.size).toBe(1)
    hub.remove(a)
    expect(hub.size).toBe(0)
  })

  it('sends a snapshot to a single connection on connect', async () => {
    const hub = new EventHub(() => Promise.resolve(snapshotWithProject('p1')))
    const ws = new FakeWs()
    await hub.add(ws)
    expect(ws.sent).toHaveLength(1)
    const event = JSON.parse(ws.sent[0]) as { type: string; data: ServerSnapshot }
    expect(event.type).toBe('snapshot')
    expect(event.data.projects[0].id).toBe('p1')
  })

  it('does not build or broadcast when no one is connected', async () => {
    let builds = 0
    const hub = new EventHub(() => { builds++; return Promise.resolve(emptySnapshot()) })
    await hub.publishSnapshot()
    expect(builds).toBe(0)
  })

  it('broadcasts to all connections, then dedups an unchanged snapshot', async () => {
    let current = emptySnapshot()
    const hub = new EventHub(() => Promise.resolve(current))
    const a = new FakeWs()
    const b = new FakeWs()
    await hub.add(a)
    await hub.add(b)
    expect(a.sent).toHaveLength(1)
    expect(b.sent).toHaveLength(1)

    // Unchanged → no new traffic.
    await hub.publishSnapshot()
    expect(a.sent).toHaveLength(1)
    expect(b.sent).toHaveLength(1)

    // Changed → re-broadcast.
    current = snapshotWithProject('p2')
    await hub.publishSnapshot()
    expect(a.sent).toHaveLength(2)
    expect(b.sent).toHaveLength(2)
  })

  it('drops a connection whose send throws', async () => {
    const hub = new EventHub(() => Promise.resolve(snapshotWithProject('p')))
    const bad = new ThrowingWs()
    const good = new FakeWs()
    await hub.add(bad)
    await hub.add(good)
    expect(hub.size).toBe(1)
    expect(good.sent).toHaveLength(1)
  })

  // Its client would otherwise wait on an open, silent socket until
  // something changed.
  it('closes a connection whose first build failed, and keeps the ones already served', async () => {
    let fail = false
    const hub = new EventHub(() => (fail ? Promise.reject(new Error('db closed')) : Promise.resolve(emptySnapshot())))
    const served = new FakeWs()
    await hub.add(served)
    fail = true
    const fresh = new FakeWs()
    await hub.add(fresh)
    expect(fresh).toMatchObject({ closed: true, sent: [] })
    expect(served.closed).toBe(false)
    expect(hub.size).toBe(1)
  })

  // Builds are async, so two in flight can resolve out of order, and the
  // older one would leave clients stale until an unrelated change. A
  // connection's first frame is built in the same line as the broadcasts.
  it('never lets a slower build overwrite a newer one', async () => {
    const releases: Array<() => void> = []
    let n = 0
    const hub = new EventHub(() => {
      const projectId = `p${++n}`
      // First build resolves LAST — the inversion the ordering must survive.
      return new Promise<ServerSnapshot>((resolve) => {
        releases.push(() => resolve(snapshotWithProject(projectId)))
      })
    })
    const ws = new FakeWs()
    const publish = hub.add(ws)
    await Promise.resolve()
    void hub.publishSnapshot()
    await Promise.resolve()

    // Only one build is in flight; the second call folded into it.
    expect(releases).toHaveLength(1)
    releases[0]()
    await new Promise((r) => setImmediate(r))

    // Folding does not lose the request: a second build runs after the first.
    expect(releases).toHaveLength(2)
    releases[1]()
    await publish

    const last = JSON.parse(ws.sent[ws.sent.length - 1]) as { data: ServerSnapshot }
    expect(last.data.projects[0].id).toBe('p2')
  })

  // The trailing call of a coalesced burst often lands mid-build; folding
  // must not drop it, or the final snapshot would predate the burst's end.
  it('runs a final build for a publish that arrived mid-build', async () => {
    let builds = 0
    let current = emptySnapshot()
    const hub = new EventHub(() => {
      builds++
      const snapshot = current
      return Promise.resolve().then(() => snapshot)
    })
    const running = hub.add(new FakeWs())
    current = snapshotWithProject('late')
    void hub.publishSnapshot()
    await running
    expect(builds).toBe(2)
  })
})

// The build registry comes from the runtime, so each case installs a fake
// one; building a snapshot with no runtime registered is a wiring bug.

describe('buildSnapshot', () => {
  beforeEach(() => { installFakeWorkspaceDriver() })

  it('returns all state slices', async () => {
    const snap = await buildSnapshot()
    expect(Array.isArray(snap.workspaces)).toBe(true)
    expect(Array.isArray(snap.stale)).toBe(true)
    expect(Array.isArray(snap.projects)).toBe(true)
    expect(Array.isArray(snap.provisioning)).toBe(true)
    expect(snap.gitAuthFailures).toEqual({})
    expect(Array.isArray(snap.imageBuilds)).toBe(true)
    expect(snap.planUsage).toEqual({})
    expect(snap.codexPlanUsage).toEqual({})
  })

  it('carries when the server started, the same in every snapshot', async () => {
    const first = (await buildSnapshot()).startedAtMs
    expect(first).toBeLessThanOrEqual(Date.now())
    expect((await buildSnapshot()).startedAtMs).toBe(first)
  })

  it('says the server is settling until its driver has attached', async () => {
    expect((await buildSnapshot()).settling).toBe(false)
    beginSettling()
    expect((await buildSnapshot()).settling).toBe(true)
    workspacesListed()
    expect((await buildSnapshot()).settling).toBe(false)
  })

  it('names the feedback endpoint\'s host only when the server has one', async () => {
    expect((await buildSnapshot()).feedbackHost).toBeNull()
    vi.stubEnv('YAAC_FEEDBACK_URL', 'https://feedback.example.test/v1')
    try {
      expect((await buildSnapshot()).feedbackHost).toBe('feedback.example.test')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('buildSnapshot image builds', () => {
  const PROJ = '9d3c1f0e-5b7a-4c2d-8e6f-1a2b3c4d5e6f'
  const minutesAgo = (m: number): Date => new Date(Date.now() - m * 60_000)

  /** An image of the project with one revision, and builds of it, oldest
   *  first. */
  async function builtImage(name: string, builds: Array<{ status: ImageBuildStatus; queuedAt: Date; finishedAt?: Date }>): Promise<void> {
    const image = await insertImage({ projectId: PROJ }, name)
    const revision = await insertImageRevision({ imageId: image.id, dockerfile: 'FROM x', files: {}, contentHash: name, author: BUILT_IN_USER_ID })
    for (const b of builds) {
      await insertImageBuild({
        imageId: image.id, revisionId: revision.id, projectId: PROJ, layer: 'project', tag: `${name}:${b.status}`,
        reason: 'save', ...b,
      })
    }
  }

  // The building pill: what is queued or running, and a failure of the
  // last hour that no later build of the same image replaced.
  it('includes builds in flight and recent failures not since replaced', async () => {
    await builtImage('live', [{ status: 'running', queuedAt: minutesAgo(2) }, { status: 'queued', queuedAt: minutesAgo(1) }])
    await builtImage('broken', [{ status: 'failed', queuedAt: minutesAgo(4), finishedAt: minutesAgo(3) }])
    await builtImage('fixed', [
      { status: 'failed', queuedAt: minutesAgo(10), finishedAt: minutesAgo(9) },
      { status: 'succeeded', queuedAt: minutesAgo(5), finishedAt: minutesAgo(4) },
    ])
    await builtImage('stale', [{ status: 'failed', queuedAt: minutesAgo(180), finishedAt: minutesAgo(120) }])

    installFakeWorkspaceDriver()
    const snap = await buildSnapshot()
    expect(snap.imageBuilds.map((b) => [b.imageName, b.status]).sort()).toEqual([
      ['broken', 'failed'], ['live', 'queued'], ['live', 'running'],
    ])
    expect(snap.imageBuilds.find((b) => b.status === 'running')).toMatchObject({ revisionNumber: 1, scope: 'project', projectId: PROJ })

    // A runtime that builds no images shows none.
    installFakeWorkspaceDriver({ kind: 'containerless' })
    expect((await buildSnapshot()).imageBuilds).toEqual([])
  })
})

describe('buildSnapshot provisioning', () => {
  beforeEach(() => { installFakeWorkspaceDriver() })
  beforeEach(() => { clearAllProvisioningForTests() })
  afterEach(() => { clearAllProvisioningForTests() })

  it('includes a provisioning entry that has no live session yet', async () => {
    registerProvisioning({ workspaceId: 'prov-1', projectId: 'p', tool: 'claude', kind: 'create' })
    const snap = await buildSnapshot()
    expect(snap.provisioning.map((e) => e.workspaceId)).toEqual(['prov-1'])
  })

  it('hides a listed session that is still provisioning, keeping the row', async () => {
    // A workspace lists as active mid-setup (running, tmux up, no agent
    // windows yet); the provisioning row must win until the create route
    // removes it, or clients attach to a half-built workspace.
    vi.mocked(listActiveWorkspaces).mockResolvedValueOnce({
      workspaces: [{
        workspaceId: 'prov-2', projectId: 'p',
        status: 'waiting', createdAt: '2026-01-01 00:00:00', sessions: [], conversations: [],
        repos: [], cwd: '', blockedHosts: [], forwardedPorts: [], unforwardedPorts: [],
      }],
      stale: [],
      gitAuthFailures: {},
    })
    registerProvisioning({ workspaceId: 'prov-2', projectId: 'p', tool: 'claude', kind: 'create' })
    const snap = await buildSnapshot()
    expect(snap.workspaces).toEqual([])
    expect(snap.provisioning.map((e) => e.workspaceId)).toEqual(['prov-2'])
  })

  it('hides a held workspace while it restarts', async () => {
    // A restart keeps the row's stop until it succeeds, so the workspace is
    // still held; the provisioning row stands in for it meanwhile.
    vi.mocked(listHeldWorkspaces).mockResolvedValueOnce([{
      workspaceId: 'held-1', projectId: 'p', sessions: [], stoppedAt: '2026-01-01 00:00:00', deathSeenBy: [],
    }])
    registerProvisioning({ workspaceId: 'held-1', projectId: 'p', tool: 'claude', kind: 'restart' })
    const snap = await buildSnapshot()
    expect(snap.heldWorkspaces).toEqual([])
    expect(snap.provisioning.map((e) => e.workspaceId)).toEqual(['held-1'])
  })

  it('hides a claimed spare under the create row that claimed it', async () => {
    // A claim inserts the spare's row before the create resolves; listing it
    // would show it beside the row still creating it.
    vi.mocked(listActiveWorkspaces).mockResolvedValueOnce({
      workspaces: [{
        workspaceId: 'spare-1', projectId: 'p',
        status: 'waiting', createdAt: '2026-01-01 00:00:00', sessions: [], conversations: [],
        repos: [], cwd: '', blockedHosts: [], forwardedPorts: [], unforwardedPorts: [],
      }],
      stale: [],
      gitAuthFailures: {},
    })
    registerProvisioning({ workspaceId: 'req-1', projectId: 'p', tool: 'claude', kind: 'create' })
    claimProvisioning('req-1', 'spare-1')
    const snap = await buildSnapshot()
    expect(snap.workspaces).toEqual([])
    expect(snap.provisioning).toMatchObject([{ workspaceId: 'req-1', claimedId: 'spare-1' }])
  })

  it('lists a claimed spare once the create that claimed it fails', async () => {
    // The claim succeeded but the route failed afterwards (holding its
    // prompt): the failed row lingers until dismissed, and
    // the claimed workspace must not stay hidden with it.
    vi.mocked(listActiveWorkspaces).mockResolvedValueOnce({
      workspaces: [{
        workspaceId: 'spare-2', projectId: 'p',
        status: 'waiting', createdAt: '2026-01-01 00:00:00', sessions: [], conversations: [],
        repos: [], cwd: '', blockedHosts: [], forwardedPorts: [], unforwardedPorts: [],
      }],
      stale: [],
      gitAuthFailures: {},
    })
    registerProvisioning({ workspaceId: 'req-2', projectId: 'p', tool: 'claude', kind: 'create' })
    claimProvisioning('req-2', 'spare-2')
    failProvisioning('req-2', 'prompt delivery timed out')
    const snap = await buildSnapshot()
    expect(snap.workspaces.map((w) => w.workspaceId)).toEqual(['spare-2'])
    expect(snap.provisioning).toMatchObject([{ workspaceId: 'req-2', error: 'prompt delivery timed out' }])
    expect(snap.provisioning[0].claimedId).toBeUndefined()
  })

  it('lists the session once its provisioning entry is removed (the hand-off)', async () => {
    vi.mocked(listActiveWorkspaces).mockResolvedValue({
      workspaces: [{
        workspaceId: 'prov-3', projectId: 'p',
        status: 'waiting', createdAt: '2026-01-01 00:00:00', sessions: [], conversations: [],
        repos: [], cwd: '', blockedHosts: [], forwardedPorts: [], unforwardedPorts: [],
      }],
      stale: [],
      gitAuthFailures: {},
    })
    registerProvisioning({ workspaceId: 'prov-3', projectId: 'p', tool: 'claude', kind: 'create' })
    removeProvisioning('prov-3')
    const snap = await buildSnapshot()
    expect(snap.workspaces.map((s) => s.workspaceId)).toEqual(['prov-3'])
    expect(snap.provisioning).toEqual([])
    vi.mocked(listActiveWorkspaces).mockResolvedValue({ workspaces: [], stale: [], gitAuthFailures: {} })
  })
})

describe('buildSnapshot prompts', () => {
  beforeEach(() => { installFakeWorkspaceDriver() })
  afterEach(() => { clearAllProvisioningForTests() })

  const PROJ = '4dc844ab-ccfc-4d13-8d08-7c1c7fcec557'

  it('carries only a preview of every prompt, never cutting a character in half', async () => {
    // An emoji straddles the cut, so a plain slice would end in half of it.
    const cutAt = (n: number): string => `${'x'.repeat(n - 1)}🙂${'y'.repeat(MAX_PROMPT_BYTES - n - 4)}`
    const long = cutAt(PROMPT_PREVIEW_LENGTH)
    const preview = 'x'.repeat(PROMPT_PREVIEW_LENGTH - 1)
    const conversationPrompt = cutAt(CONVERSATION_PROMPT_PREVIEW_LENGTH)
    vi.mocked(listActiveWorkspaces).mockResolvedValueOnce({
      workspaces: [{
        workspaceId: 'w-1', projectId: 'p', prompt: long,
        status: 'running', createdAt: '2026-01-01 00:00:00', sessions: [],
        conversations: [{ conversationId: 'a-1', tool: 'claude', ordinal: 0, active: true, prompt: conversationPrompt }],
        repos: [], cwd: '', blockedHosts: [], forwardedPorts: [], unforwardedPorts: [],
      }],
      stale: [],
      gitAuthFailures: {},
    })
    vi.mocked(listHeldWorkspaces).mockResolvedValueOnce([{
      workspaceId: 'held', projectId: 'p', sessions: [], prompt: long, stoppedAt: '2026-01-01 00:00:00', deathSeenBy: [],
    }])
    registerProvisioning({ workspaceId: 'req-1', projectId: 'p', tool: 'claude', kind: 'create', prompt: long })
    await insertQueuedWorkspace(PROJ, { parentWorkspaceId: 'w-1' }, {
      prompt: long, tool: 'claude', model: 'opus', mode: 'tui', permissionMode: 'manual', repos: [], nested: false, cwd: '.',
    })
    await insertDraftWorkspace(PROJ, { prompt: long, tool: 'claude', mode: 'tui', permissionMode: 'manual' })

    const snap = await buildSnapshot()
    // Nothing searches a conversation's prompt, so it keeps less.
    expect(snap.workspaces[0]?.conversations[0]?.prompt).toBe('x'.repeat(CONVERSATION_PROMPT_PREVIEW_LENGTH - 1))
    expect([
      snap.workspaces[0]?.prompt,
      snap.heldWorkspaces[0]?.prompt,
      snap.provisioning[0]?.prompt,
      snap.queuedWorkspaces[0]?.prompt,
      snap.draftWorkspaces[0]?.prompt,
    ]).toEqual(Array<string>(5).fill(preview))
  })
})

describe('buildSnapshot stopped counts', () => {
  beforeEach(() => { installFakeWorkspaceDriver() })
  beforeEach(() => { clearAllProvisioningForTests() })
  afterEach(() => { clearAllProvisioningForTests() })

  const PROJ = '4dc844ab-ccfc-4d13-8d08-7c1c7fcec557'

  it('leaves out the stops the snapshot draws a row of their own for', async () => {
    // Every member's stop is recorded. One is still stopping, one is held,
    // one is restarting, and a create stopped mid-provision keeps its failed
    // row but is listed as stopped too.
    const { groupId } = await createWorkspaceGroup(PROJ, 'Counts', null)
    for (const workspaceId of ['stopping', 'held', 'back', 'failed', 'plain']) {
      await recordWorkspaceCreated({ projectId: PROJ, workspaceId, groupId })
      await recordWorkspaceStopped(PROJ, workspaceId)
    }
    vi.mocked(listActiveWorkspaces).mockResolvedValueOnce({
      workspaces: [{
        workspaceId: 'stopping', projectId: PROJ, groupId,
        status: 'running', stopping: true, createdAt: '2026-01-01 00:00:00', sessions: [], conversations: [],
        repos: [], cwd: '', blockedHosts: [], forwardedPorts: [], unforwardedPorts: [],
      }],
      stale: [],
      gitAuthFailures: {},
    })
    vi.mocked(listHeldWorkspaces).mockResolvedValueOnce([{
      workspaceId: 'held', projectId: PROJ, sessions: [], groupId, stoppedAt: '2026-01-01 00:00:00', deathSeenBy: [],
    }])
    registerProvisioning({ workspaceId: 'back', projectId: PROJ, tool: 'claude', kind: 'restart', groupId })
    registerProvisioning({ workspaceId: 'failed', projectId: PROJ, tool: 'claude', kind: 'create', groupId })
    failProvisioning('failed', 'stopped')

    const snap = await buildSnapshot()
    expect(snap.workspaceGroups.find((g) => g.groupId === groupId)?.stoppedCount).toBe(2)
  })
})
