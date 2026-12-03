import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm'
import { getDb } from './client'
import { queuedWorkspaces, routines } from './schema'
import { notifyWorkspaceListChanged } from '#lib/notify'
import { isUuid } from '#lib/uuid'
import { nullsToUndefined, type NullsToUndefined } from '#lib/nulls'
import { ServerError } from '@yaac/shared/errors'
import type { AgentMode, AgentOptions, AgentTool, PermissionMode, RepoStart } from '@yaac/shared/types'

/**
 * Queued workspaces: create requests saved to run when their parent stops
 * naturally (docs/queued-workspaces.md).
 *
 * Nothing observes an entry, so every write here notifies the snapshot hub
 * itself. Every write keeps at most one parent column set: an entry waits on
 * a workspace, on another entry, for a time (docs/routines.md), or with
 * none for room in its group (docs/workspace-groups.md).
 *
 * A set `launchWorkspaceId` means the entry is mid-launch. Every edit
 * requires it to be null, so nothing changes an entry under a running create.
 *
 * A successful launch leaves the entry as a record, with
 * `launchedWorkspaceId` naming the workspace. It keeps its claim, so edits
 * skip it, and every read here but `queuedLaunchesOf` filters it out.
 */

/** What an entry waits on: a workspace, another entry, a time, or (`null`)
 *  room in its group. */
export type QueuedParent = { parentWorkspaceId: string } | { parentQueuedId: string } | { startAt: Date } | null

/** An entry's settings: what an insert takes and an update replaces. An
 *  absent title, group, effort or image is stored as null, absent agent
 *  options as none. */
export interface QueuedWorkspaceSettings {
  /** Absent for a non-interactive entry, which opens no session. */
  prompt?: string
  tool: AgentTool
  model: string
  mode: AgentMode
  permissionMode: PermissionMode
  effort?: string
  agentOptions?: AgentOptions
  /** An image id or `STOCK_IMAGE_ID`; absent is the project's default. */
  imageId?: string
  /** What it starts with (`queued_workspaces.repos`). */
  repos: RepoStart[]
  nested: boolean
  cwd: string
  /** A workflow its steps gave, or a named workflow followed until launch;
   *  neither runs the project's init steps. */
  workflowId?: string
  namedWorkflowId?: string
  nonInteractive?: boolean
  /** `queued_workspaces.personSaved`. */
  personSaved?: boolean
  title?: string
  groupId?: string
  /** The launched workspace's timeout (`queued_workspaces.timeoutMinutes`). */
  timeoutMinutes?: number
}

type Row = typeof queuedWorkspaces.$inferSelect

/** A pending entry (columns documented in schema.ts). */
export type QueuedWorkspaceRow = NullsToUndefined<Omit<Row, 'launchedWorkspaceId'>>

function toRow({ launchedWorkspaceId: _, ...r }: Row): QueuedWorkspaceRow {
  return nullsToUndefined(r)
}

/** The three parent columns: at most one set. */
function parentColumns(parent: QueuedParent): {
  parentWorkspaceId: string | null
  parentQueuedId: string | null
  startAt: Date | null
} {
  return {
    parentWorkspaceId: parent !== null && 'parentWorkspaceId' in parent ? parent.parentWorkspaceId : null,
    parentQueuedId: parent !== null && 'parentQueuedId' in parent ? parent.parentQueuedId : null,
    startAt: parent !== null && 'startAt' in parent ? parent.startAt : null,
  }
}

function settingsColumns(s: QueuedWorkspaceSettings): Omit<typeof queuedWorkspaces.$inferInsert, 'projectId'> {
  return {
    ...s,
    prompt: s.prompt ?? null,
    workflowId: s.workflowId ?? null,
    namedWorkflowId: s.namedWorkflowId ?? null,
    nonInteractive: s.nonInteractive === true,
    personSaved: s.personSaved === true,
    title: s.title ?? null,
    groupId: s.groupId ?? null,
    effort: s.effort ?? null,
    agentOptions: s.agentOptions ?? {},
    imageId: s.imageId ?? null,
    timeoutMinutes: s.timeoutMinutes ?? null,
  }
}

/** Not mid-launch: the guard on every edit. */
const notLaunching = isNull(queuedWorkspaces.launchWorkspaceId)

