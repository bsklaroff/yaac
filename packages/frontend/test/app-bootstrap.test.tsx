import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import type { ProjectSummary, ServerSnapshot, StoppedWorkspaceEntry, Whoami } from '@yaac/shared/types'
import App from '#App'
import { STOPPED_LOOKUP_MS, UNREACHABLE_MS } from '#lib/boot'
import { useUiStore } from '#lib/store'
import { REDIAL_MS } from '#lib/useEvents'
import {
  FakeSocket, mockFetch, renderWithClient, serverError, serverSnapshot, testQueryClient, TEST_USER_ID, TEST_WHOAMI, workspaceEntry,
  type FetchMock,
} from './harness'

const initial = useUiStore.getState()

/** A promise a test settles when it wants the server to answer. */
function held<T>(): { promise: Promise<T>; answer: (value: T) => void } {
  let answer!: (value: T) => void
  const promise = new Promise<T>((resolve) => { answer = resolve })
  return { promise, answer }
}

const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

describe('App start', () => {
  const PROJECT: ProjectSummary = {
    id: 'proj', name: 'widgets', addedAt: '', owner: TEST_USER_ID, workspaceCount: 1, stoppedCount: 1, deaths: 0, deathsSeenBy: {},
    createDefaults: {}, repos: [], scratchDirs: { dirs: [], sizeGiB: 32, ignoredTracked: [] }, portForwards: [], cacheVolumes: {},
    npmCache: true,
  }
  const RUNNING = workspaceEntry({ workspaceId: 'w1', projectId: 'proj', title: 'Fix the login bug' })
  const LOADED = serverSnapshot({ projects: [PROJECT], workspaces: [RUNNING] })

  let whoami: ReturnType<typeof held<Response>>
  let server: FetchMock
  let events: FakeSocket
  let shellReady: ReturnType<typeof vi.fn>

  const cover = (): HTMLElement | null => document.getElementById('boot')
  const caption = (): string | null | undefined => document.getElementById('boot-caption')?.textContent
  const page = (): HTMLElement => document.getElementById('page') as HTMLElement
  const say = (over: Partial<Whoami> = {}): Response => Response.json({ ...TEST_WHOAMI, ...over })
  const send = (snapshot: ServerSnapshot): void => act(() => events.deliver({ type: 'snapshot', data: snapshot }))

  /** The page as index.html leaves it for the app: its frame up, and its two
   *  requests on their way. */
  beforeEach(() => {
    vi.useFakeTimers()
    useUiStore.setState(initial, true)
    document.body.innerHTML = '<div id="page"></div><div id="boot"><p id="boot-caption">Connecting…</p></div>'
    FakeSocket.instances = []
    vi.stubGlobal('WebSocket', FakeSocket)
    server = mockFetch({ 'GET /api/whoami': () => new Promise(() => {}) })
    whoami = held<Response>()
    events = new FakeSocket('/api/events')
    shellReady = vi.fn()
    vi.stubGlobal('yaacEarly', { whoami: whoami.promise, events: { socket: events, frames: [] } })
    vi.stubGlobal('yaacWindow', { ready: shellReady, showServers: vi.fn() })
  })

  afterEach(() => {
    vi.useRealTimers()
    document.body.innerHTML = ''
  })

  const start = (): void => { renderWithClient(<App />, testQueryClient(null), page()) }

  type Step = 'whoami' | 'settling' | 'snapshot'
  const steps: Record<Step, () => Promise<void>> = {
    whoami: async () => {
      whoami.answer(say())
      await pass(0)
    },
    // A restarted server: its first frames miss workspaces it has yet to find.
    settling: () => { send({ ...LOADED, workspaces: [], settling: true }); return pass(0) },
    snapshot: () => { send(LOADED); return pass(0) },
  }

  it.each<{ order: Step[] }>([
    { order: ['whoami', 'snapshot'] },
    { order: ['whoami', 'settling', 'settling', 'snapshot'] },
  ])('draws nothing until $order have all come, then the whole view at once', async ({ order }) => {
    start()
    for (const step of order) {
      expect(page().textContent).toBe('')
      expect(cover()?.hidden).toBe(false)
      expect(shellReady).not.toHaveBeenCalled()
      await steps[step]()
      if (step === 'settling') expect(caption()).toBe('The server is starting…')
    }
    expect(cover()).toBeNull()
    expect(screen.getAllByText('Fix the login bug').length).toBeGreaterThan(0)
    expect(screen.queryByText(/reconnecting/i)).toBeNull()
    expect(shellReady).toHaveBeenCalled()
    // The early requests are the only ones it took.
    expect(server.called('GET /api/whoami')).toHaveLength(0)
    expect(FakeSocket.instances.filter((s) => s.url.endsWith('/api/events'))).toEqual([events])
  })

  it('shows a snapshot that came before the bundle and before whoami', async () => {
    vi.stubGlobal('yaacEarly', {
      whoami: whoami.promise,
      events: { socket: events, frames: [JSON.stringify({ type: 'snapshot', data: LOADED })] },
    })
    start()
    await pass(0)
    expect(page().textContent).toBe('')
    await steps.whoami()
    expect(screen.getAllByText('Fix the login bug').length).toBeGreaterThan(0)
  })

  it('welcomes a first user only once the snapshot says there are no projects', async () => {
    start()
    await steps.whoami()
    expect(screen.queryByText('Welcome to yaac')).toBeNull()
    send(serverSnapshot())
    expect(screen.getByText('Welcome to yaac')).toBeTruthy()
  })

  it('waits for a server that says it is starting, and asks it again', async () => {
    start()
    server.route('GET /api/whoami', serverError('RUNTIME_UNAVAILABLE', 'the server is still starting', 503))
    whoami.answer(serverError('RUNTIME_UNAVAILABLE', 'the server is still starting', 503))
    await pass(0)
    expect(caption()).toBe('The server is starting…')
    // For as long as it takes: starting is an answer, not a silence.
    await pass(UNREACHABLE_MS * 3)
    expect(cover()?.hidden).toBe(false)
    server.route('GET /api/whoami', () => say())
    await pass(4_000)
    events = FakeSocket.latest()
    send(LOADED)
    expect(screen.getAllByText('Fix the login bug').length).toBeGreaterThan(0)
  })

  it('says when a server does not answer, keeps asking, and opens once it does', async () => {
    start()
    await pass(UNREACHABLE_MS - 1)
    expect(page().textContent).toBe('')
    await pass(1)
    expect(cover()?.hidden).toBe(true)
    expect(screen.getByText(`Can’t reach ${window.location.host}`)).toBeTruthy()
    // A native shell uncovers the page for this too, and offers its servers.
    expect(shellReady).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Servers' })).toBeTruthy()

    await steps.whoami()
    await steps.snapshot()
    expect(screen.queryByText(/Can’t reach/)).toBeNull()
    expect(screen.getAllByText('Fix the login bug').length).toBeGreaterThan(0)
  })

  it('dials a server again that went quiet while starting, and offers a retry until it answers', async () => {
    start()
    await steps.whoami()
    await steps.settling()
    // Its socket stays open, as one does whose network vanished.
    await pass(REDIAL_MS)
    expect(FakeSocket.latest()).not.toBe(events)
    await pass(UNREACHABLE_MS)
    expect(cover()?.hidden).toBe(true)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    // A retry no longer claims to know that it is starting.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await pass(0)
    expect(cover()?.hidden).toBe(false)
    expect(caption()).toBe(`Connecting to ${window.location.host}…`)
    // It keeps trying by itself.
    const last = FakeSocket.latest()
    await pass(REDIAL_MS * 2)
    expect(FakeSocket.latest()).not.toBe(last)
    events = FakeSocket.latest()
    send(LOADED)
    expect(screen.getAllByText('Fix the login bug').length).toBeGreaterThan(0)
  })

  it('asks again at once on Retry, though the last request is still out', async () => {
    start()
    await pass(UNREACHABLE_MS)
    server.route('GET /api/whoami', () => say())
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await pass(0)
    expect(server.called('GET /api/whoami')).toHaveLength(1)
    events = FakeSocket.latest()
    send(LOADED)
    expect(screen.getAllByText('Fix the login bug').length).toBeGreaterThan(0)
  })

  it.each([
    ['will not identify this device', serverError('UNAUTHENTICATED', 'tailscale serve sent no user identity', 401), 'tailscale serve sent no user identity', 'This server will not say who you are'],
    ['refused to start', serverError('START_REFUSED', 'the server refused to start: secret.key is missing', 503), 'the server refused to start: secret.key is missing', 'This server did not start'],
  ])('shows the reason of a server that %s, until a retry is answered', async (_what, refusal, reason, heading) => {
    start()
    whoami.answer(refusal)
    await pass(0)
    expect(screen.getByText(reason)).toBeTruthy()
    expect(screen.getByText(heading)).toBeTruthy()
    expect(cover()?.hidden).toBe(true)
    // Nothing asks again by itself.
    await pass(60_000)
    expect(server.called('GET /api/whoami')).toHaveLength(0)

    server.route('GET /api/whoami', () => say())
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await pass(0)
    events = FakeSocket.latest()
    send(LOADED)
    expect(screen.getAllByText('Fix the login bug').length).toBeGreaterThan(0)
  })

  describe('opened on a workspace that is not running', () => {
    const STOPPED: StoppedWorkspaceEntry = {
      workspaceId: 'w-old', projectId: 'proj', createdAt: '2026-01-01 00:00:00', stoppedAt: '2026-01-02 00:00:00',
      prompt: '', title: 'Yesterday’s fix', deathSeenBy: [], sessions: [], conversations: [],
    }
    let listing: ReturnType<typeof held<unknown>>

    beforeEach(async () => {
      useUiStore.setState({ activeProjectId: 'proj', selectedWorkspaceId: 'w-old' })
      listing = held()
      server.route('GET /api/workspace/list-stopped', () => listing.promise)
      start()
      await steps.whoami()
      await steps.snapshot()
    })

    it('opens on its record, never on another workspace first', async () => {
      expect(page().textContent).toBe('')
      listing.answer({ entries: [STOPPED], total: 1 })
      await pass(0)
      expect(cover()).toBeNull()
      expect(screen.getAllByText('Yesterday’s fix').length).toBeGreaterThan(0)
      expect(useUiStore.getState().selectedWorkspaceId).toBe('w-old')
    })

    it('waits for the lookup only so long', async () => {
      await pass(STOPPED_LOOKUP_MS - 1)
      expect(page().textContent).toBe('')
      await pass(1)
      expect(cover()).toBeNull()
      expect(screen.getAllByText('Fix the login bug').length).toBeGreaterThan(0)
      // Still the selection asked for, while the answer is out.
      expect(useUiStore.getState().selectedWorkspaceId).toBe('w-old')
    })
  })
})

