import { useEffect, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react'
import clsx from 'clsx'
import { isSessionUnread, layoutOf, useUiStore } from '#lib/store'
import { WorkspaceTerminal } from '#components/WorkspaceTerminal'
import { ErrorBoundary } from '#components/ErrorBoundary'
import { LoadFailed } from '#components/LoadFailed'
import { WorkspacePreview } from '#components/WorkspacePreview'
import { useHostsPort } from '#lib/useHostsPort'
import { workspaceHostUrl } from '@yaac/shared/workspace-hosts'
import { WorkspaceCommits } from '#components/WorkspaceCommits'
import { isPreviewTarget, portLabel, previewLabel, previewTarget, previewTargetPort } from '#lib/preview'
import {
  discardFileSavers, fileKey, fileTabLabels, fileTargetPath, flushFileSavers, isChangesTarget, isFileTarget, changesRange,
  isFilesTarget, rangeLabel,
} from '#lib/files'
import { isCommitsTarget } from '#lib/commits'
import {
  defaultPaneTarget, isHistoryTarget, isSessionTarget, isSpecialPane, paneSession, pastConversations, sessionTarget,
  syncPaneLayout,
} from '#lib/panes'
import { agentLabel } from '#lib/agentLabel'
import { isElectron, windowApi } from '#lib/platform'
import { useIsMobile } from '#lib/viewport'
import { WorkspaceTitle } from '#components/WorkspaceTitle'
import { CreatingPane } from '#components/CreatingPane'
import { EmptyWorkspace } from '#components/EmptyWorkspace'
import { HistoryPane } from '#components/HistoryPane'
import { SessionPane, sessionPtyTarget } from '#components/SessionPane'
import { NewWorkspacePane } from '#components/NewWorkspacePane'
import { RoutinePane } from '#components/RoutinePane'
import { SitePane } from '#components/SitePane'
import { WorkflowPane } from '#components/WorkflowPane'
import { StepPane } from '#components/StepPane'
import { StepsBar } from '#components/StepsBar'
import { isLocked, isStepTarget, stepTargetName } from '#lib/steps'
import { TerminalKeyBar } from '#components/TerminalKeyBar'
import { ChevronIcon, CloseIcon, PreviewIcon, SiteIcon } from '#lib/icons'
import { PaneBarLeading, PaneMenu, paneBarClass } from '#components/PaneBar'
import { GitStatusBar } from '#components/GitStatus'
import { BlockedHostsBadge } from '#components/BlockedHostsBadge'
import { ContainerlessBadge } from '#components/ContainerlessBadge'
import { DeadlineChip, TimeoutSubmenu, useWorkspaceTimeout } from '#components/DeadlineChip'
import { GitAuthFailureBadge } from '#components/GitAuthFailureBadge'
import { TrackedScratchDirsBadge } from '#components/TrackedScratchDirsBadge'
import { UnforwardedPortsBadge } from '#components/UnforwardedPortsBadge'
import { VolumeBadge } from '#components/VolumeBadge'
import { statusKind } from '#components/StatusMark'
import { StopForwardButton } from '#components/StopForwardButton'
import { api } from '#lib/api'
import { closeSession } from '#lib/createWorkspace'
import { useWhoami } from '#lib/viewer'
import { usePressDrag } from '#lib/usePressDrag'
import { useEagerCount, useKeptPanes } from '#lib/useKeptPanes'
import { usePaneShortcuts } from '#lib/usePaneShortcuts'
import {
  computeColumns,
  dropTargetAt,
  focusPaneTarget,
  moveTargetToColumn,
  moveTargetToGroup,
  paneTargets,
  removeTarget,
  type ColumnRect,
  type DropTarget,
  type PaneLayout,
} from '#lib/layout'
import type {
  PortMapping,
  ProvisioningWorkspaceEntry,
  ServerSnapshot,
  WorkspaceTerminalEntry,
  WorkspaceListEntry,
} from '@yaac/shared/types'
import { cn, YButton, YConfirm, YMenu, YMenuItem, YMenuPopup, YStatus } from '#ui'
import { later } from '#lib/later'

const WorkspaceFile = later(() => import('#components/WorkspaceFile').then((m) => m.WorkspaceFile), LoadFailed)
const WorkspaceFiles = later(() => import('#components/WorkspaceFiles').then((m) => m.WorkspaceFiles), LoadFailed)

/* Panes sit flush: columns touch, cut apart by a 1px line on each
 * column's left edge, and a pane's body fills its frame. */
const GAP = 0
/** A pane's header (tab strip) height: the sidebar's status row's (`h-9`), so
 *  their bottom lines meet. */
const HEADER_H = 36
/** The same strip on mobile, tall enough for a finger. */
const MOBILE_HEADER_H = 40
/** A phone's second bar line, under the title: the git status and the
 *  chips. It tucks up into the bar's bottom padding, so it sits close under
 *  the title, and carries the bar's bottom line. Only its own controls take
 *  the pointer, so the overlap never covers the bar's buttons. */
const MOBILE_STRIP = 'pointer-events-none flex h-8 shrink-0 items-center gap-1 border-b border-line px-2 -mt-2.5 '
  + '[&>*]:pointer-events-auto'
/** Inner padding around a pane's body. */
const PAD = 0
/** Width of the `border-l` dividing a tiles-mode column from the one to its
 *  left. A column's pane body is inset by it, or the body would paint over
 *  the divider below the tab strip. */
const DIVIDER = 1
/** Most workspaces attached in the background after a page load. Each costs
 *  a server-side PTY, so a large install shouldn't open dozens at once;
 *  the rest attach when first viewed. */
const EAGER_ATTACH_MAX = 12
/** The same limit on a phone, where each live stream costs mobile data. */
const MOBILE_EAGER_ATTACH_MAX = 2
/** A tab's close button: over the tab's right end, shown while the tab is
 *  hovered, and always on a phone where it grows to finger size. */
const TAB_CLOSE = 'absolute right-0.5 opacity-0 group-hover/tab:opacity-100 max-md:h-6 max-md:w-6 max-md:opacity-100'

/**
 * A pane's tab label. An agent pane is named for its tool and model
 * ("Claude · Opus 5"): `agent` is the primary tui window (lowest ordinal),
 * and `acp:<id>` names its conversation. A file pane uses `fileLabels`
 * (see `fileTabLabels`), else its path. `workspace` is omitted only by
 * callers that name terminals.
 */
function paneName(
  target: string,
  terminals: WorkspaceTerminalEntry[] | undefined,
  previewPorts?: PortMapping[],
  workspace?: WorkspaceListEntry,
  fileLabels?: Record<string, string>,
): string {
  if (isPreviewTarget(target)) {
    const port = previewTargetPort(target)
    return previewLabel(previewPorts?.find((p) => p.containerPort === port) ?? port)
  }
  if (isFilesTarget(target)) return 'Files'
  if (isChangesTarget(target)) {
    const range = changesRange(target)
    return range ? rangeLabel(range) : 'Changes'
  }
  if (isHistoryTarget(target)) return 'History'
  if (isCommitsTarget(target)) return 'Commits'
  if (isFileTarget(target)) return fileLabels?.[fileTargetPath(target)] ?? fileTargetPath(target)
  if (isStepTarget(target)) return stepTargetName(target)
  if (isSessionTarget(target)) {
    const session = paneSession(workspace, target)
    return session === undefined ? 'Agent' : session.title ?? agentLabel(session.tool, session)
  }
  const entry = terminals?.find((t) => t.target === target)
  return entry?.name ?? 'window'
}

export function WorkspaceView({
  snapshot,
  provisioning,
}: {
  snapshot: ServerSnapshot | undefined
  provisioning: ProvisioningWorkspaceEntry[]
}): JSX.Element {
  const selectedWorkspaceId = useUiStore((s) => s.selectedWorkspaceId)
  const selectedObject = useUiStore((s) => s.selectedObject)
  const openObject = useUiStore((s) => s.openObject)
  const focusNonce = useUiStore((s) => s.focusNonce)
  const terminalNonces = useUiStore((s) => s.terminalNonces)
  const layouts = useUiStore((s) => s.layouts)
  const setWorkspaceLayout = useUiStore((s) => s.setWorkspaceLayout)
  const sidebarOpen = useUiStore((s) => s.sidebarOpen)
  const activeProjectId = useUiStore((s) => s.activeProjectId)
  const viewMode = useUiStore((s) => s.viewMode)
  const activeTabs = useUiStore((s) => s.activeTabs)
  const focusTerminal = useUiStore((s) => s.focusTerminal)
  const openNewWorkspace = useUiStore((s) => s.openNewWorkspace)
  const openPreview = useUiStore((s) => s.openPreview)
  const openChanges = useUiStore((s) => s.openChanges)
  const openCommits = useUiStore((s) => s.openCommits)
  const openFiles = useUiStore((s) => s.openFiles)
  const openHistory = useUiStore((s) => s.openHistory)
  const dirtyFiles = useUiStore((s) => s.dirtyFiles)
  // On a phone this pane is its own screen, with a back button, an overflow
  // menu and no tiles mode (docs/mobile-layout.md).
  const isMobile = useIsMobile()
  // A number, not a class: pane rects are computed below the tab strip.
  const headerH = isMobile ? MOBILE_HEADER_H : HEADER_H
  const workspaces = snapshot?.workspaces ?? []
  const workspace = workspaces.find((s) => s.workspaceId === selectedWorkspaceId)
  const sid = workspace?.workspaceId ?? null
  const routines = (snapshot?.routines ?? []).filter((r) => r.projectId === activeProjectId)
  // A deleted object's pane falls back to the new-workspace pane; a
  // workflow or site with id '' is the form for a new one.
  const routine = selectedObject?.kind === 'routine' ? routines.find((r) => r.id === selectedObject.id) : undefined
  const workflow = selectedObject?.kind === 'workflow'
    ? (snapshot?.workflows ?? []).find((w) => w.projectId === activeProjectId && w.id === selectedObject.id) : undefined
  const site = selectedObject?.kind === 'site'
    ? (snapshot?.sites ?? []).find((st) => st.projectId === activeProjectId && st.name === selectedObject.id) : undefined
  const activeProject = (snapshot?.projects ?? []).find((p) => p.id === activeProjectId)
  const routineOf = routines.find((r) => r.id === workspace?.routineId)
  // Project-wide, but shown here since it breaks git in this workspace too.
  const gitAuthFailures = (workspace && snapshot?.gitAuthFailures?.[workspace.projectId]) || []
  const project = (snapshot?.projects ?? []).find((p) => p.id === workspace?.projectId)
  const timeout = useWorkspaceTimeout(workspace?.workspaceId ?? '', workspace?.deadline)

  // Forwarded ports open in a preview: a pane in the desktop app, which
  // proxies the pane's loopback into the workspace, or a native view in the
  // iPhone app, which forwards the port to its own loopback
  // (docs/port-forward-tunnel.md). A browser gets a preview only where this
  // machine routes the hostnames, and opens it in a new tab
  // (docs/workspace-hostnames.md).
  const embedPreview = isElectron()
  const nativePreview = windowApi()?.openPreview
  const hostsPort = useHostsPort()
  const forwarded = workspace?.forwardedPorts ?? []
  const previewPorts = embedPreview || nativePreview || hostsPort !== null ? forwarded : []
  // Under containerless a forwarded port is the dev server's own host port,
  // so there is no forward to stop.
  const canUnforward = snapshot?.driver !== 'containerless'
  // With several ports, the header's Preview button (and Alt-P) offers a
  // choice of port. The shortcut opens that menu from wherever focus is, and
  // a dismissed menu hands focus back there.
  const pickPreviewPort = !isMobile && previewPorts.length > 1
  const previewMenuTrigger = useRef<HTMLButtonElement>(null)
  const previewMenuReturn = useRef<HTMLElement | null>(null)

  // The bar the new-workspace pane renders its controls into.
  const [newWorkspaceBar, setNewWorkspaceBar] = useState<HTMLElement | null>(null)

  // Show the provisioning pane only when its row is selected and the
  // workspace isn't listed yet.
  const creatingHere = workspace ? null : provisioning.find((p) => p.workspaceId === selectedWorkspaceId) ?? null

  const layout: PaneLayout = sid ? layoutOf(layouts, sid, defaultPaneTarget(workspace)) : []

  // The workspace's non-agent terminals, which decide which panes exist and
  // their names. The last listing names the tabs while the snapshot has none
  // (after a server restart, or while the workspace stops).
  const lastTerminals = useRef<Record<string, WorkspaceTerminalEntry[]>>({})
  if (sid && workspace?.terminals) lastTerminals.current[sid] = workspace.terminals
  const terminals = sid ? lastTerminals.current[sid] : undefined
  // A shell or session just created, focused once the window sync has
  // opened its pane.
  const pendingFocus = useRef<{ sid: string; target: string } | null>(null)

  // Pane area size; columns are absolutely positioned from it.
  const wsRef = useRef<HTMLDivElement>(null)
  const [wsSize, setWsSize] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const el = wsRef.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      setWsSize({ w: el.clientWidth, h: el.clientHeight })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Keep the layout's panes in line with the workspace's sessions and
  // windows. Layouts are saved, so outside the desktop app this also drops a
  // preview pane one restored, which could never load there. The first
  // layout is stored even unchanged, so a pane the store opens next goes
  // beside the default one rather than in its place.
  useEffect(() => {
    if (!sid || !workspace?.terminals) return
    let next = syncPaneLayout(layout, workspace, workspace.terminals.map((t) => t.target))
    if (!embedPreview) for (const t of paneTargets(next).filter(isPreviewTarget)) next = removeTarget(next, t)
    if (next !== layout || !(sid in layouts)) setWorkspaceLayout(sid, next)
    const pending = pendingFocus.current
    if (pending?.sid === sid && paneTargets(next).includes(pending.target)) {
      pendingFocus.current = null
      useUiStore.getState().focusTerminal(sid, pending.target)
    }
  }, [sid, workspace, layout, layouts, setWorkspaceLayout, embedPreview])

  // Tabs mode shows all panes as one tab strip; the column layout is kept so
  // switching back to tiles restores it.
  const targets = paneTargets(layout)
  const activeTab = sid
    ? (activeTabs[sid] && targets.includes(activeTabs[sid]) ? activeTabs[sid] : targets[0])
    : undefined
  // Tiles is turned off on mobile at render only, so a phone doesn't
  // overwrite the desktop preference in the store.
  const tiled = viewMode === 'tiles' && !isMobile
  // The pane the user is in, which tiles mode outlines.
  const focusTarget = sid ? focusPaneTarget(targets, activeTabs[sid], tiled) : null
  // The pane focus was last sent to, the only one given a focusKey. It
  // follows focusTarget when focusNonce is bumped (a shortcut, a tab click,
  // a workspace switch) or when the pane it names has gone. The user moving
  // into another pane (a press or focus there, see `enterPane`) withdraws
  // it until the next bump: sending focus to that pane would drop a
  // selection the press starts or close a popup opened there, and leaving
  // it on the old pane would let a child that takes the key late (a
  // terminal shown once its agent starts) pull focus from where they type.
  const focusSent = useRef<{ sid: string | null; nonce: number; target: string | null; withdrawn: boolean }>(
    { sid: null, nonce: -1, target: null, withdrawn: false })
  const sent = focusSent.current
  if (sent.nonce !== focusNonce || sent.sid !== sid
    || (!sent.withdrawn && (sent.target === null || !targets.includes(sent.target)))) {
    focusSent.current = { sid, nonce: focusNonce, target: focusTarget, withdrawn: false }
  }
  const focusKeyOf = (id: string, target: string): number | undefined =>
    id === sid && target === focusSent.current.target ? focusNonce : undefined
  /** The user pressed or focused inside a pane: it becomes the pane they
   *  are in, which the cycle shortcuts start from. */
  const enterPane = (id: string, target: string): void => {
    if (id === sid && focusSent.current.target !== target) {
      focusSent.current = { ...focusSent.current, target: null, withdrawn: true }
    }
    useUiStore.getState().setActiveTab(id, target)
  }
  // Equal-width columns, each showing its active tab; other tabs stay
  // mounted but hidden.
  const cols = computeColumns(layout, { x: 0, y: 0, w: wsSize.w, h: wsSize.h }, GAP)
  const colsRef = useRef<ColumnRect[]>(cols)
  colsRef.current = cols
  // Each column's visible pane rect, for positioning and the drop highlight.
  const activePaneRect = new Map(cols.map((c) => [c.group.active, c.rect]))
  // With several columns, the one holding the focused pane is outlined.
  const focusedCol = tiled && cols.length > 1 && focusTarget !== null
    ? cols.find((c) => c.group.tabs.includes(focusTarget))?.rect : undefined

  // Eager attach: after a page load, each live workspace's default pane
  // (`defaultPaneTarget`) is kept mounted hidden. Only the default pane,
  // since it exists for every workspace and persisted window ids may be
  // stale.
  const eagerCount = useEagerCount(isMobile ? MOBILE_EAGER_ATTACH_MAX : EAGER_ATTACH_MAX)
  const { mounted, forget, lastRects } = useKeptPanes({
    sid,
    layout,
    layouts,
    workspaces,
    eagerKeys: workspaces
      .filter((s) => !s.stopping && defaultPaneTarget(s) !== undefined)
      .slice(0, eagerCount)
      .map((s) => `${s.workspaceId}|${defaultPaneTarget(s) ?? ''}`),
    // The tabs-mode rect, which is the size a pane is first shown at.
    eagerRect: wsSize.w > 0 && wsSize.h > 0
      ? { left: PAD, top: headerH, width: wsSize.w - PAD * 2, height: wsSize.h - headerH - PAD }
      : null,
  })

  /** Focus a pane just created. It opens when the snapshot lists it, which
   *  may be before or after the create's answer; focusing a target with no
   *  pane would leave focus on another one. */
  const focusWhenOpen = (id: string, target: string): void => {
    const st = useUiStore.getState()
    if (paneTargets(layoutOf(st.layouts, id)).includes(target)) st.focusTerminal(id, target)
    else pendingFocus.current = { sid: id, target }
  }

  /** Create a scratch-shell window and focus it. */
  const openShell = (): void => {
    if (!sid || (workspace && isLocked(workspace))) return
    void api.workspace[':id'].terminals.$post({ param: { id: sid } })
      .then((entry) => focusWhenOpen(sid, entry.target))
      .catch((e: unknown) => console.error('new shell failed', e))
  }

  // A create started from the new-workspace pane's bar opens the pane it
  // was started for once the workspace is listed (`launches`).
  const launchPane = useUiStore((s) => (sid ? s.launches[sid]?.pane : undefined))
  useEffect(() => {
    if (!sid || launchPane === undefined) return
    useUiStore.getState().endLaunch(sid, 'pane')
    if (launchPane === 'files') openFiles(sid)
    else if (launchPane === 'changes') openChanges(sid)
    else if (launchPane === 'commits') openCommits(sid)
    else openShell()
  }, [sid, launchPane])

  // The pane's × or the kill shortcut asks before killing a tmux window or
  // closing a session.
  const [confirmKill, setConfirmKill] = useState<{ target: string; name: string } | null>(null)
  const [confirmClose, setConfirmClose] = useState<{ sessionId: string; name: string } | null>(null)
  /** The session being asked about, read live so the wording follows a turn
   *  that starts or ends while the dialog is up. */
  const closing = confirmClose ? workspace?.sessions.find((s) => s.sessionId === confirmClose.sessionId) : undefined
  // A file pane whose unsaved text could not be saved on close.
  const [confirmDiscard, setConfirmDiscard] = useState<{ target: string; name: string } | null>(null)

  /** Kill a tmux window. Its pane closes when the snapshot drops it, so a
   *  failed kill leaves it open. */
  const killPane = (target: string): void => {
    if (!sid) return
    void api.workspace[':id'].terminals.close.$post({ param: { id: sid }, json: { target } })
      .catch((e: unknown) => console.error('kill terminal failed', e))
  }

  /** Close a session: its agent stops, its conversations stay as history.
   *  Its pane goes at once; the snapshot confirms it. */
  const closeSessionPane = (sessionId: string): void => {
    if (!sid) return
    useUiStore.getState().dropSession(sessionId)
    dropPane(sid, sessionTarget(sessionId))
    void closeSession(sid, sessionId).catch((e: unknown) => console.error('close session failed', e))
  }
  /** A session pane's ×: ask first, unless its agent has already exited. */
  const askCloseSession = (target: string): void => {
    const session = paneSession(workspace, target)
    if (!session) return
    if (session.exited === true) closeSessionPane(session.sessionId)
    else setConfirmClose({ sessionId: session.sessionId, name: paneName(target, terminals, undefined, workspace) })
  }
  /** Open a session here: the new-workspace pane, aimed at this one. */
  const newSession = (): void => {
    if (workspace) openNewWorkspace({ projectId: workspace.projectId, inWorkspace: workspace.workspaceId })
  }

  // Viewing a waiting session marks its spell read by the caller on the
  // server, whether it was shown while waiting or started waiting while
  // shown. A teammate's workspace is marked too, since each user has their
  // own dot. A spell whose mark failed or was refused (it had already
  // ended) is not sent again this page load, so a write whose next snapshot
  // shows it unread cannot loop.
  const me = useWhoami()?.userId
  const markingSpells = useRef(new Set<string>())
  const shownTargets = tiled ? cols.map((c) => c.group.active) : activeTab !== undefined ? [activeTab] : []
  useEffect(() => {
    if (!workspace || me === undefined) return
    for (const target of shownTargets) {
      const session = paneSession(workspace, target)
      if (session === undefined || !isSessionUnread(session, me)) continue
      const spell = `${session.sessionId}:${String(session.waitingSinceMs ?? 0)}`
      if (markingSpells.current.has(spell)) continue
      markingSpells.current.add(spell)
      useUiStore.getState().markWaitingSeen(session.sessionId, me)
      void api.workspace['mark-waiting-seen'].$post({
        json: { sessionId: session.sessionId, waitingSinceMs: session.waitingSinceMs ?? 0 },
      }).then(({ marked }) => {
        if (marked) markingSpells.current.delete(spell)
      }).catch(() => {})
    }
  }, [workspace, me, shownTargets.join('|')])

  // Close a special pane without confirmation. A file pane saves first and
  // asks only if the save fails.
  const dropPane = (id: string, target: string): void => {
    if (isFileTarget(target)) discardFileSavers([fileKey(id, fileTargetPath(target))])
    const st = useUiStore.getState()
    st.setWorkspaceLayout(id, removeTarget(layoutOf(st.layouts, id), target))
    forget(`${id}|${target}`)
  }
  // Stop forwarding one of the selected workspace's ports, closing its
  // preview pane, which would otherwise wait on a port the user just
  // withdrew. A failure shows in the header until dismissed.
  const [stopError, setStopError] = useState<{ id: string; message: string } | null>(null)
  const stopForwarding = (id: string, containerPort: number): void => {
    setStopError(null)
    api.workspace[':id']['unforward-port'].$post({ param: { id }, json: { containerPort } })
      .then(() => dropPane(id, previewTarget(containerPort)))
      .catch((e: unknown) => setStopError({
        id,
        message: `Couldn’t stop forwarding :${containerPort}: ${e instanceof Error ? e.message : String(e)}`,
      }))
  }
  /** Open (or focus) the preview of one forwarded port. */
  const showPreview = (id: string, containerPort: number): void => {
    if (embedPreview) {
      openPreview(id, containerPort)
      return
    }
    const port = previewPorts.find((p) => p.containerPort === containerPort)
    if (!port) return
    if (nativePreview) nativePreview(id, port)
    else if (hostsPort !== null) window.open(workspaceHostUrl(id, containerPort, hostsPort), '_blank', 'noopener')
  }
  /**
   * The URL a preview pane loads: the port at `localhost`, as the app in the
   * workspace sees it on either driver, since the pane's session proxies
   * loopback into the workspace (docs/port-forward-tunnel.md "The desktop
   * preview pane"). A desktop app that cannot route a session gets the
   * port's workspace hostname instead (docs/legacy-compat-shims.md).
   * Undefined, so the pane waits, while the port is not forwarded or nothing
   * routes it yet. Only the selected workspace's ports are known here; a
   * hidden pane keeps its page, since only a new URL reloads it.
   */
  const previewPaneUrl = (id: string, containerPort: number): string | undefined => {
    if (id !== sid || !previewPorts.some((p) => p.containerPort === containerPort)) return undefined
    if (windowApi()?.routePreview) return `http://localhost:${String(containerPort)}/`
    return hostsPort === null ? undefined : workspaceHostUrl(id, containerPort, hostsPort)
  }
  const closePane = (target: string): void => {
    if (!sid) return
    if (!isFileTarget(target)) {
      dropPane(sid, target)
      return
    }
    const id = sid
    void flushFileSavers([fileKey(id, fileTargetPath(target))]).then((landed) => {
      if (landed) dropPane(id, target)
      else setConfirmDiscard({ target, name: fileTargetPath(target) })
    })
  }
  usePaneShortcuts({
    sid,
    targets,
    activeTab,
    openPreview: previewPorts.length === 0 ? null : () => {
      if (!sid) return
      if (!pickPreviewPort) {
        showPreview(sid, previewPorts[0].containerPort)
        return
      }
      // A click with no pointer opens the menu as a keypress would, with its
      // first item highlighted. Pressed again, it closes the menu, keeping
      // the return target recorded when it opened.
      const trigger = previewMenuTrigger.current
      const from = document.activeElement
      const wasOpen = trigger?.hasAttribute('data-popup-open')
      trigger?.click()
      if (!wasOpen) previewMenuReturn.current = from instanceof HTMLElement ? from : null
    },
    isMobile,
    openShell,
    closePane,
    askKill: (target) => {
      if (isSessionTarget(target)) askCloseSession(target)
      else setConfirmKill({ target, name: paneName(target, terminals) })
    },
  })

  // --- tab drag (rearrange columns / merge into tabs) ---
  // A tab's press selects it; a drag moves its pane (see dropTargetAt).
  const { drag, start: onTabDown } = usePressDrag<string, DropTarget>({
    over: (x) => {
      const ws = wsRef.current
      return ws ? dropTargetAt(colsRef.current, x - ws.getBoundingClientRect().left) : undefined
    },
    onDrop: ({ item: src, over }) => {
      if (!sid || !over) return
      const cur = useUiStore.getState()
      const node = layoutOf(cur.layouts, sid)
      cur.setWorkspaceLayout(sid, over.kind === 'tab'
        ? moveTargetToGroup(node, src, over.group)
        : moveTargetToColumn(node, src, over.index))
    },
  })

  // While dragging: a box over the target column, or a bar where a new
  // column would open.
  const dropHighlight: { rect: { x: number; y: number; w: number; h: number }; bar: boolean } | null =
    drag?.over
      ? (() => {
          const over = drag.over
          if (over.kind === 'tab') {
            const col = cols[over.group]
            return col ? { rect: col.rect, bar: false } : null
          }
          const i = over.index
          const barW = 3
          let cx: number
          if (cols.length === 0) cx = wsSize.w / 2
          else if (i <= 0) cx = cols[0].rect.x - GAP / 2
          else if (i >= cols.length) {
            const last = cols[cols.length - 1].rect
            cx = last.x + last.w + GAP / 2
          } else cx = cols[i].rect.x - GAP / 2
          return { rect: { x: cx - barW / 2, y: 0, w: barW, h: wsSize.h }, bar: true }
        })()
      : null

  const fileLabels = fileTabLabels(targets.filter(isFileTarget).map(fileTargetPath))
  const tabName = (t: string): string => paneName(t, terminals, previewPorts, workspace, fileLabels)

  /** A tab in a column strip (tiles) or the single tab bar (tabs). */
  // A session's tab leads with its status, as its sidebar row does.
  const tabStatus = (t: string): ReactNode => {
    const session = isSessionTarget(t) ? paneSession(workspace, t) : undefined
    const kind = session && statusKind(session.exited === true ? undefined : session.status, session.asking === true,
      isSessionUnread(session, me))
    return kind ? <YStatus kind={kind} /> : null
  }
  const renderTab = (
    t: string,
    opts: { isActive: boolean; onSelect: () => void; draggable: boolean },
  ): JSX.Element => {
    const dirty = sid !== null && isFileTarget(t) && dirtyFiles[fileKey(sid, fileTargetPath(t))] === true
    return (
      <span key={t} className="group/tab relative flex items-center">
        <YButton
          variant="bare"
          onPointerDown={opts.draggable ? (e) => onTabDown(e, t, opts.onSelect) : undefined}
          onClick={opts.draggable ? undefined : opts.onSelect}
          className={clsx(
            'flex h-[26px] max-w-[240px] items-center gap-1.5 rounded-sm px-2.5 text-md transition-colors',
            // Finger-sized on mobile, where this strip is the only pane switcher.
            'max-md:h-8 max-md:px-3',
            opts.draggable && 'cursor-grab select-none active:cursor-grabbing',
            'pr-6 max-md:pr-8',
            drag?.item === t && 'opacity-60',
            opts.isActive ? 'bg-selected text-text' : 'text-subtle hover:text-text',
          )}
        >
          {tabStatus(t)}
          <span className="min-w-0 truncate">{tabName(t)}</span>
        </YButton>
        {isSessionTarget(t) ? (
          <YButton
            variant="ghost"
            size="xs"
            icon={CloseIcon}
            onClick={() => askCloseSession(t)}
            title={`Close ${tabName(t)}`}
            aria-label={`Close agent ${tabName(t)}`}
            className={TAB_CLOSE}
          />
        ) : isSpecialPane(t) ? (
          // A file with unsaved text shows a dot in place of the × until hovered.
          <YButton
            variant="ghost"
            size="xs"
            onClick={() => closePane(t)}
            title={dirty ? 'Unsaved changes — close' : 'Close pane'}
            aria-label={`Close ${tabName(t)}`}
            className={clsx(TAB_CLOSE, 'w-5 px-0', dirty && 'opacity-100')}
          >
            {dirty && <span className="text-xs group-hover/tab:hidden">●</span>}
            <CloseIcon size={11} strokeWidth={1.75} className={clsx(dirty && 'hidden group-hover/tab:block')} />
          </YButton>
        ) : (
          <YButton
            variant="ghost"
            size="xs"
            icon={CloseIcon}
            onClick={() => setConfirmKill({ target: t, name: paneName(t, terminals) })}
            title={`Kill ${paneName(t, terminals)}`}
            aria-label={`Kill ${paneName(t, terminals)}`}
            className={TAB_CLOSE}
          />
        )}
      </span>
    )
  }

  const leading: ReactNode = isMobile || !sidebarOpen ? <PaneBarLeading /> : null
  // No session or shell opens in a locked workspace (docs/workspace-steps.md,
  // docs/public-sites.md).
  const interactive = workspace !== undefined && !isLocked(workspace)
  const pastCount = interactive ? pastConversations(workspace).length : 0
  const history = sid && pastCount > 0 ? { history: { count: pastCount, onOpen: () => openHistory(sid) } } : {}
  const headerClass = paneBarClass(isMobile)

  // The mobile key bar, only over a terminal pane: a terminal's, or a `tui`
  // session's.
  const activeSession = activeTab !== undefined ? paneSession(workspace, activeTab) : undefined
  const keyBarTarget = !isMobile || !workspace || activeTab === undefined || isSpecialPane(activeTab) ? null
    : activeSession !== undefined ? (activeSession.mode === 'tui' ? sessionPtyTarget(activeSession) : null)
    : isSessionTarget(activeTab) ? null
    : activeTab

  // Where the workspace runs and until when: beside the bar's actions, or
  // on a phone, where the title needs the bar's width, beside the git status.
  const chips: ReactNode = workspace && (
    <>
      {/* A release runs until its site stops it, so it takes no timeout. */}
      {workspace.site === undefined && <DeadlineChip timeout={timeout} />}
      <VolumeBadge projectId={workspace.projectId} workspaceId={workspace.workspaceId} />
      {workspace.site !== undefined && (
        <YButton
          variant="ghost"
          size="sm"
          icon={SiteIcon}
          onClick={() => openObject(workspace.projectId, { kind: 'site', id: workspace.site ?? '' })}
          title={`A release of the public site “${workspace.site}”: open the site`}
          className="no-drag min-w-0 shrink!"
        >
          <span className="truncate">release of <span className="font-mono">{workspace.site}</span></span>
        </YButton>
      )}
      <ContainerlessBadge />
    </>
  )

  return (
    <main className="flex h-full min-w-0 flex-col">
      {/* The workspace bar. */}
      {creatingHere ? (
        <header className={headerClass}>
          {leading}
          <span className="titlebar-drag min-w-0 flex-1 truncate font-medium text-muted">
            {creatingHere.kind === 'restart' ? 'Restarting workspace' : creatingHere.title ?? 'New workspace'}
          </span>
        </header>
      ) : workspace ? (
        <>
          {/* On a phone the strip below carries the bar's bottom line. */}
          <header className={cn(headerClass, isMobile && 'border-b-0')}>
            {leading}
            <WorkspaceTitle
              workspaceId={workspace.workspaceId}
              title={workspace.title ?? ''}
              prompt={workspace.prompt ?? ''}
              after={routineOf !== undefined ? (
                <YButton
                  variant="ghost"
                  size="sm"
                  onClick={() => openObject(routineOf.projectId, { kind: 'routine', id: routineOf.id })}
                  title="Open the routine it is a run of"
                  className="no-drag min-w-0 shrink!"
                >
                  <span className="truncate">from {routineOf.name}</span>
                </YButton>
              ) : workspace.createdVia !== undefined && (
                <span className="min-w-0 truncate text-sm text-subtle" title="What created this workspace for its owner">
                  via {workspace.createdVia}
                </span>
              )}
            />
            {!isMobile && <GitStatusBar key={workspace.workspaceId} workspaceId={workspace.workspaceId} />}
            <span className="titlebar-drag flex-1 self-stretch" />
            <StepsBar workspace={workspace} />
            {!isMobile && chips}
            {!isMobile && (
              <>
                {pickPreviewPort ? (
                  <PreviewPortMenu
                    ports={previewPorts}
                    trigger={previewMenuTrigger}
                    returnFocus={previewMenuReturn}
                    onPick={(p) => showPreview(workspace.workspaceId, p)}
                    onStop={canUnforward ? (p) => stopForwarding(workspace.workspaceId, p) : undefined}
                  />
                ) : previewPorts.length > 0 && (
                  // The one control in the bar whose width varies. Below lg it
                  // drops its word, as its neighbors do, so the port shows.
                  <span className="group flex min-w-0 items-center rounded transition hover:bg-hover">
                    <YButton
                      variant="ghost"
                      size="sm"
                      icon={PreviewIcon}
                      onClick={() => showPreview(workspace.workspaceId, previewPorts[0].containerPort)}
                      title={`Open preview (${portLabel(previewPorts[0])})`}
                      aria-label="Open preview"
                      className="min-w-0 shrink!"
                    >
                      {/* One inline run, so the mono port sits on the label's
                          baseline; leading-none keeps the mixed fonts from
                          heightening the line. */}
                      <span className="min-w-0 truncate">
                        <span className="max-lg:sr-only">Preview </span>
                        <span className="font-mono leading-none">{portLabel(previewPorts[0])}</span>
                      </span>
                    </YButton>
                    {canUnforward && (
                      <StopForwardButton
                        containerPort={previewPorts[0].containerPort}
                        onStop={(p) => stopForwarding(workspace.workspaceId, p)}
                      />
                    )}
                  </span>
                )}
              </>
            )}
            {workspace.unforwardedPorts.length > 0 && (
              <UnforwardedPortsBadge ports={workspace.unforwardedPorts} workspaceId={workspace.workspaceId} iconSize={11} className="hover:bg-hover" />
            )}
            {gitAuthFailures.length > 0 && (
              <GitAuthFailureBadge projectIds={[workspace.projectId]} failures={gitAuthFailures} iconSize={12} className="hover:bg-danger/25" />
            )}
            {/* Its fix restarts the workspace, which a site's release refuses. */}
            {project && workspace.site === undefined && (
              <TrackedScratchDirsBadge workspace={workspace} project={project} className="hover:bg-warning/25" />
            )}
            {stopError?.id === workspace.workspaceId && (
              <YButton
                variant="danger"
                size="sm"
                onClick={() => setStopError(null)}
                title="Dismiss"
                className="min-w-0 shrink! bg-danger-soft"
              >
                <span className="truncate">{stopError.message}</span>
                <CloseIcon size={9} className="shrink-0" />
              </YButton>
            )}
            {workspace.blockedHosts.length > 0 && (
              <BlockedHostsBadge hosts={workspace.blockedHosts} workspaceId={workspace.workspaceId} iconSize={12} className="hover:bg-danger/25" />
            )}
            {/* A desktop's previews have their own button above. */}
            <PaneMenu
              triggerRef={timeout.menuButton}
              previewPorts={isMobile ? previewPorts : []}
              {...(interactive ? { onNewSession: newSession, onNewShell: openShell } : {})}
              onOpenChanges={() => openChanges(workspace.workspaceId)}
              onOpenCommits={() => openCommits(workspace.workspaceId)}
              onOpenFiles={() => openFiles(workspace.workspaceId)}
              {...history}
              onOpenPreview={(p) => showPreview(workspace.workspaceId, p)}
            >
              {timeout.deadline === undefined && workspace.site === undefined && <TimeoutSubmenu timeout={timeout} />}
            </PaneMenu>
          </header>
          {isMobile && (
            <div className={MOBILE_STRIP}>
              <GitStatusBar key={workspace.workspaceId} workspaceId={workspace.workspaceId} />
              <span className="ml-auto flex shrink-0 items-center gap-1">{chips}</span>
            </div>
          )}
        </>
      ) : activeProjectId ? (
        // The new-workspace pane or a routine's fills this bar.
        <header className={headerClass}>
          {leading}
          <div ref={setNewWorkspaceBar} className="contents" />
        </header>
      ) : (
        <header className={clsx(headerClass, 'titlebar-drag')}>
          {leading && <div className="no-drag">{leading}</div>}
        </header>
      )}

      {/* `isolate` keeps the z-30 provisioning overlay below from painting
          over portaled dropdowns. */}
      <div ref={wsRef} className="relative isolate min-h-0 flex-1">
        {/* With nothing selected, the pane shows a routine or starts a new
            workspace. */}
        {!workspace && !creatingHere && activeProjectId && (
          <PaneCard headerH={headerH}>
            {routine !== undefined ? <RoutinePane routine={routine} bar={newWorkspaceBar} />
              : selectedObject?.kind === 'workflow' && (workflow !== undefined || selectedObject.id === '')
                ? <WorkflowPane
                  key={selectedObject.id}
                  projectId={activeProjectId}
                  {...(workflow !== undefined ? { workflow } : {})}
                  editing={selectedObject.edit === true}
                  bar={newWorkspaceBar}
                />
              : selectedObject?.kind === 'site' && activeProject !== undefined && (site !== undefined || selectedObject.id === '')
                ? <SitePane
                  key={selectedObject.id}
                  project={activeProject}
                  {...(site !== undefined ? { site } : {})}
                  editing={selectedObject.edit === true}
                  bar={newWorkspaceBar}
                />
              : <NewWorkspacePane projectId={activeProjectId} bar={newWorkspaceBar} />}
          </PaneCard>
        )}

        {/* Tiles mode: one card per column, with its tab strip. The panes
            below are positioned into the card bodies. */}
        {workspace && tiled && cols.map(({ group, rect }, gi) => (
          <section
            key={gi}
            style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
            className={clsx('absolute flex flex-col overflow-hidden bg-surface', rect.x > 0 && 'border-l border-line')}
          >
            <div style={{ height: headerH }} className="flex shrink-0 items-center gap-0.5 border-b border-line px-1.5">
              {group.tabs.map((t) => renderTab(t, {
                isActive: group.active === t,
                onSelect: () => focusTerminal(workspace.workspaceId, t),
                draggable: true,
              }))}
            </div>
          </section>
        ))}

        {/* A workspace with no pane open: what it can start. */}
        {workspace && targets.length === 0 && (
          <PaneCard headerH={headerH}>
            <EmptyWorkspace
              workspace={workspace}
              {...(interactive ? { onNewSession: newSession, onNewShell: openShell } : {})}
              {...history}
            />
          </PaneCard>
        )}

        {/* Tabs mode: one card whose strip lists every pane. */}
        {workspace && !tiled && targets.length > 0 && (
          // Full-bleed on mobile, without rounding, border or shadow.
          <section className="absolute inset-0 flex flex-col overflow-hidden bg-surface">
            <div
              style={{ height: headerH }}
              className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line px-1.5"
            >
              {targets.map((t) => renderTab(t, {
                isActive: activeTab === t,
                onSelect: () => focusTerminal(workspace.workspaceId, t),
                draggable: false,
              }))}
            </div>
          </section>
        )}

        {/* Mounted panes, positioned into their pane bodies. */}
        {mounted.map((key) => {
          const sep = key.indexOf('|')
          const id = key.slice(0, sep)
          const target = key.slice(sep + 1)
          const preview = isPreviewTarget(target)
          const explorer = isFilesTarget(target) || isChangesTarget(target)
          const commits = isCommitsTarget(target)
          const file = isFileTarget(target)
          const owner = workspaces.find((s) => s.workspaceId === id)
          const session = paneSession(owner, target)
          // Explorer and Commits panes unmount when off-screen, since they
          // poll the workspace. Chat panes stay mounted (re-attaching replays the
          // conversation), as do file panes (unmounting loses undo history,
          // cursor and unsaved text) and previews (unmounting reloads the
          // page from scratch).
          const ephemeral = explorer || commits
          // In tiles mode, a column's active tab is on-screen in its body.
          const colRect = id === sid && tiled ? activePaneRect.get(target) : undefined
          // Hidden panes never change size, since a resize round-trips to
          // tmux and would flash a stale frame when shown. In tabs mode all
          // of the selected workspace's tabs share one rect; other hidden
          // panes keep the last rect they were shown at.
          const tabsRect = {
            left: PAD,
            top: headerH,
            width: wsSize.w - PAD * 2,
            height: wsSize.h - headerH - PAD,
          }
          const onScreen = colRect != null || (id === sid && !tiled && target === activeTab)
          const focused = id === sid && target === activeTab
          const divider = colRect && colRect.x > 0 ? DIVIDER : 0
          const style = colRect
            ? {
                left: colRect.x + PAD + divider,
                top: colRect.y + headerH,
                width: colRect.w - PAD * 2 - divider,
                height: colRect.h - headerH - PAD,
              }
            : id === sid && !tiled && (ephemeral ? target === activeTab : targets.includes(target))
              ? tabsRect
              : ephemeral
                ? undefined
                : lastRects.current.get(key)
          if (!ephemeral && style) lastRects.current.set(key, style)
          if (ephemeral && !style) return null
          return (
            <div
              key={key}
              style={style}
              // A press counts even where it focuses nothing, such as a chat
              // transcript's text.
              onPointerDownCapture={() => enterPane(id, target)}
              onFocusCapture={() => enterPane(id, target)}
              className={clsx('absolute', !onScreen && 'invisible', !style && 'left-0 top-0 h-full w-full')}
            >
              {preview ? (
                <div className="h-full w-full overflow-hidden">
                  <WorkspacePreview
                    workspaceId={id}
                    containerPort={previewTargetPort(target)}
                    url={previewPaneUrl(id, previewTargetPort(target))}
                    visible={onScreen}
                    focused={focused}
                    onStopForwarding={canUnforward ? (p) => stopForwarding(id, p) : undefined}
                  />
                </div>
              ) : session !== undefined && owner !== undefined ? (
                <SessionPane
                  workspace={owner}
                  session={session}
                  paneTarget={target}
                  visible={onScreen}
                  focused={focused}
                  {...(focusKeyOf(id, target) !== undefined ? { focusKey: focusNonce } : {})}
                  nonce={terminalNonces[id] ?? 0}
                />
              ) : isSessionTarget(target) ? null : isHistoryTarget(target) ? (
                owner !== undefined && (
                  <HistoryPane
                    workspace={owner}
                    focused={focused}
                    onResumed={(sessionId) => focusWhenOpen(id, sessionTarget(sessionId))}
                  />
                )
              ) : isStepTarget(target) ? (
                owner !== undefined && (
                  <StepPane
                    workspace={owner}
                    name={stepTargetName(target)}
                    visible={onScreen}
                    {...(focusKeyOf(id, target) !== undefined ? { focusKey: focusNonce } : {})}
                  />
                )
              ) : file ? (
                <div className="h-full w-full overflow-hidden">
                  <ErrorBoundary>
                    <WorkspaceFile
                      workspaceId={id}
                      path={fileTargetPath(target)}
                      visible={onScreen}
                      onClose={() => dropPane(id, target)}
                    />
                  </ErrorBoundary>
                </div>
              ) : commits ? (
                <div className="h-full w-full overflow-hidden">
                  <WorkspaceCommits workspaceId={id} />
                </div>
              ) : explorer ? (
                <div className="h-full w-full overflow-hidden">
                  <ErrorBoundary>
                    <WorkspaceFiles
                      workspaceId={id}
                      changedOnly={isChangesTarget(target)}
                      range={changesRange(target)}
                    />
                  </ErrorBoundary>
                </div>
              ) : (
                <div className="relative h-full w-full overflow-hidden bg-sunken px-2.5 py-1.5">
                  {/* Its own boundary: a terminal that fails to mount (an
                      xterm internal it reaches for has moved) takes down
                      this pane, not the app. */}
                  <ErrorBoundary key={`${key}:${terminalNonces[id] ?? 0}`}>
                    <WorkspaceTerminal
                      workspaceId={id}
                      target={target}
                      visible={onScreen}
                      focusKey={focusKeyOf(id, target)}
                    />
                  </ErrorBoundary>
                </div>
              )}
            </div>
          )
        })}

        {focusedCol && (
          <div
            style={{ left: focusedCol.x, top: focusedCol.y, width: focusedCol.w, height: focusedCol.h }}
            className="pointer-events-none absolute z-10 border border-accent-outline"
          />
        )}

        {/* Drop highlight while dragging a pane. */}
        {dropHighlight && (
          <div
            style={{
              left: dropHighlight.rect.x,
              top: dropHighlight.rect.y,
              width: dropHighlight.rect.w,
              height: dropHighlight.rect.h,
            }}
            className={clsx(
              'pointer-events-none absolute z-20',
              dropHighlight.bar
                ? 'rounded-full bg-accent'
                : 'rounded-lg border border-accent/60 bg-accent/15',
            )}
          />
        )}

        {/* Provisioning overlay, covering the pane area until ready, under
            the tab its agent's pane will have. */}
        {creatingHere && (
          <div className="absolute inset-0 z-30 bg-shell">
            <PaneCard headerH={headerH} tab={agentLabel(creatingHere.tool, creatingHere)}>
              <CreatingPane creating={creatingHere} />
            </PaneCard>
          </div>
        )}
      </div>

      {/* Outside the measured pane area rather than over it, so the
          terminal shrinks to make room. */}
      {keyBarTarget && sid && <TerminalKeyBar workspaceId={sid} target={keyBarTarget} />}

      <YConfirm
        open={!!confirmDiscard}
        onOpenChange={(next) => { if (!next) setConfirmDiscard(null) }}
        title={`Discard unsaved changes to “${confirmDiscard?.name ?? ''}”?`}
        description="They could not be saved: the file changed or was deleted on disk, or saving is failing."
        confirmLabel="Discard"
        onConfirm={() => {
          if (confirmDiscard && sid) dropPane(sid, confirmDiscard.target)
          setConfirmDiscard(null)
        }}
      />
      <YConfirm
        open={!!confirmClose}
        onOpenChange={(next) => { if (!next) setConfirmClose(null) }}
        title={`Close “${confirmClose?.name ?? ''}”?`}
        description={`Its agent stops${closing?.status === 'running' || closing?.asking === true ? ' mid-turn' : ''}.`
          + (closing?.conversationId === undefined ? ''
            : ' The conversation stays in this workspace\'s history, to read or resume.')}
        confirmLabel="Close"
        onConfirm={() => {
          if (confirmClose) closeSessionPane(confirmClose.sessionId)
          setConfirmClose(null)
        }}
      />
      <YConfirm
        open={!!confirmKill}
        onOpenChange={(next) => { if (!next) setConfirmKill(null) }}
        title={`Kill terminal “${confirmKill?.name ?? ''}”?`}
        description="This kills the tmux window and whatever is running in it."
        confirmLabel="Kill"
        onConfirm={() => {
          if (confirmKill) killPane(confirmKill.target)
          setConfirmKill(null)
        }}
      />
    </main>
  )
}

/**
 * One pane in a card, drawn as tabs mode draws a workspace's: under `tab`
 * as its only tab, or with no strip.
 */
function PaneCard({ headerH, tab, children }: { headerH: number; tab?: string; children: ReactNode }): JSX.Element {
  return (
    <section
      style={{ padding: tab === undefined ? PAD : `0 ${PAD}px ${PAD}px` }}
      className="absolute inset-0 flex flex-col overflow-hidden bg-surface"
    >
      {tab !== undefined && (
        <div style={{ height: headerH }} className="flex shrink-0 items-center border-b border-line px-1.5">
          <span className="flex h-[26px] items-center rounded-sm bg-selected px-2.5 text-md text-text">{tab}</span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
    </section>
  )
}

/**
 * The header's Preview button for a workspace with several forwarded ports:
 * a menu of them, whose pick opens or focuses that port's preview and whose ×
 * (with `onStop`) stops forwarding it. A pick leaves
 * focus with the pane it opened; a dismissal returns it to `returnFocus`
 * when set (the menu was opened by shortcut), else to the button.
 */
function PreviewPortMenu({
  ports,
  trigger,
  returnFocus,
  onPick,
  onStop,
}: {
  ports: WorkspaceListEntry['forwardedPorts']
  trigger: RefObject<HTMLButtonElement | null>
  returnFocus: RefObject<HTMLElement | null>
  onPick: (containerPort: number) => void
  onStop?: (containerPort: number) => void
}): JSX.Element {
  const picked = useRef(false)
  return (
    <YMenu.Root
      onOpenChange={(open) => {
        if (!open) return
        picked.current = false
        returnFocus.current = null
      }}
    >
      <YMenu.Trigger
        ref={trigger}
        render={(
          <YButton
            variant="ghost"
            size="sm"
            icon={PreviewIcon}
            title={`Open preview (${ports.map(portLabel).join(', ')})`}
            aria-label="Open preview"
          >
            Preview
            <ChevronIcon size={10} className="rotate-90" />
          </YButton>
        )}
      />
      <YMenuPopup
        side="bottom"
        align="start"
        sideOffset={4}
        finalFocus={() => !picked.current && (returnFocus.current?.isConnected ? returnFocus.current : true)}
        className="min-w-[120px]"
      >
        {ports.map((p) => (
          <YMenuItem
            key={p.containerPort}
            className="group"
            onClick={() => { picked.current = true; onPick(p.containerPort) }}
          >
            <span className="flex-1 font-mono">{portLabel(p)}</span>
            {onStop && <StopForwardButton containerPort={p.containerPort} onStop={onStop} />}
          </YMenuItem>
        ))}
      </YMenuPopup>
    </YMenu.Root>
  )
}
