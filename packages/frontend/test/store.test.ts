import { describe, it, expect, beforeEach } from 'vitest'
import { CHANGES_TARGET, FILES_TARGET } from '#lib/files'
import {
  isSessionUnread, isUnreadWaiting, isUnseenDeath, defaultViewMode, mergeProvisioning, paneViewKey,
  resolveActiveProject, resolveVacantSelection, unreadWaitingByProject, unseenDeaths, useUiStore,
} from '#lib/store'
import type {
  ListedAgentStatus, ProvisioningWorkspaceEntry, ServerSnapshot, WorkspaceListEntry,
} from '@yaac/shared/types'
import { previewTarget } from '#lib/preview'
import { sessionEntry, workspaceEntry } from './harness'

const initial = useUiStore.getState()

beforeEach(() => {
  useUiStore.setState(initial, true)
})

describe('pending-delete tracking', () => {
  it('beginDelete adds an id, with no duplicates', () => {
    useUiStore.getState().beginDelete('a')
    useUiStore.getState().beginDelete('a')
    useUiStore.getState().beginDelete('b')
    expect(useUiStore.getState().pendingDeleteIds).toEqual(['a', 'b'])
  })

  it('endDelete removes a tracked id and is a no-op for untracked ones', () => {
    useUiStore.getState().beginDelete('a')
    useUiStore.getState().beginDelete('b')
    useUiStore.getState().endDelete('a')
    expect(useUiStore.getState().pendingDeleteIds).toEqual(['b'])
    useUiStore.getState().endDelete('missing')
    expect(useUiStore.getState().pendingDeleteIds).toEqual(['b'])
  })
})

describe('optimistic deleted tracking', () => {
  const entry = (workspaceId: string) => ({
    workspaceId, projectId: 'p', createdAt: '2026-01-01 00:00:00',
    stoppedAt: '2026-01-01 00:00:01', prompt: 'hi', deathSeenBy: [], sessions: [], conversations: [],
  })

  it('addOptimisticStopped prepends, with no duplicates', () => {
    useUiStore.getState().addOptimisticStopped(entry('a'))
    useUiStore.getState().addOptimisticStopped(entry('b'))
    useUiStore.getState().addOptimisticStopped(entry('a'))
    expect(useUiStore.getState().optimisticStopped.map((e) => e.workspaceId)).toEqual(['b', 'a'])
  })

  it('removeOptimisticStopped drops a tracked id and no-ops otherwise', () => {
    useUiStore.getState().addOptimisticStopped(entry('a'))
    useUiStore.getState().addOptimisticStopped(entry('b'))
    useUiStore.getState().removeOptimisticStopped('a')
    expect(useUiStore.getState().optimisticStopped.map((e) => e.workspaceId)).toEqual(['b'])
    useUiStore.getState().removeOptimisticStopped('missing')
    expect(useUiStore.getState().optimisticStopped.map((e) => e.workspaceId)).toEqual(['b'])
  })
})

describe('markWaitingSeen', () => {
  it('shows the session as read in the held snapshot, leaving the others', () => {
    const waiting = (sessionId: string) => sessionEntry({ sessionId, status: 'waiting' })
    useUiStore.setState({
      snapshot: {
        workspaces: [
          workspaceEntry({ workspaceId: 'w1', sessions: [waiting('a'), waiting('b')] }),
          workspaceEntry({ workspaceId: 'w2', sessions: [waiting('c')] }),
        ],
      } as unknown as ServerSnapshot,
    })
    useUiStore.getState().markWaitingSeen('a', 'me')
    expect(useUiStore.getState().snapshot?.workspaces.map((w) => w.sessions.map((s) => s.waitingSeenBy)))
      .toEqual([[['me'], undefined], [undefined]])
  })

  it('is a no-op before the first snapshot', () => {
    useUiStore.setState({ snapshot: undefined })
    const before = useUiStore.getState()
    useUiStore.getState().markWaitingSeen('a', 'me')
    expect(useUiStore.getState()).toBe(before)
  })
})

describe('isUnseenDeath', () => {
  it('flags an abnormal death the server has not marked seen by the viewer', () => {
    expect(isUnseenDeath({ deathReason: 'oom', deathSeenBy: [] }, 'me')).toBe(true)
    expect(isUnseenDeath({ deathReason: 'oom', deathSeenBy: ['owner'] }, 'me')).toBe(true)
    expect(isUnseenDeath({ deathReason: 'oom', deathSeenBy: ['owner', 'me'] }, 'me')).toBe(false)
  })

  it('never flags a plain user delete (no deathReason), seen or not', () => {
    expect(isUnseenDeath({ deathSeenBy: [] }, 'me')).toBe(false)
    expect(isUnseenDeath({ deathReason: undefined, deathSeenBy: [] }, 'me')).toBe(false)
  })
})

