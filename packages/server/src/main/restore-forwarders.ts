import { workspaceDriver } from '#drivers/driver'
import { isTmuxSessionAlive } from '#runtime/status'
import { buildStatusRight, setStatusRightCmd } from '#lib/status-right'
import { serverLog } from '#lib/log'
import type { RuntimeHandle } from '#drivers/contract'
import type { PortForwardConfig, PortMapping } from '@yaac/shared/types'

/**
 * Overwrite a running workspace's tmux `status-right`, so the displayed port
 * mapping matches the live forwarders.
 */
async function setWorkspaceStatusRight(
  jobName: string,
  workspaceId: string,
  ports: ReadonlyArray<PortMapping>,
): Promise<void> {
  const driver = workspaceDriver()
  await driver.exec(
    jobName,
    setStatusRightCmd(
      buildStatusRight(workspaceId, ports),
      driver.workspacePaths(jobName).tmuxSock,
    ),
  )
}

/**
 * Rebuild port forwarders for every live workspace. The forwarder registry
 * is in-memory, so after a server restart running workspaces would still
 * advertise ports in their tmux `status-right`. Run once at attach.
 *
 * Skips (never retries) workspaces that are not running, already have
 * forwarders, or whose tmux is gone (the reaper's job).
 *
 * The caller supplies what each workspace offers, since this runs once at
 * attach with no `PassContext` to use.
 */
export async function restoreAllWorkspaceForwarders(
  offered: (workspace: RuntimeHandle) => Promise<PortForwardConfig[]>,
): Promise<void> {
  const runtime = workspaceDriver()
  let workspaces
  try {
    workspaces = await runtime.list()
  } catch (err) {
    serverLog(`[server] restore forwarders: list workspaces failed: ${String(err)}`)
    return
  }

  // At once, since clients wait for this and a workspace that does not
  // answer takes a probe's whole timeout.
  await Promise.all(workspaces.map(async (w) => {
    if (!w.running || !w.workspaceId || !w.projectId || !w.jobName) return
    try {
      if ((await runtime.forwardedPorts(w.workspaceId)).length > 0) return
      if (!(await isTmuxSessionAlive(w))) return
      await provisionForwarders(w.workspaceId, w.jobName, await offered(w))
    } catch (err) {
      serverLog(
        `[server] restore forwarders for ${w.workspaceId.slice(0, 8)}: `
        + (err instanceof Error ? err.message : String(err)),
      )
    }
  }))
}

/**
 * Re-declare the workspace's forwards with the driver and refresh its
 * status bar. No host port is bound here: the listener is a client's under
 * k8s and the workspace's own under containerless.
 */
async function provisionForwarders(
  workspaceId: string,
  jobName: string,
  portForward: PortForwardConfig[],
): Promise<void> {
  const declared = await workspaceDriver().declareForwards(workspaceId, portForward)

  // Always refresh, to clear stale port info even when there are no
  // forwards.
  await setWorkspaceStatusRight(jobName, workspaceId, declared)
}