/** Not launched yet: the filter on every read. */
const pending = isNull(queuedWorkspaces.launchedWorkspaceId)

/** `generatedTitle` is the one generated for the draft the entry came from;
 *  `routineId` names the routine the entry is a run of. */
export async function insertQueuedWorkspace(
  projectId: string,
  parent: QueuedParent,
  settings: QueuedWorkspaceSettings,
  extra: { generatedTitle?: string; routineId?: string } = {},
): Promise<QueuedWorkspaceRow> {
  const db = await getDb()
  const [row] = await db.insert(queuedWorkspaces)
    .values({
      projectId,
      ...parentColumns(parent),
      ...settingsColumns(settings),
      generatedTitle: extra.generatedTitle ?? null,
      routineId: extra.routineId ?? null,
    })
    .returning()
  notifyWorkspaceListChanged()
  return toRow(row)
}

/**
 * Replace all of an entry's settings and, if given, its parent. A changed
 * prompt clears the generated title, and any edit the approval request of
 * its last launch, which is no longer what it would run. Returns undefined
 * if the entry is gone or mid-launch.
 *
 * A new parent that is the entry itself or one of its descendants would form
 * a cycle and is refused (VALIDATION). The check walks up from the new
 * parent, stepping from a workspace to the entry launching it (otherwise a
 * failed launch could close a cycle the walk missed). It runs in the same
 * transaction as the write, so two concurrent edits can't create a cycle.
 */
export async function updateQueuedWorkspace(
  id: string,
  patch: QueuedWorkspaceSettings & { parent?: QueuedParent },
): Promise<QueuedWorkspaceRow | undefined> {
  const { parent, ...settings } = patch
  const db = await getDb()
  const rows = await db.transaction(async (tx) => {
    const [self] = await tx.select().from(queuedWorkspaces).where(eq(queuedWorkspaces.id, id))
    if (!self) return []
    if (parent !== undefined) {
      const entries = (await tx.select().from(queuedWorkspaces)
        .where(and(eq(queuedWorkspaces.projectId, self.projectId), pending))).map(toRow)
      if (closesCycle(id, parent, entries)) {
        throw new ServerError('VALIDATION', 'a queued workspace cannot wait on itself or on one queued after it')
      }
    }
    return await tx.update(queuedWorkspaces)
      .set({
        ...settingsColumns(settings),
        ...(parent !== undefined ? parentColumns(parent) : {}),
        ...(self.prompt !== (settings.prompt ?? null) ? { generatedTitle: null } : {}),
        // A new start time is a new attempt, so its old failure goes; any
        // edit makes what awaited approval no longer what it runs.
        ...(parent != null && 'startAt' in parent ? { launchError: null } : {}),
        approvalRequest: null,
      })
      .where(and(eq(queuedWorkspaces.id, id), notLaunching))
      .returning()
  })
  notifyWorkspaceListChanged()
  return rows[0] ? toRow(rows[0]) : undefined
}

/** Whether pointing entry `id` at `parent` puts `id` above itself. */
function closesCycle(id: string, parent: QueuedParent, entries: QueuedWorkspaceRow[]): boolean {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const byLaunch = new Map(entries.flatMap((e) =>
    e.launchWorkspaceId !== undefined ? [[e.launchWorkspaceId, e] as const] : []))
  const seen = new Set<string>()
  let cur: QueuedParent = parent
  for (;;) {
    if (cur === null || 'startAt' in cur) return false
    const next: QueuedWorkspaceRow | undefined = 'parentQueuedId' in cur
      ? byId.get(cur.parentQueuedId)
      : byLaunch.get(cur.parentWorkspaceId)
    if (next === undefined || seen.has(next.id)) return false
    if (next.id === id) return true
    seen.add(next.id)
    cur = next.parentQueuedId !== undefined ? { parentQueuedId: next.parentQueuedId }
      : next.parentWorkspaceId !== undefined ? { parentWorkspaceId: next.parentWorkspaceId }
      : null
  }
}

/** Why an entry waits: what it was queued after was discarded once its
 *  start time had passed, so taking that time over would launch it at once. */
const ORPHANED_PAST_START = 'what it was queued after was discarded after its start time; run it when you are ready'

/** The error a failed entry's children take when it is discarded. */
const DISCARDED_FAILED_PARENT = 'the queued workspace it waited on failed to start and was discarded'