describe('unseenDeaths', () => {
  it('counts the deaths the viewer has not seen, whoever else has', () => {
    const counts = { deaths: 3, deathsSeenBy: { owner: 3, me: 1 } }
    expect(unseenDeaths(counts, 'me')).toBe(2)
    expect(unseenDeaths(counts, 'other')).toBe(3)
  })
})

describe('isSessionUnread', () => {
  it('flags a waiting session the server has not marked seen by the viewer', () => {
    expect(isSessionUnread({ status: 'waiting' }, 'me')).toBe(true)
    expect(isSessionUnread({ status: 'waiting', waitingSeenBy: ['owner'] }, 'me')).toBe(true)
    expect(isSessionUnread({ status: 'waiting', waitingSeenBy: ['owner', 'me'] }, 'me')).toBe(false)
  })

  it('never flags a running session, or one that has no status', () => {
    expect(isSessionUnread({ status: 'running' }, 'me')).toBe(false)
    expect(isSessionUnread({}, 'me')).toBe(false)
  })
})

describe('isUnreadWaiting', () => {
  it('flags a workspace with any unread session, even beside a read one', () => {
    const read = sessionEntry({ sessionId: 'a', status: 'waiting', waitingSeenBy: ['me'] })
    const unread = sessionEntry({ sessionId: 'b', status: 'waiting' })
    expect(isUnreadWaiting({ sessions: [read, unread] }, 'me')).toBe(true)
    expect(isUnreadWaiting({ sessions: [read] }, 'me')).toBe(false)
    expect(isUnreadWaiting({ sessions: [] }, 'me')).toBe(false)
  })
})

describe('unreadWaitingByProject', () => {
  const s = (workspaceId: string, projectId: string, status: ListedAgentStatus, seen?: true) => ({
    workspaceId,
    projectId,
    sessions: [sessionEntry({ status, ...(seen ? { waitingSeenBy: ['me'] } : {}) })],
  })

  it('counts only unread waiting workspaces, grouped by project', () => {
    const workspaces = [
      s('w1', 'p1', 'waiting'),
      s('w2', 'p1', 'waiting', true),
      s('r1', 'p1', 'running'),
      s('w3', 'p2', 'waiting'),
    ]
    expect(unreadWaitingByProject(workspaces, 'me')).toEqual({ p1: 1, p2: 1 })
  })

  it('counts an asking workspace even once viewed, and no background one', () => {
    const workspaces = [{ ...s('a1', 'p1', 'waiting', true), asking: true as const }, s('b1', 'p1', 'background')]
    expect(unreadWaitingByProject(workspaces, 'me')).toEqual({ p1: 1 })
  })

  it('omits projects with no unread waiting workspaces', () => {
    const workspaces = [s('w1', 'p1', 'waiting', true), s('r1', 'p2', 'running')]
    expect(unreadWaitingByProject(workspaces, 'me')).toEqual({})
  })

  it('excludes workspaces whose stop is in flight or that the server marks stopping', () => {
    const workspaces = [
      s('w1', 'p1', 'waiting'),
      { ...s('w2', 'p1', 'waiting'), stopping: true },
      s('w3', 'p1', 'waiting'),
    ]
    expect(unreadWaitingByProject(workspaces, 'me', ['w1'])).toEqual({ p1: 1 })
  })
})

