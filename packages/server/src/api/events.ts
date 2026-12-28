import {
  listActiveWorkspaces,
  listDraftWorkspaces,
  listHeldWorkspaces,
  listProvisioning,
  listQueuedWorkspaces,
  listRoutines,
  listWorkspaceGroups,
} from '#domain/workspaces'
import { countStoppedWorkspaces } from '#db'
import { listProjectAdds, listProjects, listWorkflowSummaries } from '#domain/projects'
import { listSiteSummaries } from '#domain/sites'
import { activeImageBuilds } from '#domain/images'
import { workspaceDriver } from '#drivers/driver'
import { planUsageForSnapshot } from '#domain/auth'
import { feedbackHost } from '#domain/feedback'
import { isSettling } from '#runtime/status'
import { errorText, serverLog } from '#lib/log'
import { previewed, withPreviews } from '#api/prompt-previews'
import type { ServerEvent, ServerSnapshot } from '@yaac/shared/types'

/** When this module loaded, which is when the server started. */
const STARTED_AT_MS = Date.now()

/** A snapshot build slower than this is logged: every page load waits on one. */
const SLOW_BUILD_MS = 500

/** Minimal surface the hub needs from a WebSocket connection. */
export interface WsLike {
  send(data: string): void
  close(): void
}

/**
 * Assemble the full server-state snapshot the webapp hydrates from: the same
 * data the HTTP reads return, in one message.
 */
export async function buildSnapshot(): Promise<ServerSnapshot> {
  // Read before the rows, so rows read while it was settling say so.
  const settling = isSettling()
  const rows = Promise.all([listActiveWorkspaces(), listHeldWorkspaces()])
    .then(([active, held]) => ({ active, held, provisioning: listProvisioning() }))
  // Shared by the project and group summaries. A stop is recorded before its
  // runtime is gone and kept through a restart, so the counts leave out every
  // workspace drawn as a row here, whichever order the record and the row
  // land in.
  const stoppedCounts = rows.then(({ active, held, provisioning }) => countStoppedWorkspaces(
    [...active.workspaces, ...held, ...provisioning.filter((p) => p.kind === 'restart')].map((w) => w.workspaceId),
  ))
  const [
    { active, held: heldWorkspaces, provisioning }, workspaceGroups, projects, usage, queuedWorkspaces, draftWorkspaces,
    routines, workflows, sites, imageBuilds,
  ] = await Promise.all([
    rows,
    listWorkspaceGroups(undefined, stoppedCounts),
    listProjects(stoppedCounts),
    planUsageForSnapshot(),
    listQueuedWorkspaces(),
    listDraftWorkspaces(),
    listRoutines(),
    listWorkflowSummaries(),
    listSiteSummaries(),
    workspaceDriver().kind === 'k8s' ? activeImageBuilds() : [],
  ])
  // A workspace with a provisioning entry is mid-create or mid-restart (or
  // failed, awaiting dismissal), so clients render the provisioning row
  // instead. The workspace lists as running before its agent and steps
  // exist; hiding it until the route drops the entry swaps the row for a ready
  // workspace in one snapshot, and no id appears in both lists. A spare
  // claimed by a create is hidden the same way, and so is a held row for a
  // workspace mid-restart, which keeps its stop until its next life starts.
  const hidden = new Set(provisioning.flatMap((p) => [p.workspaceId, p.claimedId]))
  return {
    driver: workspaceDriver().kind,
    feedbackHost: feedbackHost(),
    startedAtMs: STARTED_AT_MS,
    settling,
    workspaces: active.workspaces.filter((w) => !hidden.has(w.workspaceId)).map(withPreviews),
    workspaceGroups,
    stale: active.stale,
    projects,
    provisioning: provisioning.map((p) => previewed(p)),
    projectAdds: listProjectAdds(),
    queuedWorkspaces: queuedWorkspaces.map((e) => previewed(e)),
    heldWorkspaces: heldWorkspaces.filter((w) => !hidden.has(w.workspaceId)).map((h) => previewed(h)),
    draftWorkspaces: draftWorkspaces.map((d) => previewed(d)),
    routines: routines.map((r) => previewed(r)),
    workflows,
    sites,
    gitAuthFailures: active.gitAuthFailures,
    imageBuilds,
    ...usage,
  }
}

/**
 * Fan-out hub for the `/events` stream: holds every open connection and
 * pushes snapshots to them. It is the only consumer of `#lib/notify`, which
 * every store the snapshot reads emits on change (docs/layered-server.md).
 * Each connection gets a snapshot when it opens, then only those that differ
 * from the last one it was sent.
 */
export class EventHub {
  /** Each connection, with the last frame it was sent. */
  private readonly conns = new Map<WsLike, string | null>()
  private readonly build: () => Promise<ServerSnapshot>
  /** A build is running; concurrent publishes fold into `publishAgain`. */
  private publishing = false
  private publishAgain = false

  /** `build` defaults to the real snapshot; tests inject a fake. */
  constructor(build: () => Promise<ServerSnapshot> = buildSnapshot) {
    this.build = build
  }

  /** Add a connection and send it the current snapshot, through the same
   *  serialized builds as every later one. */
  add(ws: WsLike): Promise<void> {
    this.conns.set(ws, null)
    return this.publishSnapshot()
  }

  remove(ws: WsLike): void {
    this.conns.delete(ws)
  }

  get size(): number {
    return this.conns.size
  }

  /**
   * Rebuild the snapshot and send it to each connection it is news to.
   * No-op when nothing is connected.
   *
   * Builds never run concurrently: two in flight could resolve out of order
   * and leave clients on stale state until the next notify. A publish that
   * arrives mid-build makes the running build loop once more, so a burst of
   * notifies coalesces instead of costing one rebuild each.
   */
  async publishSnapshot(): Promise<void> {
    if (this.publishing) {
      this.publishAgain = true
      return
    }
    this.publishing = true
    try {
      do {
        this.publishAgain = false
        await this.buildAndBroadcast()
      } while (this.publishAgain)
    } finally {
      this.publishing = false
    }
  }

  private async buildAndBroadcast(): Promise<void> {
    if (this.conns.size === 0) return
    let snapshot: ServerSnapshot
    const started = performance.now()
    try {
      snapshot = await this.build()
    } catch (err) {
      serverLog(`[server] events: snapshot build failed: ${errorText(err)}`)
      // One still waiting for its first frame would wait until something
      // changes; closed, its client retries.
      for (const [ws, last] of [...this.conns]) {
        if (last !== null) continue
        this.conns.delete(ws)
        ws.close()
      }
      return
    }
    const tookMs = performance.now() - started
    if (tookMs > SLOW_BUILD_MS) serverLog(`[server] events: snapshot build took ${tookMs.toFixed(0)}ms`)
    const serialized = JSON.stringify({ type: 'snapshot', data: snapshot } satisfies ServerEvent)
    for (const [ws, last] of [...this.conns]) {
      if (last === serialized) continue
      try {
        ws.send(serialized)
        this.conns.set(ws, serialized)
      } catch (err) {
        serverLog(`[server] events: send failed, dropping conn: ${errorText(err)}`)
        this.conns.delete(ws)
      }
    }
  }
}
