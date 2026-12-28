import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { installFakeWorkspaceDriver, handleFixture } from '#test/support/fake-driver'
import { beginSettling, workspacesListed, isSettling, SETTLE_DEADLINE_MS } from '#runtime/status/settling'
import { StatusWatcherManager } from '#runtime/status/status-watcher'
import { _resetWorkspaceStatusStoreForTests, setAgentStatus, setLiveAgents } from '#runtime/status/status-store'
import type { StreamChild } from '#drivers/contract'

/** A stream that dials and then says nothing, so only the test classifies. */
const silent = (): StreamChild => ({ stdin: null, stdout: null, stderr: null, on: () => {}, kill: () => true })

let manager: StatusWatcherManager

beforeEach(() => {
  vi.useFakeTimers()
  installFakeWorkspaceDriver()
  manager = new StatusWatcherManager({ dial: silent, sessions: () => Promise.resolve([]), log: () => {} })
})

afterEach(() => {
  manager.stopAll()
  // Past the deadline, so no start outlives its test.
  vi.advanceTimersByTime(SETTLE_DEADLINE_MS)
  vi.useRealTimers()
  _resetWorkspaceStatusStoreForTests()
})

const watch = (...ids: string[]): void => manager.sync(ids.map((workspaceId) => handleFixture({ workspaceId })))

describe('beginSettling', () => {
  it('gives up on a workspace that never answers, counting from the listing, however long that took', () => {
    beginSettling()
    vi.advanceTimersByTime(SETTLE_DEADLINE_MS * 4)
    expect(isSettling()).toBe(true)
    watch('wedged')
    workspacesListed()
    vi.advanceTimersByTime(SETTLE_DEADLINE_MS - 1)
    expect(isSettling()).toBe(true)
    vi.advanceTimersByTime(1)
    expect(isSettling()).toBe(false)
  })
})

describe('workspacesListed', () => {
  it('settles a server with no workspaces', () => {
    beginSettling()
    expect(isSettling()).toBe(true)
    workspacesListed()
    expect(isSettling()).toBe(false)
  })
})

describe('isSettling', () => {
  it('is false in a process that never began', () => {
    expect(isSettling()).toBe(false)
  })

  it('lasts until every watched workspace has its agents classified, and never returns', () => {
    beginSettling()
    watch('a', 'b')
    workspacesListed()
    // No agents at all is an observation too.
    setLiveAgents('demo', 'a', [])
    expect(isSettling()).toBe(true)
    // Listed but not classified: it would read as waiting.
    setLiveAgents('demo', 'b', [{ handle: 'claude-1', tool: 'claude' }])
    expect(isSettling()).toBe(true)
    setAgentStatus('demo', 'b', 'claude-1', 'running')
    expect(isSettling()).toBe(false)

    // A workspace started afterwards is new, not unknown.
    watch('a', 'b', 'c')
    expect(isSettling()).toBe(false)
  })
})