describe('App', () => {
  it('clears a project id the snapshot cannot resolve when there are no projects', async () => {
    // A link to a removed project, or a failed first add dismissed on a
    // phone: the workspaces screen would open on a project that is not there.
    mockFetch()
    useUiStore.setState({ activeProjectId: 'gone', selectedWorkspaceId: 'w-gone', mobileScreen: 'workspaces' })
    renderWithClient(<App />, testQueryClient(TEST_WHOAMI, serverSnapshot()))
    await waitFor(() => expect(useUiStore.getState().activeProjectId).toBeNull())
    expect(useUiStore.getState()).toMatchObject({ selectedWorkspaceId: null, mobileScreen: 'projects' })
    expect(screen.getByText('Welcome to yaac')).toBeTruthy()
  })

  it('shows the adds the server lists, as after a reload, with their clone progress', async () => {
    // This tab started neither, so it holds no op of its own: the rail and
    // the pane come from the snapshot alone.
    const server = mockFetch()
    const ADDING = '0b6c5d4e-3f2a-4b1c-8d9e-0f1a2b3c4d5e'
    const FAILED = '1c7d6e5f-4a3b-4c2d-9e0f-1a2b3c4d5e6f'
    useUiStore.setState({ activeProjectId: ADDING, selectedWorkspaceId: null, projectOps: [] })
    renderWithClient(<App />, testQueryClient(TEST_WHOAMI, serverSnapshot({
      projectAdds: [
        {
          id: ADDING, owner: TEST_USER_ID, name: 'widgets', remoteUrl: 'https://github.com/acme/widgets.git', hosted: false,
          progress: { phase: 'Receiving objects', percent: 45, detail: '1.20 MiB | 2.00 MiB/s' },
        },
        { id: FAILED, owner: TEST_USER_ID, name: 'gadgets', remoteUrl: 'https://github.com/acme/gadgets.git', hosted: false, error: 'Failed to clone: fatal: repository not found' },
        // Another user's add is theirs to show.
        { id: 'theirs', owner: 'u-ada', name: 'theirs', remoteUrl: 'https://github.com/ada/theirs.git', hosted: false },
      ],
    })))

    expect(await screen.findByText('Adding widgets')).toBeTruthy()
    expect(screen.getByRole('progressbar', { name: 'Receiving objects' }).getAttribute('aria-valuenow')).toBe('45')
    expect(screen.getByText('1.20 MiB | 2.00 MiB/s')).toBeTruthy()
    // The selection stays on the pending add rather than falling back.
    expect(useUiStore.getState().activeProjectId).toBe(ADDING)
    expect(screen.getAllByLabelText('Adding project')).toHaveLength(1)
    expect(screen.getAllByLabelText('Failed')).toHaveLength(1)

    act(() => useUiStore.getState().setActiveProject(FAILED))
    expect(await screen.findByText('Failed to clone: fatal: repository not found')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(server.calls.filter((c) => c.method === 'POST' && c.path === `/api/project/add/${FAILED}/dismiss`))
      .toHaveLength(1))
  })
})
