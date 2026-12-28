import { notifyWorkspaceListChanged } from '#lib/notify'
import { hasObservedAgents } from './status-store'
import { watchedWorkspaces } from './status-watcher'

/**
 * Whether a server that just started knows yet what its workspaces are
 * doing (docs/first-load.md). Until the driver has listed them, the workspace
 * list may be missing some, and until a workspace's watcher has classified
 * its agents they read as `waiting`. Clients draw nothing from a snapshot
 * taken while this lasts.
 *
 * It ends once and never comes back: a workspace started later is new, not
 * unknown.
 */

/** Once they are listed, give up waiting on a watcher that cannot reach
 *  its workspace. */
export const SETTLE_DEADLINE_MS = 15_000

let phase: 'listing' | 'watching' | 'settled' = 'settled'
let deadline: NodeJS.Timeout | undefined

/** A server start began. Nothing settles in a process that never says so,
 *  such as a test driving the app in memory. */
export function beginSettling(): void {
  phase = 'listing'
}

/** The driver holds every workspace there is, and has reported them to the
 *  status watchers. */
export function workspacesListed(): void {
  if (phase === 'listing') {
    phase = 'watching'
    deadline = setTimeout(() => {
      phase = 'settled'
      notifyWorkspaceListChanged()
    }, SETTLE_DEADLINE_MS).unref()
  }
  notifyWorkspaceListChanged()
}

export function isSettling(): boolean {
  if (phase === 'settled') return false
  if (phase === 'listing' || !watchedWorkspaces().every((w) => hasObservedAgents(w.projectId, w.workspaceId))) return true
  clearTimeout(deadline)
  phase = 'settled'
  return false
}