describe('resolveActiveProject', () => {
  const project = (id: string, owner = 'me') => ({ id, name: `${id}-name`, owner }) as ServerSnapshot['projects'][number]
  const snapshot = {
    projects: [project('a'), project('b'), project('theirs', 'ada')],
    workspaces: [workspaceEntry({ workspaceId: 'wb', projectId: 'b' })],
  }

  it.each([
    ['a listed project stays', 'a', 'wa', [], null],
    ['a teammate\'s project switches to viewing them', 'theirs', null, [], { viewedUserId: 'ada' }],
    ['a project being added stays', 'adding', null, ['adding'], null],
    ['a project\'s name finds its id', 'b-name', null, [], { activeProjectId: 'b' }],
    ['no project takes the selected workspace\'s', null, 'wb', [], { activeProjectId: 'b' }],
    ['a removed project falls back to the first', 'gone', 'w-gone', [], { activeProjectId: 'a', selectedWorkspaceId: null, selectedObject: null }],
    ['no selection opens the first', null, null, [], { activeProjectId: 'a', selectedWorkspaceId: null, selectedObject: null }],
  ])('%s', (_case, activeProjectId, selectedWorkspaceId, pending, patch) => {
    expect(resolveActiveProject({ activeProjectId, selectedWorkspaceId }, snapshot, 'me', pending)).toEqual(patch)
  })

  it('clears the selection when there are no projects, and goes back to their list on a phone', () => {
    const none = { projects: [], workspaces: [] }
    expect(resolveActiveProject({ activeProjectId: 'gone', selectedWorkspaceId: 'w' }, none, 'me', []))
      .toEqual({ activeProjectId: null, selectedWorkspaceId: null, mobileScreen: 'projects' })
    expect(resolveActiveProject({ activeProjectId: null, selectedWorkspaceId: null }, none, 'me', [])).toBeNull()
  })
})

describe('resolveVacantSelection', () => {
  const args = (over: Partial<Parameters<typeof resolveVacantSelection>[0]> = {}) => ({
    previousProjectId: 'p1',
    activeProjectId: 'p1',
    selectedWorkspaceId: 'w1',
    rowIds: ['w1', 'w2'],
    claims: {},
    inFlight: [],
    ...over,
  })

  it('leaves a live selection — and a provisioning one — alone', () => {
    expect(resolveVacantSelection(args())).toBeNull()
    // Mid-create: the provisioning row is a sidebar row like any other.
    expect(resolveVacantSelection(args({ selectedWorkspaceId: 'new', rowIds: ['new', 'w1'] }))).toBeNull()
  })

  it('takes the topmost row when the open workspace vanished', () => {
    // e.g. a CLI delete or the stale reaper: the selection is set but its
    // workspace is no longer a selectable row. Topmost means the sidebar's first
    // row; the caller passes display order.
    expect(resolveVacantSelection(args({ selectedWorkspaceId: 'gone' }))).toBe('w1')
    expect(resolveVacantSelection(args({ selectedWorkspaceId: 'gone', rowIds: ['w2', 'w1'] }))).toBe('w2')
  })

  it('keeps a stopped selection, or one still being looked up, which the pane shows read-only', () => {
    expect(resolveVacantSelection(args({ selectedWorkspaceId: 'stopped', stopped: true }))).toBeNull()
    expect(resolveVacantSelection(args({ selectedWorkspaceId: 'stopped', stopped: false }))).toBe('w1')
  })

  it('follows a create into the prewarmed spare it claimed, once the spare lists', () => {
    const claims = { req: 'spare' }
    // The create's row resolved but the spare hasn't listed yet: wait for it
    // rather than handing the pane to some other row.
    expect(resolveVacantSelection(args({ selectedWorkspaceId: 'req', claims }))).toBeNull()
    expect(resolveVacantSelection(args({
      selectedWorkspaceId: 'req', claims, rowIds: ['w1', 'spare'],
    }))).toBe('spare')
    // Once the create's row goes, the pane looks its id up as a stopped
    // workspace. The claim is followed without waiting on that lookup.
    expect(resolveVacantSelection(args({
      selectedWorkspaceId: 'req', claims, rowIds: ['w1', 'spare'], stopped: true,
    }))).toBe('spare')
    // A project switch is not the create resolving, so take the top row.
    expect(resolveVacantSelection(args({
      previousProjectId: 'p0', selectedWorkspaceId: 'req', claims,
    }))).toBe('w1')
  })

  it('holds a vanished selection whose provision is still in flight', () => {
    // The snapshot has neither the row nor its workspace. The create's result
    // may still say where it went, so the pane is not handed away.
    expect(resolveVacantSelection(args({ selectedWorkspaceId: 'req', inFlight: ['req'] }))).toBeNull()
  })

  it('takes the topmost row of a project switched into', () => {
    expect(resolveVacantSelection(args({
      previousProjectId: 'p0', selectedWorkspaceId: null,
    }))).toBe('w1')
  })

  it('reopens the workspace last open in a project switched into, while it is still a row', () => {
    expect(resolveVacantSelection(args({
      previousProjectId: 'p0', selectedWorkspaceId: null, remembered: 'w2',
    }))).toBe('w2')
    expect(resolveVacantSelection(args({
      previousProjectId: 'p0', selectedWorkspaceId: null, remembered: 'gone',
    }))).toBe('w1')
    // Within the project, a vanished workspace still hands off to the top row.
    expect(resolveVacantSelection(args({ selectedWorkspaceId: 'gone', remembered: 'w2' }))).toBe('w1')
    // Only a cleared selection is restored, never a stopped one.
    expect(resolveVacantSelection(args({
      previousProjectId: 'p0', selectedWorkspaceId: 'stopped', stopped: true, remembered: 'w2',
    }))).toBeNull()
  })

  it('stays empty on a first paint, and on a deselect', () => {
    // Nothing persisted: no previous project, nothing selected, so nobody has
    // chosen a workspace yet.
    expect(resolveVacantSelection(args({
      previousProjectId: null, selectedWorkspaceId: null,
    }))).toBeNull()
    // Same project, selection cleared by the user (a dismissed provisioning row).
    expect(resolveVacantSelection(args({ selectedWorkspaceId: null }))).toBeNull()
  })

  it('has nothing to fill the pane with when no row is selectable', () => {
    expect(resolveVacantSelection(args({ selectedWorkspaceId: 'gone', rowIds: [] }))).toBeNull()
    expect(resolveVacantSelection(args({ activeProjectId: null }))).toBeNull()
  })
})