/**
 * Delete an entry, moving its children up to its own parent (or start time)
 * in the same transaction. Returns false if the entry is absent or
 * mid-launch.
 *
 * The children also take over what the entry was waiting in, so a discard
 * never changes whether they may start. Those of a failed entry get an
 * error, so they wait for the user as it did instead of launching as soon
 * as their group has room. So do those taking over a start time already
 * past, which would launch them on the next pass although their parent
 * never ran. Those of a released entry are released, since the parent they
 * move to has already stopped and will not release them.
 */
export async function deleteQueuedWorkspace(id: string): Promise<boolean> {
  const db = await getDb()
  const deleted = await db.transaction(async (tx) => {
    const [row] = await tx.delete(queuedWorkspaces)
      .where(and(eq(queuedWorkspaces.id, id), notLaunching))
      .returning()
    if (!row) return false
    const pastStart = row.startAt !== null && row.startAt.getTime() <= Date.now()
    await tx.update(queuedWorkspaces)
      .set({
        parentWorkspaceId: row.parentWorkspaceId,
        parentQueuedId: row.parentQueuedId,
        startAt: row.startAt,
        ...(row.launchError !== null
          ? { launchError: sql`coalesce(${queuedWorkspaces.launchError}, ${DISCARDED_FAILED_PARENT})` }
          : pastStart
            ? { launchError: ORPHANED_PAST_START }
            : row.releasedAt !== null
              ? { releasedAt: sql`coalesce(${queuedWorkspaces.releasedAt}, ${row.releasedAt})` }
              : {}),
      })
      .where(and(eq(queuedWorkspaces.parentQueuedId, id), pending))
    return true
  })
  if (deleted) notifyWorkspaceListChanged()
  return deleted
}

/**
 * Queue a routine's run at `startAt`, in one transaction, so a tick is fired
 * exactly once: a rollback leaves it due for the next pass.
 * - With `advance`, first move the routine's next tick from `from` to `to`
 *   by compare-and-set; if another pass (or a pause) got there first,
 *   nothing is written and this returns undefined.
 * - The routine's earlier runs that never launched are replaced, so a broken
 *   routine shows one failed run, and anything queued after them moves onto
 *   the new run rather than being promoted onto their past start times. The
 *   new run takes the oldest one's place in line (`createdAt`), so a run
 *   waiting for room in a busy group is not sent to the back each tick.
 */
export async function insertRoutineRun(
  routineId: string,
  projectId: string,
  startAt: Date,
  settings: QueuedWorkspaceSettings,
  advance?: { from: Date; to: Date | null },
): Promise<QueuedWorkspaceRow | undefined> {
  const db = await getDb()
  const row = await db.transaction(async (tx) => {
    if (advance !== undefined) {
      const moved = await tx.update(routines)
        .set({ nextRunAt: advance.to, lastRunAt: startAt })
        .where(and(eq(routines.id, routineId), eq(routines.nextRunAt, advance.from), eq(routines.paused, false)))
        .returning({ id: routines.id })
      if (moved.length === 0) return undefined
    }
    const staleRows = await tx.select({ id: queuedWorkspaces.id, createdAt: queuedWorkspaces.createdAt })
      .from(queuedWorkspaces)
      .where(and(eq(queuedWorkspaces.routineId, routineId), notLaunching, pending))
      .orderBy(asc(queuedWorkspaces.createdAt))
    const stale = staleRows.map((r) => r.id)
    const [inserted] = await tx.insert(queuedWorkspaces)
      .values({
        projectId, ...parentColumns({ startAt }), ...settingsColumns(settings), routineId,
        ...(staleRows[0] !== undefined ? { createdAt: staleRows[0].createdAt } : {}),
      })
      .returning()
    if (stale.length > 0) {
      await tx.update(queuedWorkspaces)
        .set({ parentWorkspaceId: null, parentQueuedId: inserted.id, startAt: null })
        .where(and(inArray(queuedWorkspaces.parentQueuedId, stale), pending))
      await tx.delete(queuedWorkspaces).where(inArray(queuedWorkspaces.id, stale))
    }
    return inserted
  })
  notifyWorkspaceListChanged()
  return row ? toRow(row) : undefined
}

