import { queryOptions, useQuery } from '@tanstack/react-query'
import { api } from '#lib/api'
import { takeEarly } from '#lib/early'
import { useUiStore } from '#lib/store'
import { createApiClient } from '@yaac/shared/api-core'
import { ServerError } from '@yaac/shared/errors'
import type { ProjectSummary, ServerSnapshot, Whoami } from '@yaac/shared/types'

/**
 * Who is looking, and at whose data. The snapshot carries every user's rows
 * (docs/multi-user.md "Snapshot and webapp"); the SPA shows
 * one user's at a time: the caller's own, or a teammate's picked in the
 * user switcher, read-only.
 */

/** Give up on a server that accepted the request and says nothing, so the
 *  next retry can ask again. */
const WHOAMI_TIMEOUT_MS = 10_000

/**
 * `GET /whoami`: the caller and the install's users. The page's first
 * request, which index.html has usually sent already. It is retried until
 * the server answers for itself: a network error, a proxy's failure and a
 * server still starting are not answers.
 */
export const whoamiQuery = queryOptions({
  queryKey: ['whoami'],
  queryFn: (): Promise<Whoami> => {
    const early = takeEarly('whoami')
    if (early !== undefined) return createApiClient('', () => early).whoami.$get()
    return api.whoami.$get(undefined, { init: { signal: AbortSignal.timeout(WHOAMI_TIMEOUT_MS) } })
  },
  retry: (_failures, error) =>
    !(error instanceof ServerError) || error.code === 'INTERNAL' || error.code === 'RUNTIME_UNAVAILABLE',
  retryDelay: (failures) => Math.min(500 * 2 ** failures, 4_000),
})

export function useWhoami(): Whoami | undefined {
  return useQuery(whoamiQuery).data
}

/** Whether the caller is an admin of the install (docs/multi-user.md "Roles"). */
export function useIsAdmin(): boolean {
  const whoami = useWhoami()
  return whoami?.users.find((u) => u.id === whoami.userId)?.role === 'admin'
}

/** The user whose projects are shown: the switcher's pick, else the caller. */
export function useViewedUserId(): string | undefined {
  const viewed = useUiStore((s) => s.viewedUserId)
  const me = useWhoami()?.userId
  return viewed ?? me
}

/** Whether another user's data is shown, rather than the caller's own. */
export function useTeammateView(): boolean {
  const viewed = useUiStore((s) => s.viewedUserId)
  const me = useWhoami()?.userId
  return viewed !== null && me !== undefined && viewed !== me
}

/** The viewed user's name while it is a teammate's data that is shown:
 *  whose answers and attention their workspaces wait on. */
export function useTeammateName(): string | undefined {
  const teammate = useTeammateView()
  const viewed = useViewedUserId()
  const name = useWhoami()?.users.find((u) => u.id === viewed)?.name
  return teammate ? name ?? 'its owner' : undefined
}

/**
 * Whether the active project is shown read-only: it is another user's.
 * Every control is then off, and views skip the writes they would make as
 * a side effect (remembering create choices), since the server refuses
 * them.
 */
export function useReadOnly(): boolean {
  return useTeammateView()
}

/** The projects `userId` owns, in snapshot order. */
export function projectsOf(projects: ProjectSummary[], userId: string | undefined): ProjectSummary[] {
  return projects.filter((p) => p.owner === userId)
}

/**
 * The snapshot cut to one user's projects and the rows in them. Rows carry
 * no owner of their own: each belongs to its project's owner.
 */
export function ownedBy(snapshot: ServerSnapshot, userId: string): ServerSnapshot {
  const projects = projectsOf(snapshot.projects, userId)
  const ids = new Set(projects.map((p) => p.id))
  const theirs = <T extends { projectId: string }>(rows: T[]): T[] => rows.filter((r) => ids.has(r.projectId))
  return {
    ...snapshot,
    projects,
    workspaces: theirs(snapshot.workspaces),
    workspaceGroups: theirs(snapshot.workspaceGroups),
    stale: theirs(snapshot.stale),
    provisioning: theirs(snapshot.provisioning),
    queuedWorkspaces: theirs(snapshot.queuedWorkspaces),
    heldWorkspaces: theirs(snapshot.heldWorkspaces),
    draftWorkspaces: theirs(snapshot.draftWorkspaces),
    routines: theirs(snapshot.routines),
    projectAdds: snapshot.projectAdds.filter((a) => a.owner === userId),
  }
}