describe('selection + project switching', () => {
  it('selectWorkspace sets the selected id', () => {
    useUiStore.getState().selectWorkspace('s1')
    expect(useUiStore.getState().selectedWorkspaceId).toBe('s1')
  })

  it('setActiveProject clears the open session', () => {
    useUiStore.getState().selectWorkspace('s1')
    useUiStore.getState().setActiveProject('proj')
    expect(useUiStore.getState().activeProjectId).toBe('proj')
    expect(useUiStore.getState().selectedWorkspaceId).toBeNull()
  })

  it('openWorkspace sets both project and session', () => {
    useUiStore.getState().openWorkspace('proj', 's2')
    expect(useUiStore.getState().activeProjectId).toBe('proj')
    expect(useUiStore.getState().selectedWorkspaceId).toBe('s2')
  })

  it('selectWorkspace and openWorkspace each bump focusNonce', () => {
    expect(useUiStore.getState().focusNonce).toBe(0)
    useUiStore.getState().selectWorkspace('s1')
    expect(useUiStore.getState().focusNonce).toBe(1)
    // Re-selecting the same session still bumps, so clicking it re-focuses.
    useUiStore.getState().selectWorkspace('s1')
    expect(useUiStore.getState().focusNonce).toBe(2)
    useUiStore.getState().openWorkspace('proj', 's2')
    expect(useUiStore.getState().focusNonce).toBe(3)
  })

  it('reconnectTerminal bumps only the target session nonce', () => {
    useUiStore.getState().reconnectTerminal('t1')
    useUiStore.getState().reconnectTerminal('t1')
    useUiStore.getState().reconnectTerminal('t2')
    expect(useUiStore.getState().terminalNonces).toEqual({ t1: 2, t2: 1 })
  })

  it('setWorkspaceLayout stores per-workspace pane layouts', () => {
    const ws = [
      { tabs: ['agent'], active: 'agent' },
      { tabs: ['shell:shell'], active: 'shell:shell' },
    ]
    useUiStore.getState().setWorkspaceLayout('s1', ws)
    useUiStore.getState().setWorkspaceLayout('s2', [])
    expect(useUiStore.getState().layouts).toEqual({ s1: ws, s2: [] })
  })
})