export async function getQueuedWorkspaceRow(id: string): Promise<QueuedWorkspaceRow | undefined> {
  if (!isUuid(id)) return undefined
  const db = await getDb()
  const rows = await db.select().from(queuedWorkspaces).where(and(eq(queuedWorkspaces.id, id), pending))
  return rows[0] ? toRow(rows[0]) : undefined
}

/** Every entry of a project (or of all), oldest first, including launching
 *  ones. */
export async function listQueuedWorkspaceRows(projectId?: string): Promise<QueuedWorkspaceRow[]> {
  const db = await getDb()
  const rows = await db.select().from(queuedWorkspaces)
    .where(projectId === undefined ? pending : and(eq(queuedWorkspaces.projectId, projectId), pending))
    .orderBy(asc(queuedWorkspaces.createdAt))
  return rows.map(toRow)
}

/** The queue entry a workspace launched from, and the routine that entry
 *  was a run of. */
interface QueuedLaunch {
  queuedId: string
  routineId?: string
}

/** The entry behind each of these workspaces that came from the queue, by
 *  workspace id: how a caller that queued work, or owns a routine,
 *  recognises the workspace it became. Keyed on the claim rather than
 *  `launchedWorkspaceId`, so the workspace is named from the moment its
 *  launch starts, while it is already listed and its agent at work; a
 *  failed launch drops its claim, and with it the name. */
export async function queuedLaunchesOf(workspaceIds: string[]): Promise<Map<string, QueuedLaunch>> {
  if (workspaceIds.length === 0) return new Map()
  const db = await getDb()
  const rows = await db.select({
    workspaceId: queuedWorkspaces.launchWorkspaceId,
    queuedId: queuedWorkspaces.id,
    routineId: queuedWorkspaces.routineId,
  })
    .from(queuedWorkspaces)
    .where(inArray(queuedWorkspaces.launchWorkspaceId, workspaceIds))
  return new Map(rows.flatMap((r) => r.workspaceId === null ? [] : [[r.workspaceId, {
    queuedId: r.queuedId,
    ...(r.routineId !== null ? { routineId: r.routineId } : {}),
  }]]))
}

/**
 * Record a generated title, only if the entry has no title yet, still holds
 * the prompt the title was generated from, and is not mid-launch.
 */
export async function setQueuedWorkspaceTitle(id: string, prompt: string, title: string): Promise<void> {
  const db = await getDb()
  const rows = await db.update(queuedWorkspaces)
    .set({ generatedTitle: title })
    .where(and(
      eq(queuedWorkspaces.id, id),
      eq(queuedWorkspaces.prompt, prompt),
      isNull(queuedWorkspaces.title),
      isNull(queuedWorkspaces.generatedTitle),
      notLaunching,
    ))
    .returning({ id: queuedWorkspaces.id })
  if (rows.length > 0) notifyWorkspaceListChanged()
}

/**
 * Release every entry waiting directly on a workspace, on its natural stop.
 * Clears any previous launch error; skips entries mid-launch. Returns the
 * released entries.
 */
export async function releaseQueuedChildren(
  projectId: string,
  workspaceId: string,
): Promise<QueuedWorkspaceRow[]> {
  const db = await getDb()
  const rows = await db.update(queuedWorkspaces)
    .set({ releasedAt: new Date(), launchError: null, approvalRequest: null })
    .where(and(
      eq(queuedWorkspaces.projectId, projectId),
      eq(queuedWorkspaces.parentWorkspaceId, workspaceId),
      notLaunching,
    ))
    .returning()
  if (rows.length > 0) notifyWorkspaceListChanged()
  return rows.map(toRow)
}

/**
 * Release every scheduled entry whose start time has come. Skips one that
 * failed, which waits for the user rather than retrying every pass.
 * Returns the released entries.
 */
export async function releaseDueQueuedWorkspaces(now: Date): Promise<QueuedWorkspaceRow[]> {
  const db = await getDb()
  const rows = await db.update(queuedWorkspaces)
    .set({ releasedAt: now })
    .where(and(
      lte(queuedWorkspaces.startAt, now),
      isNull(queuedWorkspaces.releasedAt),
      isNull(queuedWorkspaces.launchError),
      notLaunching,
      pending,
    ))
    .returning()
  if (rows.length > 0) notifyWorkspaceListChanged()
  return rows.map(toRow)
}

