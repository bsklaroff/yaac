/**
 * Record that `workspaceId` launched from a queue entry, through the queue
 * store's own claim and finish, optionally as a run of a fresh routine.
 * Answers the entry's id and the routine's, which a workspace listing
 * should carry as `queuedId` and `routineId`. The workspace's row must
 * already exist (the launched entry's foreign key).
 */
import { claimQueuedLaunch, finishQueuedLaunch, insertQueuedWorkspace, insertRoutine, type QueuedWorkspaceSettings } from '#db'

const SETTINGS: QueuedWorkspaceSettings = {
  prompt: 'p', tool: 'claude', model: 'claude-sonnet-5', mode: 'acp', permissionMode: 'auto',
  repos: [], nested: false, cwd: '',
}

export async function recordQueuedLaunch(
  projectId: string,
  workspaceId: string,
  opts: { routine?: boolean } = {},
): Promise<{ queuedId: string; routineId?: string }> {
  const routineId = opts.routine
    ? (await insertRoutine(projectId, { name: `r-${workspaceId}`, cron: '@daily', timeZone: 'UTC', ...SETTINGS }, null)).id
    : undefined
  const entry = await insertQueuedWorkspace(projectId, null, SETTINGS, routineId !== undefined ? { routineId } : {})
  if (!await claimQueuedLaunch(entry.id, workspaceId)) throw new Error(`could not claim ${entry.id}`)
  await finishQueuedLaunch(entry.id, workspaceId)
  return { queuedId: entry.id, ...(routineId !== undefined ? { routineId } : {}) }
}