describe('optimistic provisioning tracking', () => {
  const entry = (workspaceId: string, over: Partial<ProvisioningWorkspaceEntry> = {}): ProvisioningWorkspaceEntry => ({
    workspaceId, projectId: 'p', tool: 'claude', kind: 'create', message: 'Starting…',
    createdAt: '2026-01-01 00:00:00', ...over,
  })

  it('addOptimisticProvisioning appends, with no duplicates', () => {
    useUiStore.getState().addOptimisticProvisioning(entry('a'))
    useUiStore.getState().addOptimisticProvisioning(entry('b'))
    useUiStore.getState().addOptimisticProvisioning(entry('a'))
    expect(useUiStore.getState().optimisticProvisioning.map((e) => e.workspaceId)).toEqual(['a', 'b'])
  })

  it('updateOptimisticProvisioning patches message/error and no-ops for unknown ids', () => {
    useUiStore.getState().addOptimisticProvisioning(entry('a'))
    useUiStore.getState().updateOptimisticProvisioning('a', { message: 'Pulling…' })
    expect(useUiStore.getState().optimisticProvisioning[0].message).toBe('Pulling…')
    useUiStore.getState().updateOptimisticProvisioning('a', { error: 'boom' })
    expect(useUiStore.getState().optimisticProvisioning[0].error).toBe('boom')
    useUiStore.getState().updateOptimisticProvisioning('missing', { message: 'x' })
    expect(useUiStore.getState().optimisticProvisioning).toHaveLength(1)
  })

  it('removeOptimisticProvisioning drops a tracked id and no-ops otherwise', () => {
    useUiStore.getState().addOptimisticProvisioning(entry('a'))
    useUiStore.getState().addOptimisticProvisioning(entry('b'))
    useUiStore.getState().removeOptimisticProvisioning('a')
    expect(useUiStore.getState().optimisticProvisioning.map((e) => e.workspaceId)).toEqual(['b'])
    useUiStore.getState().removeOptimisticProvisioning('missing')
    expect(useUiStore.getState().optimisticProvisioning.map((e) => e.workspaceId)).toEqual(['b'])
  })
})

describe('settleProjectOps', () => {
  it('settles an add once its id is listed, never on its name or remote', () => {
    const s = useUiStore.getState()
    // An add of a remote already listed as 'existing', under the same name.
    s.putProjectOp({ id: 'new', kind: 'add', name: 'repo', remoteUrl: 'https://h/o/repo.git' })
    s.setActiveProject('new')
    s.settleProjectOps(['existing'])
    expect(useUiStore.getState().projectOps).toHaveLength(1)

    s.settleProjectOps(['existing', 'new'])
    expect(useUiStore.getState().projectOps).toEqual([])
    expect(useUiStore.getState().activeProjectId).toBe('new')
  })

  it('settles a remove once done and unlisted, clearing the selection only if it was viewed', () => {
    const s = useUiStore.getState()
    s.putProjectOp({ id: 'gone', kind: 'remove', name: 'gone', remoteUrl: '' })
    s.putProjectOp({ id: 'viewed', kind: 'remove', name: 'viewed', remoteUrl: '' })
    s.setActiveProject('other')
    // Not done yet, though a snapshot may already leave it out.
    s.settleProjectOps(['other'])
    expect(useUiStore.getState().projectOps).toHaveLength(2)

    s.patchProjectOp('gone', { done: true })
    s.settleProjectOps(['other', 'viewed'])
    expect(useUiStore.getState().projectOps.map((o) => o.id)).toEqual(['viewed'])
    expect(useUiStore.getState().activeProjectId).toBe('other')

    s.setActiveProject('viewed')
    s.patchProjectOp('viewed', { done: true })
    s.settleProjectOps(['other'])
    expect(useUiStore.getState().projectOps).toEqual([])
    expect(useUiStore.getState().activeProjectId).toBeNull()
  })
})

