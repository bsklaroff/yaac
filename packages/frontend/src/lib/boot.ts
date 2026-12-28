import { useEffect, useLayoutEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { markBoot } from '#lib/bootMarks'
import { windowApi } from '#lib/platform'
import { mergeProjectOps } from '#lib/projectOps'
import { mergeBindings } from '#lib/shortcuts'
import { resolveActiveProject, useUiStore } from '#lib/store'
import { useEvents } from '#lib/useEvents'
import { stoppedEntryQuery } from '#lib/useStoppedWorkspaces'
import { projectsOf, whoamiQuery } from '#lib/viewer'
import { ServerError } from '@yaac/shared/errors'

/**
 * The page's start (docs/first-load.md). Until the server has said who the
 * caller is and what it holds, index.html's frame covers the page; App
 * mounts the workspace UI only once everything it will say is true.
 */

export type BootPhase =
  /** No answer yet. */
  | 'connecting'
  /** The server says it is starting. */
  | 'starting'
  /** Still no answer after UNREACHABLE_MS. Asking goes on. */
  | 'unreachable'
  /** The server will not serve this device; `error` is its reason. */
  | 'refused'
  | 'ready'

export interface Boot {
  phase: BootPhase
  error?: Error
  /** Whether the events stream is up; false once it drops. */
  connected: boolean
  /** Ask again now rather than at the next retry. */
  retry: () => void
}

export const UNREACHABLE_MS = 8_000
/** How long the first view waits to learn whether its selected workspace is
 *  a stopped one. */
export const STOPPED_LOOKUP_MS = 500

/** The first view's stopped workspace, when the snapshot shows its selection
 *  is not running. */
function stoppedSelection(me: string): { projectId: string; workspaceId: string; version: string } | null {
  const s = useUiStore.getState()
  const { snapshot, viewedUserId, projectOps } = s
  if (snapshot === undefined) return null
  const viewer = viewedUserId ?? me
  const ops = mergeProjectOps(snapshot.projectAdds.filter((a) => a.owner === viewer), projectOps)
  const { activeProjectId, selectedWorkspaceId } = { ...s, ...resolveActiveProject(s, snapshot, viewer, ops.map((o) => o.id)) }
  const project = projectsOf(snapshot.projects, viewer).find((p) => p.id === activeProjectId)
  if (project === undefined || selectedWorkspaceId === null) return null
  if ([...snapshot.workspaces, ...snapshot.provisioning].some((w) => w.workspaceId === selectedWorkspaceId)) return null
  return { projectId: project.id, workspaceId: selectedWorkspaceId, version: String(project.stoppedCount) }
}

export function useBoot(): Boot {
  const queryClient = useQueryClient()
  const whoami = useQuery(whoamiQuery)
  const [attempt, setAttempt] = useState(0)
  const { connected, settling } = useEvents(whoami.isSuccess, attempt)
  const hasSnapshot = useUiStore((s) => s.snapshot !== undefined)
  const [ready, setReady] = useState(false)
  const [late, setLate] = useState(false)

  const me = whoami.data
  useLayoutEffect(() => { if (me !== undefined) markBoot('whoami') }, [me])
  // A layout effect, so a view with nothing to wait for is up in the frame
  // its data arrived in.
  useLayoutEffect(() => {
    if (ready || me === undefined || !hasSnapshot) return
    useUiStore.getState().setBindings(mergeBindings(me.shortcuts))
    const stopped = stoppedSelection(me.userId)
    if (stopped === null) {
      setReady(true)
      return
    }
    const timer = setTimeout(() => setReady(true), STOPPED_LOOKUP_MS)
    void queryClient.prefetchQuery(stoppedEntryQuery(stopped.projectId, stopped.workspaceId, stopped.version))
      .then(() => setReady(true))
    return () => clearTimeout(timer)
  }, [ready, me, hasSnapshot, queryClient])

  const starting = settling
    || (whoami.isPending && whoami.failureReason instanceof ServerError && whoami.failureReason.code === 'RUNTIME_UNAVAILABLE')
  const silent = !ready && !whoami.isError && !starting
  useEffect(() => {
    setLate(false)
    if (!silent) return
    const timer = setTimeout(() => setLate(true), UNREACHABLE_MS)
    return () => clearTimeout(timer)
  }, [silent, attempt])

  const phase: BootPhase = ready ? 'ready'
    : whoami.isError ? 'refused'
      : starting ? 'starting'
        : late ? 'unreachable' : 'connecting'
  useLayoutEffect(() => drawCover(phase), [phase])

  return {
    phase,
    connected,
    ...(whoami.error ? { error: whoami.error } : {}),
    retry: () => {
      setAttempt((n) => n + 1)
      // Cancelled first, since a refetch would join a request in flight.
      void queryClient.cancelQueries({ queryKey: whoamiQuery.queryKey }).then(() => whoami.refetch())
    },
  }
}

/**
 * Show index.html's frame over the page while the phase is one it speaks
 * for, and lift it off the rest. Those are what a native shell waits for
 * before it shows the page (docs/first-load.md "In a native shell").
 */
function drawCover(phase: BootPhase): void {
  const cover = document.getElementById('boot')
  const covered = phase === 'connecting' || phase === 'starting'
  if (cover) cover.hidden = !covered
  const caption = document.getElementById('boot-caption')
  if (caption && covered) caption.textContent = phase === 'starting' ? 'The server is starting…' : `Connecting to ${window.location.host}…`
  if (covered) return
  if (phase === 'ready') {
    markBoot('reveal')
    cover?.remove()
  }
  windowApi()?.ready?.()
}
