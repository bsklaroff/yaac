import { workspaceDriver } from '#drivers/driver'
import {
  getConversationsFor,
  listClosedSessionTitlesFor,
  listOpenSessionsFor,
  listProjectRows,
  listStoppedWorkspaceRows,
  listWorkspaceReposFor,
  conversationTitle,
  openingPrompt,
  queuedLaunchesOf,
  siteNames,
  type ConversationLinkRow,
  type StoppedRowCursor,
  type WorkspaceRow,
} from '#db'
import { toConversationEntry, toSessionEntry } from './conversation-entry'
import { ensureProjectExists } from './list'
import { resolveGroup } from './groups'
import { inFlightWorkspaceIds } from './provisioning'
import { ServerError } from '@yaac/shared/errors'
import { formatUtcTimestamp } from '@yaac/shared/time'
import type { StoppedWorkspaceEntry, StoppedWorkspacePage } from '@yaac/shared/types'

/** What `GET /workspace/list-stopped` narrows the listing to. */
export interface StoppedListQuery {
  project?: string
  /** Only the projects this user owns, when no `project` is named. */
  owner?: string
  /** Searched in the user, agent and generated titles, first prompts and
   *  tools. */
  q?: string
  /** Only this group's members. */
  group?: string
  /** Leave out these groups' members: the webapp lists them in their
   *  group instead. */
  excludeGroups?: string[]
  /** Leave out these workspaces: the webapp draws them elsewhere. */
  exclude?: string[]
  /** Only this workspace, for a deep link. */
  workspace?: string
  /** Page size; undefined lists everything after `cursor`. */
  limit?: number
  /** `nextCursor` of the previous page. */
  cursor?: string
}

/**
 * Recorded workspaces with a recorded stop and nothing running or being
 * restarted (a restart keeps its stop until its next life starts), one page
 * at a time, newest stop first. `group` is a group's id, or with a project
 * its name (`resolveGroup`).
 * Built from rows alone: the sidebar asks for this on every search and every
 * stop, so it never touches a transcript. The prompt and last activity are
 * what the conversation registry captured while the workspace ran.
 */
export async function listStoppedWorkspaces(query: StoppedListQuery = {}): Promise<StoppedWorkspacePage> {
  if (query.project) await ensureProjectExists(query.project)
  const projectIds = query.project !== undefined
    ? [query.project]
    : query.owner !== undefined
      ? (await listProjectRows()).filter((p) => p.owner === query.owner).map((p) => p.id)
      : undefined
  const { rows, total } = await listStoppedWorkspaceRows({
    projectIds,
    q: query.q,
    groupId: query.group !== undefined && query.project !== undefined ? (await resolveGroup(query.project, query.group)).groupId : query.group,
    excludeGroupIds: query.excludeGroups,
    workspaceId: query.workspace,
    excludeIds: [...await runningIds(), ...inFlightWorkspaceIds(Date.now()), ...query.exclude ?? []],
  }, {
    // One past the page, so a page that ends with the last row offers no
    // next one.
    limit: query.limit !== undefined ? query.limit + 1 : undefined,
    after: query.cursor ? parseCursor(query.cursor) : undefined,
  })

  const more = query.limit !== undefined && rows.length > query.limit
  const page = more ? rows.slice(0, query.limit) : rows
  const entries = await toStoppedEntries(page)
  const last = page.at(-1)
  return {
    entries,
    total,
    ...(more && last !== undefined ? { nextCursor: `${stoppedAtOf(last).getTime()}:${last.workspaceId}` } : {}),
  }
}