describe('receiveSnapshot', () => {
  const prov = (workspaceId: string, over: Partial<ProvisioningWorkspaceEntry> = {}): ProvisioningWorkspaceEntry => ({
    workspaceId, projectId: 'p', tool: 'claude', kind: 'create', message: 'Starting…',
    createdAt: '2026-01-01 00:00:00', ...over,
  })
  const live = (workspaceId: string) => ({ workspaceId }) as WorkspaceListEntry
  const snap = (workspaces: WorkspaceListEntry[], provisioning: ProvisioningWorkspaceEntry[] = []) =>
    ({ workspaces, provisioning }) as ServerSnapshot

  it('stores the snapshot with the stops, provisioning rows and claims it settles', () => {
    const s = useUiStore.getState()
    s.beginDelete('stopping')
    s.beginDelete('gone')
    for (const id of ['listed', 'provisioning', 'pending']) s.addOptimisticProvisioning(prov(id))
    s.recordClaim('failed', 'spare-1')
    s.recordClaim('listed', 'spare-2')
    const snapshot = snap(
      [live('stopping'), live('listed')],
      [prov('provisioning', { claimedId: 'spare-3' }), prov('failed', { error: 'boom' })],
    )
    // Subscribers see the snapshot and what it settles in the same update.
    const seen: unknown[] = []
    const unsubscribe = useUiStore.subscribe((st) => seen.push([st.snapshot, st.optimisticProvisioning.length]))
    s.receiveSnapshot(snapshot)
    unsubscribe()
    expect(seen).toEqual([[snapshot, 1]])
    const after = useUiStore.getState()
    // A stop stays tracked while the workspace is listed.
    expect(after.pendingDeleteIds).toEqual(['stopping'])
    // An optimistic row goes once the server lists the id either way.
    expect(after.optimisticProvisioning.map((e) => e.workspaceId)).toEqual(['pending'])
    // Claims follow the server's rows; a failed or self-listed create forgets its claim.
    expect(after.claims).toEqual({ provisioning: 'spare-3' })
  })

  it('drops a create\'s row once the spare it claimed is listed, whichever is learned first', () => {
    const s = useUiStore.getState()
    s.addOptimisticProvisioning(prov('early'))
    s.addOptimisticProvisioning(prov('late'))
    s.recordClaim('early', 'spare-1')
    s.receiveSnapshot(snap([live('spare-1'), live('spare-2')]))
    expect(useUiStore.getState().optimisticProvisioning.map((e) => e.workspaceId)).toEqual(['late'])
    s.recordClaim('late', 'spare-2')
    expect(useUiStore.getState().optimisticProvisioning).toEqual([])
    expect(useUiStore.getState().claims).toEqual({ early: 'spare-1', late: 'spare-2' })
  })

  // What a create still has to show waits for the workspace it became.
  it('moves a create\'s launch to the spare it claimed, whichever is learned first', () => {
    const s = useUiStore.getState()
    s.setLaunch('early', { pane: 'shell' })
    s.setLaunch('late', { pane: 'files' })
    s.receiveSnapshot(snap([], [prov('early', { claimedId: 'spare-1' })]))
    s.recordClaim('late', 'spare-2')
    expect(useUiStore.getState().launches).toEqual({ 'spare-1': { pane: 'shell' }, 'spare-2': { pane: 'files' } })
    // The entry goes once its pane has opened.
    s.endLaunch('spare-2', 'pane')
    expect(useUiStore.getState().launches).toEqual({ 'spare-1': { pane: 'shell' } })
  })

  it('does not mark a stop for a workspace the last snapshot no longer lists', () => {
    useUiStore.getState().receiveSnapshot(snap([live('a')]))
    useUiStore.getState().beginDelete('died-meanwhile')
    useUiStore.getState().beginDelete('a')
    expect(useUiStore.getState().pendingDeleteIds).toEqual(['a'])
  })

  it('keeps the optimistic state\'s identity when the snapshot settles nothing', () => {
    useUiStore.getState().addOptimisticProvisioning(prov('pending'))
    useUiStore.getState().receiveSnapshot(snap([]))
    const before = useUiStore.getState()
    useUiStore.getState().receiveSnapshot(snap([]))
    const after = useUiStore.getState()
    expect(after.optimisticProvisioning).toBe(before.optimisticProvisioning)
    expect(after.claims).toBe(before.claims)
    expect(after.pendingDeleteIds).toBe(before.pendingDeleteIds)
  })
})

describe('mergeProvisioning', () => {
  const e = (workspaceId: string, over: Partial<ProvisioningWorkspaceEntry> = {}): ProvisioningWorkspaceEntry => ({
    workspaceId, projectId: 'p', tool: 'claude', kind: 'create', message: 'm',
    createdAt: '2026-01-01 00:00:00', ...over,
  })

  it('dedupes by id with the snapshot row winning', () => {
    const merged = mergeProvisioning([e('a', { message: 'live' })], [e('a', { message: 'optim' }), e('b')])
    expect(merged.find((x) => x.workspaceId === 'a')?.message).toBe('live')
    expect(merged.map((x) => x.workspaceId)).toEqual(['a', 'b'])
  })

  it('sorts by createdAt then id', () => {
    const merged = mergeProvisioning([], [
      e('b', { createdAt: '2026-01-01 00:00:02' }),
      e('a', { createdAt: '2026-01-01 00:00:01' }),
    ])
    expect(merged.map((x) => x.workspaceId)).toEqual(['a', 'b'])
  })
})