/** Release one entry regardless of its parent ("Run now"). */
export async function releaseQueuedWorkspace(id: string): Promise<QueuedWorkspaceRow | undefined> {
  const db = await getDb()
  const rows = await db.update(queuedWorkspaces)
    .set({ releasedAt: new Date(), launchError: null, approvalRequest: null })
    .where(and(eq(queuedWorkspaces.id, id), notLaunching))
    .returning()
  notifyWorkspaceListChanged()
  return rows[0] ? toRow(rows[0]) : undefined
}

/**
 * Claim an entry's launch under the workspace id it will create. A
 * compare-and-set, so only one of two racing launchers wins. The entry's
 * children are re-pointed at that workspace in the same transaction, so its
 * natural stop releases them.
 */
export async function claimQueuedLaunch(id: string, workspaceId: string): Promise<boolean> {
  const db = await getDb()
  const claimed = await db.transaction(async (tx) => {
    const rows = await tx.update(queuedWorkspaces)
      .set({ launchWorkspaceId: workspaceId })
      .where(and(eq(queuedWorkspaces.id, id), notLaunching))
      .returning({ id: queuedWorkspaces.id })
    if (rows.length === 0) return false
    await tx.update(queuedWorkspaces)
      .set({ parentWorkspaceId: workspaceId, parentQueuedId: null })
      .where(and(eq(queuedWorkspaces.parentQueuedId, id), pending))
    return true
  })
  if (claimed) notifyWorkspaceListChanged()
  return claimed
}

/** Claimed by exactly this launch and not yet resolved. Guards resolution,
 *  so a caller with a stale view (a reconcile pass racing a "Run now")
 *  changes nothing. */
const claimedBy = (id: string, workspaceId: string) =>
  and(eq(queuedWorkspaces.id, id), eq(queuedWorkspaces.launchWorkspaceId, workspaceId), pending)

/**
 * The launch under `workspaceId` succeeded. The entry stays only as a record.
 * Any child still pointing at it (none should, since the claim re-pointed
 * them) is moved to the workspace.
 */
export async function finishQueuedLaunch(id: string, workspaceId: string): Promise<void> {
  const db = await getDb()
  await db.transaction(async (tx) => {
    const launched = await tx.update(queuedWorkspaces)
      .set({ launchedWorkspaceId: workspaceId })
      .where(claimedBy(id, workspaceId))
      .returning({ id: queuedWorkspaces.id })
    if (launched.length === 0) return
    await tx.update(queuedWorkspaces)
      .set({ parentWorkspaceId: workspaceId, parentQueuedId: null })
      .where(and(eq(queuedWorkspaces.parentQueuedId, id), pending))
  })
  notifyWorkspaceListChanged()
}

/**
 * The launch under `workspaceId` failed, or was stopped (no error). The
 * entry returns to the queue, unreleased and with the error, and with what
 * it would have run when it waits for a person's approval, and the workspace's unreleased children
 * (including any queued during the launch) move back under it. Already
 * released children stay put. A no-op unless the entry is still claimed by
 * this launch.
 */
export async function failQueuedLaunch(
  id: string,
  workspaceId: string,
  error: string | null,
  approvalRequest: { workflowId: string; commits: Record<string, string> } | null = null,
): Promise<void> {
  const db = await getDb()
  await db.transaction(async (tx) => {
    const [row] = await tx.update(queuedWorkspaces)
      .set({ launchWorkspaceId: null, releasedAt: null, launchError: error, approvalRequest })
      .where(claimedBy(id, workspaceId))
      .returning()
    if (!row) return
    await tx.update(queuedWorkspaces)
      .set({ parentWorkspaceId: null, parentQueuedId: id })
      .where(and(
        eq(queuedWorkspaces.projectId, row.projectId),
        eq(queuedWorkspaces.parentWorkspaceId, workspaceId),
        isNull(queuedWorkspaces.releasedAt),
        notLaunching,
      ))
  })
  notifyWorkspaceListChanged()
}

/** Delete all of a project's entries, launched ones too, on project removal. */
export async function deleteProjectQueuedWorkspaces(projectId: string): Promise<void> {
  const db = await getDb()
  await db.delete(queuedWorkspaces).where(eq(queuedWorkspaces.projectId, projectId))
}