/** Stopped rows in wire form, with their conversations. */
export async function toStoppedEntries(rows: WorkspaceRow[]): Promise<StoppedWorkspaceEntry[]> {
  const ids = rows.map((r) => r.workspaceId)
  const [linksByWorkspace, sessionsByWorkspace, closedByWorkspace, sitesById, reposByWorkspace, launches] = await Promise.all([
    getConversationsFor(rows),
    listOpenSessionsFor(ids),
    listClosedSessionTitlesFor(ids),
    siteNames([...new Set(rows.flatMap((r) => r.siteId ?? []))]),
    listWorkspaceReposFor(ids),
    queuedLaunchesOf(ids),
  ])
  return rows.map((r) => {
    const links = linksByWorkspace.get(`${r.projectId}/${r.workspaceId}`) ?? []
    const sessions = sessionsByWorkspace.get(r.workspaceId) ?? []
    const named = [...sessions, ...closedByWorkspace.get(r.workspaceId) ?? []]
    const prompt = openingPrompt(links) ?? sessions[0]?.firstPrompt
    const title = r.title ?? conversationTitle(links) ?? r.generatedTitle
    return {
      workspaceId: r.workspaceId,
      projectId: r.projectId,
      createdAt: formatUtcTimestamp(r.createdAt.getTime()),
      lastActiveAt: formatUtcTimestamp(lastActiveMs(links) ?? r.createdAt.getTime()),
      stoppedAt: formatUtcTimestamp(stoppedAtOf(r).getTime()),
      sessions: sessions.map((s) => toSessionEntry(s, links)),
      conversations: links.map((l) => toConversationEntry(l, named)),
      repos: (reposByWorkspace.get(r.workspaceId) ?? []).map(({ workspaceId: _, ...repo }) => repo),
      deathSeenBy: r.deathSeenBy,
      ...(prompt !== undefined ? { prompt } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(r.deathReason !== undefined ? { deathReason: r.deathReason } : {}),
      ...(timedOut(r) ? { timedOut: true as const, ...(r.deadlineIsNextRun ? { endedAtNextRun: true as const } : {}) } : {}),
      ...(r.deathDetail !== undefined ? { deathDetail: r.deathDetail } : {}),
      ...(r.groupId !== undefined ? { groupId: r.groupId } : {}),
      ...(r.timeoutMinutes !== undefined ? { timeoutMinutes: r.timeoutMinutes } : {}),
      ...(r.nonInteractive ? { nonInteractive: true as const } : {}),
      ...(r.stepsOutcome !== undefined ? { stepsOutcome: r.stepsOutcome } : {}),
      ...(r.rerunOf !== undefined ? { rerunOf: r.rerunOf } : {}),
      ...(r.createdVia !== undefined ? { createdVia: r.createdVia } : {}),
      ...launches.get(r.workspaceId),
      ...(r.siteId !== undefined && sitesById.has(r.siteId) ? { site: sitesById.get(r.siteId) } : {}),
    }
  })
}

/** Stopped by its timeout: a natural stop (no death reason) recorded at or
 *  after its life's deadline. */
function timedOut(r: WorkspaceRow): boolean {
  return r.deathReason === undefined && r.deadline !== undefined && r.stoppedAt !== undefined && r.stoppedAt >= r.deadline
}

/** Ids the runtime reports running; none when it is unreachable, since the
 *  recorded stops are still worth listing. */
async function runningIds(): Promise<string[]> {
  try {
    return (await workspaceDriver().list(undefined, { preferCache: true })).map((w) => w.workspaceId).filter(Boolean)
  } catch {
    return []
  }
}

/** Narrows the type: the listing selects only rows with a stop. */
function stoppedAtOf(r: WorkspaceRow): Date {
  if (r.stoppedAt === undefined) throw new Error(`workspace ${r.workspaceId} has no recorded stop`)
  return r.stoppedAt
}

/** `<stop ms>:<workspace id>`, as `listStoppedWorkspaces` writes it. */
function parseCursor(cursor: string): StoppedRowCursor {
  const sep = cursor.indexOf(':')
  const ms = Number(cursor.slice(0, sep))
  if (sep < 0 || !Number.isFinite(ms)) throw new ServerError('VALIDATION', `invalid cursor: ${cursor}`)
  return { stoppedAt: new Date(ms), workspaceId: cursor.slice(sep + 1) }
}

/** The newest recorded activity across the workspace's conversations, so a
 *  `/clear` counts. Undefined when none was recorded. */
function lastActiveMs(links: ConversationLinkRow[]): number | undefined {
  const known = links.flatMap((l) => l.lastActiveAt === undefined ? [] : [l.lastActiveAt.getTime()])
  return known.length > 0 ? Math.max(...known) : undefined
}