describe('view mode (tiles vs tabs)', () => {
  it('defaults by viewport width when nothing is persisted', () => {
    expect(defaultViewMode(1440)).toBe('tiles')
    expect(defaultViewMode(800)).toBe('tabs')
  })

  it('setActiveTab is per workspace', () => {
    useUiStore.getState().setActiveTab('s1', 'shell:shell')
    useUiStore.getState().setActiveTab('s2', 'agent')
    expect(useUiStore.getState().activeTabs).toEqual({ s1: 'shell:shell', s2: 'agent' })
  })

  it('setActiveTab records without focusing and no-ops on the same value', () => {
    const nonce = useUiStore.getState().focusNonce
    useUiStore.getState().setActiveTab('s1', 'agent')
    expect(useUiStore.getState().focusNonce).toBe(nonce)
    // A no-op re-record keeps state identity (no re-render); the focus recorder
    // fires again on every shortcut-driven focus.
    const before = useUiStore.getState().activeTabs
    useUiStore.getState().setActiveTab('s1', 'agent')
    expect(useUiStore.getState().activeTabs).toBe(before)
  })

  it('focusTerminal records the active terminal and bumps focusNonce', () => {
    const nonce = useUiStore.getState().focusNonce
    useUiStore.getState().focusTerminal('s1', 'window:@2')
    expect(useUiStore.getState().activeTabs.s1).toBe('window:@2')
    expect(useUiStore.getState().focusNonce).toBe(nonce + 1)
    // Re-focusing the active terminal still bumps, so Alt+N re-focuses.
    useUiStore.getState().focusTerminal('s1', 'window:@2')
    expect(useUiStore.getState().focusNonce).toBe(nonce + 2)
  })

  it('setPaneView merges into one pane’s view state and no-ops on the same values', () => {
    const key = paneViewKey('s1', 'files')
    useUiStore.getState().setPaneView(key, { expanded: ['a.ts', 'b.ts'] })
    useUiStore.getState().setPaneView(key, { scroll: 120 })
    useUiStore.getState().setPaneView(paneViewKey('s2', 'files'), { showIgnored: true })
    expect(useUiStore.getState().paneView).toEqual({
      's1|files': { expanded: ['a.ts', 'b.ts'], scroll: 120 },
      's2|files': { showIgnored: true },
    })
    // Re-recording the same values keeps state identity (no needless render).
    const before = useUiStore.getState().paneView
    useUiStore.getState().setPaneView(key, { scroll: 120 })
    expect(useUiStore.getState().paneView).toBe(before)
  })

  it('setFindPending raises and clears the focus request, no-oping on the same value', () => {
    expect(useUiStore.getState().findPending).toBeNull()
    useUiStore.getState().setFindPending(FILES_TARGET)
    expect(useUiStore.getState().findPending).toBe(FILES_TARGET)
    useUiStore.getState().setFindPending(null)
    expect(useUiStore.getState().findPending).toBeNull()
    // Clearing an already-clear request keeps state identity (no needless render).
    const before = useUiStore.getState()
    useUiStore.getState().setFindPending(null)
    expect(useUiStore.getState()).toBe(before)
  })

  it('openPreview (per port) and openChanges add their pane once, as a focused column', () => {
    useUiStore.getState().setPaneView(paneViewKey('s1', CHANGES_TARGET), { find: 'x', flat: false })
    useUiStore.getState().openPreview('s1', 3000)
    useUiStore.getState().openChanges('s1')
    useUiStore.getState().openPreview('s1', 4000)
    useUiStore.getState().openPreview('s1', 3000)
    const state = useUiStore.getState()
    expect(state.layouts.s1).toEqual([
      { tabs: [previewTarget(3000)], active: previewTarget(3000) },
      { tabs: [CHANGES_TARGET], active: CHANGES_TARGET },
      { tabs: [previewTarget(4000)], active: previewTarget(4000) },
    ])
    expect(state.activeTabs.s1).toBe(previewTarget(3000))
    // The Changes pane is asked to focus its filter, cleared so it lists
    // every change; the rest of its view state stays.
    expect(state.findPending).toBe(CHANGES_TARGET)
    expect(state.paneView[paneViewKey('s1', CHANGES_TARGET)]).toEqual({ find: '', flat: false })
  })

  it('openFile places a file beside the explorer, then as a tab of the file column, and focuses it', () => {
    useUiStore.getState().openFiles('s1')
    useUiStore.getState().openFile('s1', 'src/a.ts')
    useUiStore.getState().openFile('s1', 'src/b.ts')
    expect(useUiStore.getState().layouts.s1).toEqual([
      { tabs: ['files'], active: 'files' },
      { tabs: ['file:src/a.ts', 'file:src/b.ts'], active: 'file:src/b.ts' },
    ])
    expect(useUiStore.getState().activeTabs.s1).toBe('file:src/b.ts')
    // Opening one already open only surfaces it.
    useUiStore.getState().openFile('s1', 'src/a.ts')
    expect(useUiStore.getState().layouts.s1?.[1]).toEqual({ tabs: ['file:src/a.ts', 'file:src/b.ts'], active: 'file:src/a.ts' })
  })

  it('renameFiles moves the open panes and dirty marks under a renamed folder', () => {
    useUiStore.getState().openFile('s1', 'src/a.ts')
    useUiStore.getState().openFile('s1', 'other.ts')
    useUiStore.getState().setFileDirty('s1', 'src/a.ts', true)
    useUiStore.getState().renameFiles('s1', 'src', 'lib')
    const state = useUiStore.getState()
    expect(state.layouts.s1?.flatMap((g) => g.tabs)).toEqual(['file:lib/a.ts', 'file:other.ts'])
    expect(state.dirtyFiles).toEqual({ 's1|lib/a.ts': true })
    expect(state.activeTabs.s1).toBe('file:other.ts')
    useUiStore.getState().closeFiles('s1', ['lib/a.ts'])
    expect(useUiStore.getState().layouts.s1?.flatMap((g) => g.tabs)).toEqual(['file:other.ts'])
    expect(useUiStore.getState().dirtyFiles).toEqual({})
  })
})

describe('theme preference', () => {
  it('setThemePref updates state and persists', () => {
    useUiStore.getState().setThemePref('light')
    expect(useUiStore.getState().themePref).toBe('light')
    expect(localStorage.getItem('yaac.theme.v1')).toBe('light')
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
  })
})

describe('settings modal state', () => {
  it('openSettings opens on the last-viewed section when none is given', () => {
    useUiStore.getState().setSettingsSection('shortcuts')
    useUiStore.getState().openSettings()
    const state = useUiStore.getState()
    expect(state.settingsOpen).toBe(true)
    expect(state.settingsSection).toBe('shortcuts')
    expect(state.settingsFocusTool).toBeNull()
  })

  it('openSettings can target a section with a tool sign-in focus', () => {
    useUiStore.getState().openSettings('credentials', 'codex')
    const state = useUiStore.getState()
    expect(state.settingsOpen).toBe(true)
    expect(state.settingsSection).toBe('credentials')
    expect(state.settingsFocusTool).toBe('codex')
  })

  it('openSettings can target a repo instead', () => {
    useUiStore.getState().openSettings('repos', undefined, 'repo-1')
    const state = useUiStore.getState()
    expect(state.settingsFocusTool).toBeNull()
    expect(state.settingsFocusRepo).toBe('repo-1')
  })

  it('closeSettings clears the focus and project pick but keeps the section sticky', () => {
    useUiStore.getState().openSettings('credentials', 'codex', 'proj')
    useUiStore.getState().setSettingsProjectId('proj')
    useUiStore.getState().closeSettings()
    const state = useUiStore.getState()
    expect(state.settingsOpen).toBe(false)
    expect(state.settingsFocusTool).toBeNull()
    expect(state.settingsFocusRepo).toBeNull()
    expect(state.settingsProjectId).toBeNull()
    expect(state.settingsSection).toBe('credentials')
  })

  it('a plain reopen after a focused one carries no stale focus tool', () => {
    useUiStore.getState().openSettings('credentials', 'codex')
    useUiStore.getState().closeSettings()
    useUiStore.getState().openSettings()
    expect(useUiStore.getState().settingsFocusTool).toBeNull()
  })
})

describe('remembered selection', () => {
  it('records each project\'s last workspace and each owner\'s last project, kept across a cleared selection', () => {
    const project = (id: string, owner: string) => ({ id, owner }) as ServerSnapshot['projects'][number]
    useUiStore.setState({
      snapshot: { projects: [project('mine', 'u-me'), project('hers', 'u-ada')] } as ServerSnapshot,
    })
    const s = useUiStore.getState
    s().openWorkspace('mine', 'w1')
    s().setActiveProject('hers')
    s().selectWorkspace('w9')
    s().setActiveProject('mine')
    expect(s().lastWorkspaceOf).toEqual({ mine: 'w1', hers: 'w9' })
    expect(s().lastProjectOf).toEqual({ 'u-me': 'mine', 'u-ada': 'hers' })
    // A project the snapshot does not list yet (a pending add) has no owner.
    s().setActiveProject('pending')
    expect(s().lastProjectOf).toEqual({ 'u-me': 'mine', 'u-ada': 'hers' })
  })
})
