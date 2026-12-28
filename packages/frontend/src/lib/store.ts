import { create } from 'zustand'
import { replaceEqualDeep } from '@tanstack/react-query'
import { addColumn, isPaneLayout, paneTargets, removeTarget, renameTargets, singleColumn, withActive, type PaneLayout } from '#lib/layout'
import { markBoot } from '#lib/bootMarks'
import { previewTarget } from '#lib/preview'
import { stepTarget } from '#lib/steps'
import { CHANGES_TARGET, FILES_TARGET, changesTarget, fileKey, fileTarget, placeFile, type ChangesRange } from '#lib/files'
import { HISTORY_TARGET } from '#lib/panes'
import { COMMITS_TARGET } from '#lib/commits'
import { windowApi } from '#lib/platform'
import { DEFAULT_BINDINGS, type BindingMap, type ShortcutId } from '#lib/shortcuts'
import { applyThemeAttribute, type ThemePref } from '#lib/theme'
import {
  isNewWorkspaceForm, seedNewWorkspace, type NewWorkspaceForm, type NewWorkspaceOpts, type PendingDraft,
} from '#lib/newWorkspace'
import type {
  AgentTool, Chord, GitProgress, ProjectSummary, ProvisioningWorkspaceEntry, ServerSnapshot, SessionEntry, StoppedWorkspaceEntry,
  WorkspaceListEntry,
} from '@yaac/shared/types'
import type { ErrorCode } from '@yaac/shared/errors'

/** Desktop sidebar width in px: the default and the drag bounds. */
export const DEFAULT_SIDEBAR_WIDTH = 256
export const MIN_SIDEBAR_WIDTH = 180
export const MAX_SIDEBAR_WIDTH = 640

/** Clamp a sidebar width to the bounds. */
export function clampSidebarWidth(px: number): number {
  if (!Number.isFinite(px)) return DEFAULT_SIDEBAR_WIDTH
  return Math.round(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, px)))
}

/** The file panes' text size, in px, and the range the A−/A+ steps stay in.
 *  The editor and the explorer/Changes list each keep their own. */
export const DEFAULT_FONT_SIZE = 12
export const MIN_FONT_SIZE = 9
export const MAX_FONT_SIZE = 24

const clampFontSize = (px: number): number =>
  Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(px)))

/**
 * Which of the three mobile screens is showing (docs/mobile-layout.md).
 * Unused above the mobile breakpoint.
 *
 * Stored rather than derived from the selection, because App auto-selects a
 * workspace after a project switch, and a derived screen would then skip
 * the workspace list. So user actions (`setActiveProject`,
 * `selectWorkspace`, `openWorkspace`) change the screen, and the app's own
 * (`resolveActiveProject`, `autoSelectWorkspace`) don't.
 */
export type MobileScreen = 'projects' | 'workspaces' | 'pane'

/**
 * The mobile screen of a first visit, when none is saved: a `?workspace=`
 * link opens the pane. Only a first visit can go by the URL, since
 * persistSelection always writes the params.
 */
export function defaultMobileScreen(): MobileScreen {
  const params = new URLSearchParams(window.location.search)
  if (params.get('workspace')) return 'pane'
  if (params.get('project')) return 'workspaces'
  return 'projects'
}

/** How a workspace's panes are shown: side-by-side columns, or one tab at a
 *  time. */
export type ViewMode = 'tiles' | 'tabs'

/** What a project's sidebar lists: its workspaces, its named workflows and
 *  routines, or its sites. */
export const SIDEBAR_TABS = ['workspace', 'workflow', 'site'] as const
export type SidebarTab = typeof SIDEBAR_TABS[number]

/** The view mode of a first run, by viewport width. */
export function defaultViewMode(viewportWidth = window.innerWidth): ViewMode {
  return viewportWidth < 1024 ? 'tabs' : 'tiles'
}

const SELECTION_LS_KEY = 'yaac.selection.v1'

/** The selected project and workspace, saved so a reload or a shared link
 *  reopens the same view. */
export interface PersistedSelection {
  projectId: string | null
  workspaceId: string | null
}

/**
 * The saved selection. The URL query wins over localStorage, so a shared
 * link overrides the last local view. App drops the workspace if it is no
 * longer active.
 */
export function loadSelection(): PersistedSelection {
  const params = new URLSearchParams(window.location.search)
  const projectId = params.get('project')
  if (projectId) return { projectId, workspaceId: params.get('workspace') }
  try {
    const raw = localStorage.getItem(SELECTION_LS_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        const p = parsed as Record<string, unknown>
        return {
          projectId: typeof p.projectId === 'string' ? p.projectId : null,
          workspaceId: typeof p.workspaceId === 'string' ? p.workspaceId : null,
        }
      }
    }
  } catch { /* storage blocked (privacy settings) or unparseable: start empty */ }
  return { projectId: null, workspaceId: null }
}

/**
 * Save the selection to localStorage and to the URL's `?project=&workspace=`
 * params (with replaceState; other params are kept). Query params rather
 * than a path, because the SPA is only served at `/`. Best-effort.
 */
export function persistSelection(projectId: string | null, workspaceId: string | null): void {
  try {
    localStorage.setItem(SELECTION_LS_KEY, JSON.stringify({ projectId, workspaceId }))
  } catch { /* storage blocked or over quota: the selection just isn't saved */ }
  const url = new URL(window.location.href)
  if (projectId) url.searchParams.set('project', projectId)
  else url.searchParams.delete('project')
  if (workspaceId) url.searchParams.set('workspace', workspaceId)
  else url.searchParams.delete('workspace')
  try {
    // Keep the entry's state, where the mobile shell stores its screen.
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  } catch { /* Safari throws past 100 replaceState calls in 30s */ }
}

/** A chat draft's key: one per conversation, since a workspace can have
 *  several chat panes. */
export function chatDraftKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}|${conversationId}`
}

/**
 * One chat pane's input box, kept after the pane unmounts.
 *
 * `sent` is the exact text last sent before the server echoed it. It lets
 * the pane tell whether restored text was already delivered, rather than
 * guessing from whether it matches the last message.
 */
export interface ChatDraft {
  text: string
  sent?: string
}

/** Drafts longer than this stay in memory but aren't saved to localStorage,
 *  where they could exhaust the quota for every other key. */
const MAX_PERSISTED_DRAFT = 64 * 1024

/** Whether the new-workspace form is too long to keep in localStorage, so
 *  leaving the page would lose it. */
function formTooLongToKeep(form: NewWorkspaceForm): boolean {
  return form.prompt.length + (form.savedPrompt?.length ?? 0) > MAX_PERSISTED_DRAFT
}

/**
 * How one store field is saved in localStorage. Each field has its own key,
 * which is the key existing installs already hold. `parse` returns undefined
 * for a value it rejects, leaving the default; `serialize` (default
 * `String`) returning null removes the key.
 */
interface Persisted<T> {
  key: string
  parse: (raw: string) => T | undefined
  serialize?: (value: T) => string | null
}

const flag = (key: string): Persisted<boolean> => ({
  key,
  parse: (raw) => (raw === '1' ? true : raw === '0' ? false : undefined),
  serialize: (v) => (v ? '1' : '0'),
})

const oneOf = <T extends string>(key: string, values: readonly T[]): Persisted<T> => ({
  key,
  parse: (raw) => values.find((v) => v === raw),
})

const number = (key: string, clamp: (n: number) => number): Persisted<number> => ({
  key,
  parse: (raw) => (raw.trim() !== '' && Number.isFinite(Number(raw)) ? clamp(Number(raw)) : undefined),
})

/** A JSON object, keeping only the entries `keep` accepts. */
const jsonRecord = <V>(key: string, keep: (v: unknown) => v is V): Persisted<Record<string, V>> => ({
  key,
  parse: (raw) => {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => keep(v)))
  },
  serialize: JSON.stringify,
})

const isString = (v: unknown): v is string => typeof v === 'string'

/** The type of each `PaneView` field, for checking a stored one. */
const PANE_VIEW_FIELDS: Record<keyof PaneView, 'number' | 'string' | 'boolean' | 'strings'> = {
  expanded: 'strings', scroll: 'number', topLine: 'number', find: 'string', showIgnored: 'boolean',
  flat: 'boolean', collapsed: 'strings', openDiffs: 'strings', openCommits: 'strings',
}

function isPaneView(v: unknown): v is PaneView {
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([field, value]) => {
    const kind = PANE_VIEW_FIELDS[field as keyof PaneView] as string | undefined
    return kind === 'strings' ? Array.isArray(value) && value.every(isString) : typeof value === kind
  })
}

/** How many panes' view state is saved: the most recently changed. */
const MAX_PERSISTED_PANE_VIEWS = 200

function isChatDraft(v: unknown): v is ChatDraft {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const { text, sent } = v as { text?: unknown; sent?: unknown }
  return typeof text === 'string' && (sent === undefined || typeof sent === 'string')
    && (text !== '' || sent !== undefined)
}

/**
 * How a file pane shows its changes since the diff base: not at all, its
 * added lines tinted, removed lines too (read-only, between the editable
 * ones), or only the changed stretches with the rest folded away.
 */
export const FILE_DIFF_MODES = ['plain', 'added', 'inline', 'changes'] as const
export type FileDiffMode = typeof FILE_DIFF_MODES[number]

/** The store fields saved across reloads. */
const PERSISTED: { [K in keyof UiState]?: Persisted<UiState[K]> } = {
  // A restart keeps the workspace id, so its layout survives it.
  layouts: jsonRecord('yaac.layouts.v2', isPaneLayout),
  viewMode: oneOf('yaac.viewmode.v1', ['tiles', 'tabs']),
  pinnedUsageMetric: { key: 'yaac.pinnedusage.v1', parse: (raw) => raw || undefined, serialize: (v) => v },
  soundEnabled: flag('yaac.sound.v1'),
  homeOpen: flag('yaac.home.v1'),
  chatDrafts: {
    ...jsonRecord('yaac.chatdrafts.v1', isChatDraft),
    serialize: (drafts) => JSON.stringify(Object.fromEntries(Object.entries(drafts).filter(([, d]) =>
      d.text.length <= MAX_PERSISTED_DRAFT && (d.sent ?? '').length <= MAX_PERSISTED_DRAFT))),
  },
  newWorkspace: {
    key: 'yaac.newworkspace.v1',
    parse: (raw) => {
      const parsed: unknown = JSON.parse(raw)
      return isNewWorkspaceForm(parsed) ? parsed : undefined
    },
    serialize: (form) => (form === null || formTooLongToKeep(form) ? null : JSON.stringify(form)),
  },
  mobileScreen: oneOf('yaac.mobilescreen.v1', ['projects', 'workspaces', 'pane']),
  sidebarWidth: number('yaac.sidebarwidth.v1', clampSidebarWidth),
  stoppedExpanded: flag('yaac.stoppedexpanded.v1'),
  sidebarTab: oneOf('yaac.sidebartab.v1', SIDEBAR_TABS),
  editorFontSize: number('yaac.editorfontsize.v1', clampFontSize),
  filesFontSize: number('yaac.filesfontsize.v1', clampFontSize),
  fileDiffMode: oneOf('yaac.filediffmode.v1', FILE_DIFF_MODES),
  filePreview: flag('yaac.filepreview.v1'),
  chatFullWidth: flag('yaac.chatfullwidth.v1'),
  chatCondensed: flag('yaac.chatcondensed.v1'),
  paneView: {
    ...jsonRecord('yaac.paneview.v1', isPaneView),
    serialize: (views) => JSON.stringify(Object.fromEntries(Object.entries(views).slice(-MAX_PERSISTED_PANE_VIEWS))),
  },
  lastWorkspaceOf: jsonRecord('yaac.lastworkspace.v1', isString),
  lastProjectOf: jsonRecord('yaac.lastproject.v1', isString),
  // index.html reads this key before first paint, to avoid a theme flash.
  themePref: oneOf('yaac.theme.v1', ['system', 'light', 'dark']),
}

const persistedFields = Object.keys(PERSISTED) as (keyof UiState)[]

/** Every saved field that is present and valid. */
export function loadPersisted(): Partial<UiState> {
  const out: Record<string, unknown> = {}
  for (const field of persistedFields) {
    const p = PERSISTED[field] as Persisted<unknown>
    try {
      const raw = localStorage.getItem(p.key)
      const value = raw === null ? undefined : p.parse(raw)
      if (value !== undefined) out[field] = value
    } catch { /* storage blocked (privacy settings) or unparseable: keep the default */ }
  }
  return out
}

function savePersisted(field: keyof UiState, value: unknown): void {
  const p = PERSISTED[field] as Persisted<unknown>
  try {
    const raw = (p.serialize ?? String)(value)
    if (raw === null) localStorage.removeItem(p.key)
    else localStorage.setItem(p.key, raw)
  } catch { /* storage blocked or over quota: the value won't survive a reload */ }
}

/**
 * A workspace's layout. A workspace with none stored shows the single pane
 * `fallback`, or none without one.
 */
export function layoutOf(
  layouts: Record<string, PaneLayout>,
  workspaceId: string,
  fallback?: string,
): PaneLayout {
  return layouts[workspaceId] ?? (fallback !== undefined ? singleColumn(fallback) : [])
}

/**
 * Merge the snapshot's provisioning rows with optimistic ones, by
 * workspaceId (the snapshot wins), sorted by createdAt then id.
 */
export function mergeProvisioning(
  snapshot: ProvisioningWorkspaceEntry[],
  optimistic: ProvisioningWorkspaceEntry[],
): ProvisioningWorkspaceEntry[] {
  const byId = new Map<string, ProvisioningWorkspaceEntry>()
  for (const e of optimistic) byId.set(e.workspaceId, e)
  for (const e of snapshot) byId.set(e.workspaceId, e)
  return [...byId.values()].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.workspaceId.localeCompare(b.workspaceId),
  )
}

/**
 * View state of a pane, kept here so it survives the pane unmounting (the
 * explorer, Changes and Commits panes do when off-screen) and the page
 * reloading: expanded folders, scroll position, filter, and its toggles.
 */
export interface PaneView {
  expanded?: string[]
  /** Pixels scrolled down (`useSavedScroll`); in a file pane, its rendered
   *  markdown's. */
  scroll?: number
  /** In a file pane: the line at the top of its editor. Its scroll is kept
   *  as a line, since wrapped lines measure differently at another width. */
  topLine?: number
  find?: string
  showIgnored?: boolean
  /** In the Changes pane: one row per file with its full path, not a
   *  tree. Unset counts as flat. */
  flat?: boolean
  /** In the Changes pane, whose folders start open: the ones closed. */
  collapsed?: string[]
  /** In the Changes pane, where each file's diff starts folded under its
   *  row: the files whose diff is open. */
  openDiffs?: string[]
  /** In the Commits pane: the commits whose message is unfolded. */
  openCommits?: string[]
}

/** Which pane of which workspace a `paneView` entry belongs to. */
export function paneViewKey(workspaceId: string, pane: string): string {
  return `${workspaceId}|${pane}`
}

/**
 * Whether a session is waiting and `viewerId` (the caller, whoever's
 * workspace it is) hasn't viewed it since its agent last started a turn.
 * The server keeps `waitingSeenBy`, so every client of one user agrees.
 */
export function isSessionUnread(
  session: Pick<SessionEntry, 'status' | 'waitingSeenBy'>,
  viewerId: string | undefined,
): boolean {
  return session.status === 'waiting' && (viewerId === undefined || session.waitingSeenBy?.includes(viewerId) !== true)
}

/** Whether any of a workspace's sessions is unread (`isSessionUnread`). */
export function isUnreadWaiting(
  workspace: Pick<WorkspaceListEntry, 'sessions'>,
  viewerId: string | undefined,
): boolean {
  return workspace.sessions.some((s) => isSessionUnread(s, viewerId))
}

/**
 * Whether a stopped workspace died unexpectedly and `viewerId` (the caller,
 * whoever's workspace it is) hasn't seen it yet. Only the stale reaper sets
 * deathReason. `deathSeenBy` is stored on the server and empties when the
 * workspace dies again.
 */
export function isUnseenDeath(
  entry: Pick<StoppedWorkspaceEntry, 'deathReason' | 'deathSeenBy'>,
  viewerId: string | undefined,
): boolean {
  return !!entry.deathReason && (viewerId === undefined || !entry.deathSeenBy.includes(viewerId))
}

/** How many of a project's or group's deaths `viewerId` hasn't seen. */
export function unseenDeaths(
  counts: Pick<ProjectSummary, 'deaths' | 'deathsSeenBy'>,
  viewerId: string | undefined,
): number {
  return counts.deaths - (viewerId !== undefined ? counts.deathsSeenBy[viewerId] ?? 0 : 0)
}

/**
 * Per-project count of workspaces that need the user, for the rail's badge:
 * unread waiting ones, and asking ones whether viewed or not, since an ask
 * stays open until answered. Stopping workspaces (per the server or
 * `pendingDeleteIds`) don't count.
 */
export function unreadWaitingByProject(
  workspaces: Pick<WorkspaceListEntry, 'workspaceId' | 'projectId' | 'sessions' | 'stopping' | 'asking'>[],
  viewerId: string | undefined,
  pendingDeleteIds: string[] = [],
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const s of workspaces) {
    if (s.stopping || pendingDeleteIds.includes(s.workspaceId)) continue
    if (s.asking || isUnreadWaiting(s, viewerId)) {
      out[s.projectId] = (out[s.projectId] ?? 0) + 1
    }
  }
  return out
}

/**
 * What changes in the selection for it to name a project `viewer` is shown,
 * or null when it does already.
 *
 * An active project of another user's (a link, or a reload) switches to
 * viewing that user. One that is no id here may be a link naming the project
 * instead; else the selected workspace says which project it is in. Failing
 * all, it is the first project, without navigating into it on mobile, since
 * the user did not choose it. With no projects at all, the selection is
 * cleared and mobile goes back to the project list, where the welcome is.
 * `pending` names the projects being added, selectable before they are
 * listed.
 */
export function resolveActiveProject(
  { activeProjectId, selectedWorkspaceId }: Pick<UiState, 'activeProjectId' | 'selectedWorkspaceId'>,
  snapshot: Pick<ServerSnapshot, 'projects' | 'workspaces'>,
  viewer: string | undefined,
  pending: string[],
): Partial<Pick<UiState, 'activeProjectId' | 'selectedWorkspaceId' | 'selectedObject' | 'viewedUserId' | 'mobileScreen'>> | null {
  const active = snapshot.projects.find((p) => p.id === activeProjectId)
  if (active !== undefined) return active.owner === viewer ? null : { viewedUserId: active.owner }
  if (activeProjectId !== null && pending.includes(activeProjectId)) return null
  const projects = snapshot.projects.filter((p) => p.owner === viewer)
  if (projects.length === 0) {
    return activeProjectId === null ? null : { activeProjectId: null, selectedWorkspaceId: null, mobileScreen: 'projects' }
  }
  const holder = snapshot.workspaces.find((w) => w.workspaceId === selectedWorkspaceId)?.projectId
  const found = projects.find((p) => p.name === activeProjectId) ?? projects.find((p) => p.id === holder)
  return found !== undefined
    ? { activeProjectId: found.id }
    : { activeProjectId: projects[0].id, selectedWorkspaceId: null, selectedObject: null }
}

/**
 * The workspace to select when the selection is left empty without the user
 * choosing it, or null to leave it empty. This covers two cases:
 *   1. the active project changed, and
 *   2. the selected workspace vanished (stopped from the CLI, reaped).
 * A selection the pane shows as a stopped workspace (`stopped`) has not
 * vanished. Both select the top row, except:
 *   - a create that claimed a prewarmed spare (`claims`) follows the spare's
 *     id once it is listed. This comes before the stopped check: a create's
 *     id is never a stopped workspace, but the pane looks it up as one once
 *     its row goes, and waiting on that lookup would leave the pane empty;
 *   - a selection whose provision is still in flight (`inFlight`) waits,
 *     since a snapshot can briefly miss both its row and its workspace.
 *
 * A project switched into reopens the workspace last open in it
 * (`remembered`) while that is still one of its rows.
 *
 * Null on a first load with nothing saved, and after a deselect.
 */
export function resolveVacantSelection(args: {
  /** The active project as of the previous render; null before there was one. */
  previousProjectId: string | null
  activeProjectId: string | null
  selectedWorkspaceId: string | null
  /** The sidebar's selectable rows in display order (`sidebarRowIds`). */
  rowIds: string[]
  /** The selection is a stopped workspace, or one still being looked up. */
  stopped?: boolean
  claims: Record<string, string>
  inFlight: string[]
  /** The workspace last open in the active project (`lastWorkspaceOf`). */
  remembered?: string
}): string | null {
  const { previousProjectId, activeProjectId, selectedWorkspaceId, rowIds, claims, inFlight, remembered } = args
  if (!activeProjectId) return null
  if (selectedWorkspaceId && rowIds.includes(selectedWorkspaceId)) return null
  const switchedProject = previousProjectId !== null && previousProjectId !== activeProjectId
  if (selectedWorkspaceId === null) {
    if (!switchedProject) return null
    return remembered !== undefined && rowIds.includes(remembered) ? remembered : rowIds[0] ?? null
  }
  if (!switchedProject) {
    const claimed = claims[selectedWorkspaceId]
    if (claimed !== undefined) return rowIds.includes(claimed) ? claimed : null
  }
  if (args.stopped === true) return null
  if (!switchedProject && inFlight.includes(selectedWorkspaceId)) return null
  return rowIds[0] ?? null
}

/** Pages of the settings modal's Project group, for the project it picks. */
export type ProjectPage = 'general' | 'env' | 'network' | 'storage' | 'images'

/** Sections of the settings modal (left-nav entries): the Account group's,
 *  then one per project page. */
export type SettingsSection =
  | 'general' | 'shortcuts' | 'credentials' | 'repos' | 'skills' | 'userDockerfile' | 'users'
  | `project-${ProjectPage}`

/** Which add-project form is open: clone a remote, or create a project
 *  whose remote yaac hosts. */
export type AddProjectForm = { remoteUrl: string } | { name: string }

/**
 * A project add or remove, shown in the rail and in place of the sidebar
 * and pane while it runs. Adds are the server's (the snapshot's
 * `projectAdds`, merged by `mergeProjectOps`), so they outlive a reload;
 * the op this tab keeps for its own add stands in until the snapshot lists
 * it. Removes are only this tab's. A tab's op lasts until the snapshot
 * agrees (`settleProjectOps`), so the rail never flickers between the
 * request finishing and the snapshot listing the change.
 */
export interface ProjectOp {
  /** The project's id; for an add, the one the tab picked for it.
   *  Selectable as `activeProjectId`. */
  id: string
  kind: 'add' | 'remove'
  name: string
  /** Empty for a project whose remote yaac hosts. */
  remoteUrl: string
  /** An add that creates a hosted project rather than cloning one. */
  hosted?: boolean
  /** How far an add's clone has got. */
  progress?: GitProgress
  /** Set once a remove's request has succeeded. */
  done?: true
  error?: string
  /** The failure's code, such as `PUSH_REFUSED`, which offers a fork or
   *  read-only add. */
  errorCode?: string
  /** The credential an add cloned with, to send it again. */
  gitCredentialId?: string
}

/** The host key an SSH add trusted, kept for the user to compare against
 *  what the host publishes. */
export interface TrustedHostKey {
  projectName: string
  entry: string
}

/** Client-side UI state, and the server snapshot it is reconciled against. */
interface UiState {
  /** The server's last snapshot (every user's); undefined until the first
   *  frame arrives over `/events`. Read it through `useSnapshot`. */
  snapshot: ServerSnapshot | undefined
  /** The user whose projects the rail and sidebar show, picked in the user
   *  switcher or by opening a link into their project; null is the caller
   *  (see #lib/viewer). */
  viewedUserId: string | null
  /** Switch to another user's projects (null: the caller's), opening
   *  `projectId` (see UserSwitcher). */
  viewUser: (userId: string | null, projectId: string | null) => void
  /** Project whose workspaces the sidebar is scoped to (rail selection). */
  activeProjectId: string | null
  /** Workspace shown in the main pane. */
  selectedWorkspaceId: string | null
  /** The routine, named workflow or site shown in the main pane instead,
   *  while no workspace is selected. Anything that selects a workspace or
   *  opens the new-workspace pane clears it. */
  selectedObject: SelectedObject | null
  /** Show a routine's, workflow's or site's pane, with the sidebar on the
   *  tab that lists it. */
  openObject: (projectId: string, object: SelectedObject) => void
  /** The workspace last open in each project, which switching back to the
   *  project reopens (`resolveVacantSelection`). */
  lastWorkspaceOf: Record<string, string>
  /** Each user's last open project, keyed by owner id, which the user
   *  switcher reopens. */
  lastProjectOf: Record<string, string>
  /** Bumped when a workspace is selected or opened; the view then focuses
   *  its primary pane. */
  focusNonce: number
  /** Per-workspace counter; bumping one remounts and reattaches that
   *  workspace's terminals (e.g. after a restart). */
  terminalNonces: Record<string, number>
  /** How many times a terminal or chat has shown its first content, which
   *  paces the background attaches (`useEagerCount`). */
  settledPanes: number
  paneSettled: () => void
  /** Per-workspace pane layout. A missing key means the default single
   *  column (see `layoutOf`). */
  layouts: Record<string, PaneLayout>
  /** Open or focus the preview pane of one forwarded port. */
  openPreview: (workspaceId: string, containerPort: number) => void
  /** Open or focus a workspace's Changes pane, its filter cleared and
   *  focused, so what it totals is every change (as the status bar does). */
  openChanges: (workspaceId: string) => void
  /** Open or focus a Changes pane on a range (`changesTarget`). */
  openRange: (workspaceId: string, range: ChangesRange) => void
  /** Point a range's Changes pane at another range, in place; if that one
   *  is open already, close this one and focus it. */
  retargetRange: (workspaceId: string, from: string, to: string) => void
  openCommits: (workspaceId: string) => void
  /** Open or focus a workspace's file explorer. */
  openFiles: (workspaceId: string) => void
  /** Open or focus a workspace's History pane. */
  openHistory: (workspaceId: string) => void
  /** Open or focus one step's pane (docs/workspace-steps.md). */
  openStep: (workspaceId: string, name: string) => void
  /** Open or focus one file's editor pane (see `placeFile`), with the
   *  cursor on `line` when given. */
  openFile: (workspaceId: string, path: string, line?: number) => void
  /** The line an `openFile` asked for, by `fileKey`, until that file's
   *  editor has its text and moves the cursor there. `focus` is what had
   *  focus at the click: the editor takes focus only if it still does, so a
   *  file that loads late never takes keystrokes meant for somewhere else. */
  revealLine: { key: string; line: number; focus: Element | null } | null
  /** Open files with unsaved text, by `fileKey`. Drives the tab's dirty dot
   *  and the page's unload warning. */
  dirtyFiles: Record<string, true>
  setFileDirty: (workspaceId: string, path: string, dirty: boolean) => void
  /** After a file or folder rename, move its open panes (and those under
   *  it) and their dirty marks to the new path. */
  renameFiles: (workspaceId: string, from: string, to: string) => void
  /** Close the editor panes of these files. */
  closeFiles: (workspaceId: string, paths: string[]) => void
  /** Whether the workspace sidebar is shown (desktop only). */
  sidebarOpen: boolean
  /** The sidebar's width in px, set by its drag handle (desktop only).
   *  Saved and clamped. */
  sidebarWidth: number
  setSidebarWidth: (px: number) => void
  /** Which mobile screen is showing. Saved. */
  mobileScreen: MobileScreen
  /** Move to a mobile screen directly. Back buttons use `goBackScreen`
   *  instead, to keep browser history in step. */
  setMobileScreen: (screen: MobileScreen) => void
  /** Light/dark preference (see #lib/theme). */
  themePref: ThemePref
  setThemePref: (pref: ThemePref) => void
  /** Whether the attention chime plays when a workspace flips to waiting. */
  soundEnabled: boolean
  setSoundEnabled: (enabled: boolean) => void
  /** Editor font size in px for all file panes. Saved and clamped. */
  editorFontSize: number
  setEditorFontSize: (px: number) => void
  /** Text size in px for the explorer and Changes pane. Saved and clamped. */
  filesFontSize: number
  setFilesFontSize: (px: number) => void
  /** How file panes show their changes. Saved. */
  fileDiffMode: FileDiffMode
  setFileDiffMode: (mode: FileDiffMode) => void
  /** Whether file panes show a markdown or HTML file rendered rather than
   *  as text. Saved; off by default. */
  filePreview: boolean
  setFilePreview: (on: boolean) => void
  /** Whether chat panes span the full pane width instead of a centered
   *  column. Saved; off by default. */
  chatFullWidth: boolean
  setChatFullWidth: (full: boolean) => void
  /** Whether chat panes fold away the steps between the user's prompts
   *  (`condense` in AcpTranscript). Saved; on by default. */
  chatCondensed: boolean
  setChatCondensed: (condensed: boolean) => void
  /** Tiles or tabs. Saved; small screens default to tabs. */
  viewMode: ViewMode
  /** Plan-usage metric pinned to the sidebar pill (a UsageBadge
   *  `metricKey`); null shows the tightest limit. Saved. */
  pinnedUsageMetric: string | null
  setPinnedUsageMetric: (key: string | null) => void
  /** Per-workspace active pane: the visible tab in tabs mode, the
   *  last-focused pane in tiles mode. Cycle shortcuts start from it. */
  activeTabs: Record<string, string>
  /** View state of panes that unmount off-screen, by `paneViewKey`. */
  paneView: Record<string, PaneView>
  /** Merge into a pane's view state. */
  setPaneView: (key: string, patch: PaneView) => void
  /** Unsent chat messages, by `chatDraftKey`. Kept here rather than in
   *  WorkspaceChat so a draft outlives its pane, and saved so it survives a
   *  reload. */
  chatDrafts: Record<string, ChatDraft>
  /** Set (or, with '', clear) a conversation's draft. Also drops any `sent`
   *  marker, since the text no longer matches what was sent. */
  setChatDraft: (workspaceId: string, conversationId: string, text: string) => void
  /** Record the text just sent, or clear it (undefined) once the server
   *  echoes it. */
  setChatSent: (workspaceId: string, conversationId: string, sent: string | undefined) => void
  /** Drop drafts of workspaces the snapshot no longer lists. Drafts of
   *  inactive sessions are kept, since a session can come back. */
  syncChatDrafts: (workspaceIds: string[]) => void
  /** One-time request to focus the filter of the explorer or the Changes
   *  pane (its target), from their shortcuts. The pane clears it once
   *  handled. */
  findPending: string | null
  setFindPending: (target: string | null) => void
  /** Optimistic provisioning rows, shown until a snapshot lists the id, or
   *  the prewarmed spare it claimed (`receiveSnapshot`, `recordClaim`). */
  optimisticProvisioning: ProvisioningWorkspaceEntry[]
  /** Create id → the prewarmed spare it claimed, from the snapshot row
   *  (`claimedId`) or the create's result. Lets the selection follow the
   *  create (`resolveVacantSelection`). */
  claims: Record<string, string>
  recordClaim: (workspaceId: string, claimedId: string) => void
  /** Drop a claim once followed or no longer valid. */
  forgetClaim: (workspaceId: string) => void
  /** Provisions started by this tab whose request hasn't finished. */
  inFlightProvisions: string[]
  setProvisionInFlight: (workspaceId: string, inFlight: boolean) => void
  /** Workspaces whose stop was confirmed, shown as stopping until the
   *  snapshot drops them. */
  pendingDeleteIds: string[]
  /** Just-stopped workspaces, shown in the stopped list until the server's
   *  list includes them. */
  optimisticStopped: StoppedWorkspaceEntry[]
  /** Shortcut bindings (command id → chord): the defaults until the saved
   *  overrides load. */
  bindings: BindingMap
  /** Replace the whole binding map, e.g. with the saved overrides. */
  setBindings: (bindings: BindingMap) => void
  /** Rebind a single command. */
  setBinding: (id: ShortcutId, chord: Chord) => void
  /** Restore every command to its factory default. */
  resetBindings: () => void
  /** True while settings is recording a chord, so shortcuts don't fire. */
  recordingShortcut: boolean
  setRecordingShortcut: (recording: boolean) => void
  /** Whether the settings modal is open. Kept here so any component can
   *  open settings onto a section. */
  settingsOpen: boolean
  /** Section the settings modal shows; kept across open and close. */
  settingsSection: SettingsSection
  /** Tool whose sign-in form the credentials section expands, when opened
   *  from a "Sign in" button. Cleared on close. */
  settingsFocusTool: AgentTool | null
  /** Repo whose row the repos section scrolls to with its credential
   *  picker open, when opened from "Add git authentication". Cleared on
   *  close. */
  settingsFocusRepo: string | null
  /** Project the project-scoped sections (the Project pages, Skills) show,
   *  one pick shared by all; null follows the active project. Cleared on
   *  close. */
  settingsProjectId: string | null
  setSettingsProjectId: (projectId: string) => void
  /** Open settings, optionally onto a section, tool or repo. Without args
   *  it reopens the last section. */
  openSettings: (section?: SettingsSection, focusTool?: AgentTool, focusRepo?: string) => void
  closeSettings: () => void
  setSettingsSection: (section: SettingsSection) => void
  /** The image build whose page is open over the app (`BuildPage`), or
   *  null. It is the URL's `?build=` param, so a link opens it. */
  buildPageId: string | null
  openBuild: (buildId: string | null) => void
  /** The new-workspace pane's form, shown while no workspace is selected.
   *  Saved. Null shows a blank one. */
  newWorkspace: NewWorkspaceForm | null
  setNewWorkspace: (form: NewWorkspaceForm | null) => void
  /** Show the new-workspace pane for a project, focused. A blank open keeps
   *  a plain create form already there for that project, switched to its
   *  Agent tab, but leaves a queued edit or a reopened draft; any other open
   *  replaces the form. */
  openNewWorkspace: (opts: NewWorkspaceOpts) => void
  /** A navigation held while the user decides whether to save the pane's
   *  typed prompt as a draft. `leave` drops the form and goes on. */
  leaving: { draft: PendingDraft; leave: () => void } | null
  stayOnNewWorkspace: () => void
  /** Run a navigation away from what the pane shows (see `navigate`). */
  navigate: (go: () => void) => void
  /** What a create from the new-workspace pane still has to show once its
   *  workspace is up, by workspace id. In memory only. */
  launches: Record<string, Launch>
  setLaunch: (workspaceId: string, launch: Launch) => void
  /** Drop one part of a launch once it has been shown. */
  endLaunch: (workspaceId: string, part: keyof Launch) => void
  /** The add-project dialog when open: the clone form with the remote to
   *  prefill, or the new-project form with the name to prefill. Mounted once
   *  in App. */
  addProjectForm: AddProjectForm | null
  setAddProjectForm: (form: AddProjectForm | null) => void
  /** Per workspace with several checkouts, the path of the one its git
   *  views (status bar, Changes, Commits) show (`useCheckout`). */
  checkoutPicks: Record<string, string>
  pickCheckout: (workspaceId: string, path: string) => void
  /** Host keys from finished SSH adds. The dialog shows them once no form is
   *  open, so a key never replaces a form being filled in. */
  trustedHostKeys: TrustedHostKey[]
  pushTrustedHostKey: (key: TrustedHostKey) => void
  clearTrustedHostKeys: () => void
  /** Per repo id, the upstream GitHub said an add's remote is a fork of,
   *  offered on the repo's rows until set or dismissed (docs/repo-forks.md
   *  "Remote forks"). */
  upstreamSuggestions: Record<string, string>
  suggestUpstream: (repoId: string, url: string | null) => void
  projectOps: ProjectOp[]
  /** Add an op, or replace the one with its id. */
  putProjectOp: (op: ProjectOp) => void
  patchProjectOp: (id: string, patch: Partial<ProjectOp>) => void
  dropProjectOp: (id: string) => void
  /** Drop the ops the snapshot's project list now reflects: an add whose
   *  project is listed, and a finished remove whose project is not. A
   *  finished remove being viewed clears the selection. */
  settleProjectOps: (projectIds: string[]) => void
  /** A queued entry just created or moved from the new-workspace pane, and its
   *  new parent. The sidebar expands its set once the snapshot shows it
   *  there, then clears this. */
  revealQueued: { id: string; parent: string } | null
  setRevealQueued: (reveal: { id: string; parent: string } | null) => void
  /** Whether the sidebar's Stopped section is expanded. Saved. */
  stoppedExpanded: boolean
  setStoppedExpanded: (expanded: boolean) => void
  /** Which list the project sidebar shows. Saved. */
  sidebarTab: SidebarTab
  setSidebarTab: (tab: SidebarTab) => void
  /** Groups whose stopped members are shown as ghost rows ("Show stopped
   *  workspaces"). While such a group is on screen and expanded, its
   *  stopped members are left out of the Stopped section. */
  stoppedShownGroups: string[]
  setGroupShowsStopped: (groupId: string, shown: boolean) => void
  /** Groups the user collapsed; groups start expanded. */
  collapsedGroups: string[]
  setGroupCollapsed: (groupId: string, collapsed: boolean) => void
  /** Workspaces whose session rows the user folded away; they start shown. */
  collapsedWorkspaces: string[]
  setWorkspaceCollapsed: (workspaceId: string, collapsed: boolean) => void
  /** Add an optimistic provisioning row (deduplicated by id). */
  addOptimisticProvisioning: (entry: ProvisioningWorkspaceEntry) => void
  /** Update an optimistic row's message or error, if it exists. */
  updateOptimisticProvisioning: (
    workspaceId: string,
    patch: { message?: string; error?: string; errorCode?: ErrorCode },
  ) => void
  /** Drop an optimistic row, e.g. on dismiss. */
  removeOptimisticProvisioning: (workspaceId: string) => void
  /**
   * Store a snapshot from the server and fold it into the optimistic state:
   * stop tracking stops of workspaces it no longer lists, drop optimistic
   * provisioning rows it now has (as a workspace, its own row, or the spare
   * it claimed), and record or forget prewarm claims (`claims`): a claim is
   * forgotten when its create failed or listed under its own id. Unchanged
   * parts of the snapshot keep their identity, so memos over them hold.
   */
  receiveSnapshot: (snapshot: ServerSnapshot) => void
  setActiveProject: (projectId: string | null) => void
  /** Home: the project cards in the pane and every project's sessions in
   *  the sidebar. A project tile, or anything that opens a project's own pane
   *  (an object, the new-workspace form, a jump to a workspace), leaves it;
   *  picking a session from the sidebar keeps it. */
  homeOpen: boolean
  /** Open Home with no session selected. */
  openHome: () => void
  /** Open a session picked on Home: its project becomes active, Home stays. */
  selectHomeWorkspace: (projectId: string, workspaceId: string) => void
  /** Whether the command palette is showing. */
  paletteOpen: boolean
  setPaletteOpen: (open: boolean) => void
  /** The user picked a workspace; on mobile this moves to the pane screen. */
  selectWorkspace: (id: string | null) => void
  /** Like `selectWorkspace`, for when the app picks a workspace itself (see
   *  resolveVacantSelection, successorRow). Leaves the mobile screen alone. */
  autoSelectWorkspace: (id: string) => void
  /** Jump to a specific workspace, switching the active project to match. */
  openWorkspace: (projectId: string, workspaceId: string) => void
  reconnectTerminal: (workspaceId: string) => void
  /** Replace a workspace's layout (see #lib/layout). */
  setWorkspaceLayout: (workspaceId: string, layout: PaneLayout) => void
  toggleSidebar: () => void
  setViewMode: (mode: ViewMode) => void
  /** Record a workspace's active pane without moving focus, for focus the
   *  DOM already moved (a click into a pane). */
  setActiveTab: (workspaceId: string, target: string) => void
  /** Make a pane active and focus it, for tab clicks and shortcuts. */
  focusTerminal: (workspaceId: string, target: string) => void
  /** Mark a workspace as stopping, optimistically. A workspace the last
   *  snapshot no longer lists (it died while the stop was being confirmed)
   *  is not marked, since no later snapshot would clear it. */
  beginDelete: (workspaceId: string) => void
  /** Clear the stopping mark, when the stop fails. */
  endDelete: (workspaceId: string) => void
  /** Optimistically add a just-stopped workspace to the stopped list. */
  addOptimisticStopped: (entry: StoppedWorkspaceEntry) => void
  /** Drop an optimistic stopped entry, once the server's list has it or on
   *  restart. */
  removeOptimisticStopped: (workspaceId: string) => void
  /** Show a session as read by `userId` in the held snapshot, ahead of the
   *  server recording it (`/workspace/mark-waiting-seen`). */
  markWaitingSeen: (sessionId: string, userId: string) => void
  /** Drop a closed session from the held snapshot, ahead of the server's
   *  next one, so its pane does not come back meanwhile. */
  dropSession: (sessionId: string) => void
}

/** Open a special pane as its own column (if not already open) and focus it. */
function openSpecialPane(s: UiState, workspaceId: string, target: string): Partial<UiState> {
  const added = addColumn(layoutOf(s.layouts, workspaceId), target)
  return {
    layouts: { ...s.layouts, [workspaceId]: withActive(added, target) },
    activeTabs: { ...s.activeTabs, [workspaceId]: target },
    focusNonce: s.focusNonce + 1,
  }
}

const initialSelection = loadSelection()

/** `list` with `id` added (`on`) or removed, unchanged if already so. */
function toggled(list: string[], id: string, on: boolean): string[] {
  if (list.includes(id) === on) return list
  return on ? [...list, id] : list.filter((x) => x !== id)
}

/** Reads the new-workspace pane's typed prompt as a draft to save, or null
 *  if leaving would lose nothing. Set by the mounted pane. */
let unsentNewWorkspace: () => PendingDraft | null = () => null

/** Register the pane's `unsentNewWorkspace`; returns the unregister. */
export function guardNewWorkspace(read: () => PendingDraft | null): () => void {
  unsentNewWorkspace = read
  return () => {
    if (unsentNewWorkspace === read) unsentNewWorkspace = () => null
  }
}

/** A pane a create asked to open once its workspace is up. */
export type LaunchPane = 'shell' | 'files' | 'changes' | 'commits'

/**
 * What a create still has to show once its workspace is listed: the pane
 * the create was started from the bar to open.
 */
export interface Launch {
  pane?: LaunchPane
}

/** Move launches to the spares their creates claimed, so the workspace
 *  under the spare's id finds its own. */
function followClaims(launches: Record<string, Launch>, claims: Record<string, string>): Record<string, Launch> {
  const moved = Object.entries(claims).filter(([from]) => from in launches)
  if (moved.length === 0) return launches
  const next = { ...launches }
  for (const [from, to] of moved) {
    next[to] = next[from]
    delete next[from]
  }
  return next
}

/**
 * Leaving the new-workspace pane (it shows while nothing is selected) drops
 * its form, but a typed prompt is first offered as a draft: the navigation
 * waits in `leaving` until the user answers.
 */
function navigate(go: () => void): void {
  const s = useUiStore.getState()
  if (s.selectedWorkspaceId !== null || s.newWorkspace === null) {
    go()
    return
  }
  const draft = unsentNewWorkspace()
  const leave = (): void => {
    useUiStore.setState({ newWorkspace: null, leaving: null })
    go()
  }
  if (draft === null) leave()
  else useUiStore.setState({ leaving: { draft, leave } })
}

/** A sidebar object with a pane of its own (`selectedObject`). */
export interface SelectedObject {
  kind: 'routine' | 'workflow' | 'site'
  /** A routine's or workflow's id, or a site's name (unique in its
   *  project, and all a create answers); '' for a workflow or site not
   *  made yet, whose pane is its form. */
  id: string
  /** Open on its editor. */
  edit?: true
}

export const useUiStore = create<UiState>((set, get) => ({
  snapshot: undefined,
  viewedUserId: null,
  viewUser: (userId, projectId) => navigate(() => set({
    viewedUserId: userId, activeProjectId: projectId, selectedWorkspaceId: null, selectedObject: null,
  })),
  activeProjectId: initialSelection.projectId,
  selectedWorkspaceId: initialSelection.workspaceId,
  selectedObject: null,
  openObject: (projectId, object) => navigate(() => set((s) => ({
    homeOpen: false,
    activeProjectId: projectId,
    selectedWorkspaceId: null,
    selectedObject: object,
    newWorkspace: null,
    focusNonce: s.focusNonce + 1,
    mobileScreen: 'pane',
    sidebarTab: object.kind === 'site' ? 'site' : 'workflow',
  }))),
  lastWorkspaceOf: {},
  lastProjectOf: {},
  focusNonce: 0,
  terminalNonces: {},
  settledPanes: 0,
  layouts: {},
  sidebarOpen: true,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  mobileScreen: defaultMobileScreen(),
  setMobileScreen: (screen) => set((s) => (s.mobileScreen === screen ? s : { mobileScreen: screen })),
  themePref: 'system',
  soundEnabled: true,
  editorFontSize: DEFAULT_FONT_SIZE,
  filesFontSize: DEFAULT_FONT_SIZE,
  fileDiffMode: 'plain',
  filePreview: false,
  chatFullWidth: false,
  chatCondensed: true,
  viewMode: defaultViewMode(),
  pinnedUsageMetric: null,
  chatDrafts: {},
  newWorkspace: null,
  stoppedExpanded: false,
  sidebarTab: 'workspace',
  paneView: {},
  // Every saved field's default goes above this line, so a loaded value wins.
  ...loadPersisted(),
  // A native shell's theme is the same whichever server it shows.
  ...(windowApi()?.theme !== undefined ? { themePref: windowApi()?.theme } : {}),
  activeTabs: {},
  findPending: null,
  dirtyFiles: {},
  optimisticProvisioning: [],
  pendingDeleteIds: [],
  optimisticStopped: [],
  bindings: DEFAULT_BINDINGS,
  setBindings: (bindings) => set({ bindings }),
  setBinding: (id, chord) => set((s) => ({ bindings: { ...s.bindings, [id]: chord } })),
  resetBindings: () => set({ bindings: DEFAULT_BINDINGS }),
  recordingShortcut: false,
  setRecordingShortcut: (recording) => set({ recordingShortcut: recording }),
  settingsOpen: false,
  settingsSection: 'general',
  settingsFocusTool: null,
  settingsFocusRepo: null,
  settingsProjectId: null,
  setSettingsProjectId: (projectId) => set({ settingsProjectId: projectId }),
  openSettings: (section, focusTool, focusRepo) => set((s) => ({
    settingsOpen: true,
    settingsSection: section ?? s.settingsSection,
    settingsFocusTool: focusTool ?? null,
    settingsFocusRepo: focusRepo ?? null,
  })),
  closeSettings: () => set({
    settingsOpen: false, settingsFocusTool: null, settingsFocusRepo: null, settingsProjectId: null,
  }),
  setSettingsSection: (section) => set({ settingsSection: section }),
  buildPageId: new URLSearchParams(window.location.search).get('build'),
  openBuild: (buildId) => {
    set({ buildPageId: buildId })
    const url = new URL(window.location.href)
    if (buildId === null) url.searchParams.delete('build')
    else url.searchParams.set('build', buildId)
    try {
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
    } catch { /* Safari throws past 100 replaceState calls in 30s */ }
  },
  setNewWorkspace: (newWorkspace) => set({ newWorkspace }),
  openNewWorkspace: (opts) => {
    const show = (form: NewWorkspaceForm | null): void => set((s) => ({
      homeOpen: false,
      activeProjectId: opts.projectId,
      selectedWorkspaceId: null,
      selectedObject: null,
      newWorkspace: form,
      focusNonce: s.focusNonce + 1,
      mobileScreen: 'pane',
    }))
    const kept = get().newWorkspace
    const blank = opts.parent === undefined && opts.draftId === undefined && opts.editId === undefined
      && opts.routineId === undefined && opts.inWorkspace === undefined && opts.kind === undefined
      && opts.workflow === undefined
    if (blank && kept?.projectId === opts.projectId && kept.editId === undefined && kept.draftId === undefined
      && kept.editRoutineId === undefined) {
      const { kind: _kind, ...agent } = kept
      show(agent)
    }
    else navigate(() => show(blank ? null : seedNewWorkspace(opts, get().snapshot)))
  },
  leaving: null,
  stayOnNewWorkspace: () => set({ leaving: null }),
  navigate,
  launches: {},
  setLaunch: (workspaceId, launch) => set((s) => ({ launches: { ...s.launches, [workspaceId]: launch } })),
  endLaunch: (workspaceId, part) => set((s) => {
    const cur = s.launches[workspaceId]
    if (cur?.[part] === undefined) return s
    const { [part]: _, ...rest } = cur
    const { [workspaceId]: __, ...others } = s.launches
    return { launches: Object.keys(rest).length === 0 ? others : { ...others, [workspaceId]: rest } }
  }),
  addProjectForm: null,
  setAddProjectForm: (addProjectForm) => set({ addProjectForm }),
  checkoutPicks: {},
  pickCheckout: (workspaceId, path) => set((s) => ({ checkoutPicks: { ...s.checkoutPicks, [workspaceId]: path } })),
  trustedHostKeys: [],
  pushTrustedHostKey: (key) => set((s) => ({ trustedHostKeys: [...s.trustedHostKeys, key] })),
  clearTrustedHostKeys: () => set({ trustedHostKeys: [] }),
  upstreamSuggestions: {},
  suggestUpstream: (repoId, url) => set((s) => {
    const { [repoId]: _, ...rest } = s.upstreamSuggestions
    return { upstreamSuggestions: url === null ? rest : { ...rest, [repoId]: url } }
  }),
  projectOps: [],
  putProjectOp: (op) => set((s) => ({ projectOps: [...s.projectOps.filter((o) => o.id !== op.id), op] })),
  patchProjectOp: (id, patch) => set((s) => ({
    projectOps: s.projectOps.map((o) => (o.id === id ? { ...o, ...patch } : o)),
  })),
  dropProjectOp: (id) => set((s) => ({ projectOps: s.projectOps.filter((o) => o.id !== id) })),
  settleProjectOps: (projectIds) => set((s) => {
    const settled = s.projectOps.filter((o) => (o.kind === 'add'
      ? projectIds.includes(o.id)
      : o.done === true && !projectIds.includes(o.id)))
    if (settled.length === 0) return s
    const viewedRemove = settled.some((o) => o.kind === 'remove' && o.id === s.activeProjectId)
    return {
      projectOps: s.projectOps.filter((o) => !settled.includes(o)),
      ...(viewedRemove && { activeProjectId: null, selectedWorkspaceId: null, mobileScreen: 'projects' as const }),
    }
  }),
  revealQueued: null,
  setRevealQueued: (reveal) => set({ revealQueued: reveal }),
  setStoppedExpanded: (stoppedExpanded) => set({ stoppedExpanded }),
  setSidebarTab: (sidebarTab) => set((s) => (s.sidebarTab === sidebarTab ? s : { sidebarTab })),
  stoppedShownGroups: [],
  setGroupShowsStopped: (groupId, shown) => set((s) => ({
    stoppedShownGroups: toggled(s.stoppedShownGroups, groupId, shown),
  })),
  collapsedGroups: [],
  setGroupCollapsed: (groupId, collapsed) => set((s) => ({
    collapsedGroups: toggled(s.collapsedGroups, groupId, collapsed),
  })),
  collapsedWorkspaces: [],
  setWorkspaceCollapsed: (workspaceId, collapsed) => set((s) => ({
    collapsedWorkspaces: toggled(s.collapsedWorkspaces, workspaceId, collapsed),
  })),

  addOptimisticProvisioning: (entry) => set((s) => (
    s.optimisticProvisioning.some((e) => e.workspaceId === entry.workspaceId)
      ? s
      : { optimisticProvisioning: [...s.optimisticProvisioning, entry] }
  )),
  updateOptimisticProvisioning: (workspaceId, patch) => set((s) => (
    s.optimisticProvisioning.some((e) => e.workspaceId === workspaceId)
      ? {
          optimisticProvisioning: s.optimisticProvisioning.map((e) =>
            e.workspaceId === workspaceId ? { ...e, ...patch } : e),
        }
      : s
  )),
  removeOptimisticProvisioning: (workspaceId) => set((s) => (
    s.optimisticProvisioning.some((e) => e.workspaceId === workspaceId)
      ? { optimisticProvisioning: s.optimisticProvisioning.filter((e) => e.workspaceId !== workspaceId) }
      : s
  )),
  receiveSnapshot: (snapshot) => set((s) => {
    const live = new Set(snapshot.workspaces.map((w) => w.workspaceId))
    const known = new Set([...live, ...snapshot.provisioning.map((p) => p.workspaceId)])
    const claims = { ...s.claims }
    for (const p of snapshot.provisioning) {
      if (p.error !== undefined) delete claims[p.workspaceId]
      else if (p.claimedId) claims[p.workspaceId] = p.claimedId
    }
    for (const id of live) delete claims[id]
    const pendingDeleteIds = s.pendingDeleteIds.filter((id) => live.has(id))
    const optimisticProvisioning = s.optimisticProvisioning.filter((e) => {
      const claimed = claims[e.workspaceId]
      return !known.has(e.workspaceId) && (claimed === undefined || !live.has(claimed))
    })
    const sameClaims = Object.keys(claims).length === Object.keys(s.claims).length
      && Object.entries(claims).every(([k, v]) => s.claims[k] === v)
    const launches = followClaims(s.launches, claims)
    return {
      snapshot: replaceEqualDeep(s.snapshot, snapshot),
      ...(sameClaims ? {} : { claims }),
      ...(launches === s.launches ? {} : { launches }),
      ...(pendingDeleteIds.length === s.pendingDeleteIds.length ? {} : { pendingDeleteIds }),
      ...(optimisticProvisioning.length === s.optimisticProvisioning.length ? {} : { optimisticProvisioning }),
    }
  }),
  claims: {},
  forgetClaim: (workspaceId) => set((s) => {
    if (!(workspaceId in s.claims)) return s
    const { [workspaceId]: _, ...claims } = s.claims
    return { claims }
  }),
  inFlightProvisions: [],
  setProvisionInFlight: (workspaceId, inFlight) => set((s) => (
    s.inFlightProvisions.includes(workspaceId) === inFlight
      ? s
      : {
          inFlightProvisions: inFlight
            ? [...s.inFlightProvisions, workspaceId]
            : s.inFlightProvisions.filter((id) => id !== workspaceId),
        }
  )),
  recordClaim: (workspaceId, claimedId) => set((s) => {
    if (s.claims[workspaceId] === claimedId) return s
    const listed = s.snapshot?.workspaces.some((w) => w.workspaceId === claimedId) === true
    const claims = { ...s.claims, [workspaceId]: claimedId }
    return {
      claims,
      launches: followClaims(s.launches, claims),
      ...(listed ? { optimisticProvisioning: s.optimisticProvisioning.filter((e) => e.workspaceId !== workspaceId) } : {}),
    }
  }),
  // Switching projects clears the selection. On mobile it shows the
  // project's workspace list, or the project list when cleared.
  homeOpen: false,
  openHome: () => navigate(() => set({
    homeOpen: true,
    selectedWorkspaceId: null,
    selectedObject: null,
    newWorkspace: null,
    mobileScreen: 'workspaces',
  })),
  selectHomeWorkspace: (projectId, workspaceId) => navigate(() => set((s) => ({
    homeOpen: true,
    activeProjectId: projectId,
    selectedWorkspaceId: workspaceId,
    selectedObject: null,
    newWorkspace: null,
    focusNonce: s.focusNonce + 1,
    mobileScreen: 'pane',
  }))),
  paletteOpen: false,
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  setActiveProject: (projectId) => {
    const go = (): void => set({
      homeOpen: false,
      activeProjectId: projectId,
      selectedWorkspaceId: null,
      selectedObject: null,
      mobileScreen: projectId ? 'workspaces' : 'projects',
    })
    if (projectId === get().activeProjectId) go()
    else navigate(go)
  },
  // A deselect (null) doesn't change the mobile screen.
  selectWorkspace: (id) => {
    const go = (): void => set((s) => ({
      selectedWorkspaceId: id,
      selectedObject: null,
      focusNonce: s.focusNonce + 1,
      mobileScreen: id ? 'pane' : s.mobileScreen,
    }))
    if (id === null) go()
    else navigate(go)
  },
  autoSelectWorkspace: (id) => set((s) => ({ selectedWorkspaceId: id, selectedObject: null, focusNonce: s.focusNonce + 1 })),
  openWorkspace: (projectId, workspaceId) => navigate(() => set((s) => ({
    homeOpen: false,
    activeProjectId: projectId,
    selectedWorkspaceId: workspaceId,
    selectedObject: null,
    focusNonce: s.focusNonce + 1,
    mobileScreen: 'pane',
  }))),
  reconnectTerminal: (workspaceId) => set((s) => ({
    terminalNonces: { ...s.terminalNonces, [workspaceId]: (s.terminalNonces[workspaceId] ?? 0) + 1 },
  })),
  paneSettled: () => {
    markBoot('pane')
    set((s) => ({ settledPanes: s.settledPanes + 1 }))
  },
  setWorkspaceLayout: (workspaceId, layout) => set((s) => ({
    layouts: { ...s.layouts, [workspaceId]: layout },
  })),
  openPreview: (workspaceId, containerPort) => set((s) => openSpecialPane(s, workspaceId, previewTarget(containerPort))),
  openChanges: (workspaceId) => set((s) => {
    const key = paneViewKey(workspaceId, CHANGES_TARGET)
    return {
      ...openSpecialPane(s, workspaceId, CHANGES_TARGET),
      paneView: { ...s.paneView, [key]: { ...s.paneView[key], find: '' } },
      // Focus its filter, so typing and Cmd/Ctrl-F work without a click.
      findPending: CHANGES_TARGET,
    }
  }),
  openRange: (workspaceId, range) => set((s) => openSpecialPane(s, workspaceId, changesTarget(range))),
  retargetRange: (workspaceId, from, to) => set((s) => {
    const cur = layoutOf(s.layouts, workspaceId)
    const layout = paneTargets(cur).includes(to)
      ? removeTarget(cur, from)
      : cur.map((g) => ({ tabs: g.tabs.map((t) => (t === from ? to : t)), active: g.active === from ? to : g.active }))
    return {
      layouts: { ...s.layouts, [workspaceId]: withActive(layout, to) },
      activeTabs: { ...s.activeTabs, [workspaceId]: to },
    }
  }),
  openFiles: (workspaceId) => set((s) => openSpecialPane(s, workspaceId, FILES_TARGET)),
  openHistory: (workspaceId) => set((s) => openSpecialPane(s, workspaceId, HISTORY_TARGET)),
  openCommits: (workspaceId) => set((s) => openSpecialPane(s, workspaceId, COMMITS_TARGET)),
  openStep: (workspaceId, name) => set((s) => openSpecialPane(s, workspaceId, stepTarget(name))),
  openFile: (workspaceId, path, line) => set((s) => {
    const target = fileTarget(path)
    const placed = placeFile(layoutOf(s.layouts, workspaceId), target, s.activeTabs[workspaceId])
    return {
      layouts: { ...s.layouts, [workspaceId]: withActive(placed, target) },
      activeTabs: { ...s.activeTabs, [workspaceId]: target },
      focusNonce: s.focusNonce + 1,
      revealLine: line === undefined ? null : { key: fileKey(workspaceId, path), line, focus: document.activeElement },
    }
  }),
  revealLine: null,
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  setSidebarWidth: (px) => set((s) => {
    const width = clampSidebarWidth(px)
    return width === s.sidebarWidth ? s : { sidebarWidth: width }
  }),
  setThemePref: (pref) => {
    applyThemeAttribute(pref)
    set({ themePref: pref })
  },
  setSoundEnabled: (enabled) => set({ soundEnabled: enabled }),
  setChatFullWidth: (full) => set({ chatFullWidth: full }),
  setChatCondensed: (condensed) => set({ chatCondensed: condensed }),
  setEditorFontSize: (px) => set({ editorFontSize: clampFontSize(px) }),
  setFilesFontSize: (px) => set({ filesFontSize: clampFontSize(px) }),
  setFileDiffMode: (mode) => set({ fileDiffMode: mode }),
  setFilePreview: (on) => set({ filePreview: on }),
  setViewMode: (mode) => set({ viewMode: mode }),
  setPinnedUsageMetric: (key) => set({ pinnedUsageMetric: key }),
  setActiveTab: (workspaceId, target) => set((s) => (
    s.activeTabs[workspaceId] === target
      ? s
      : { activeTabs: { ...s.activeTabs, [workspaceId]: target } }
  )),
  // A changed entry moves to the newest end, which decides what is saved
  // (MAX_PERSISTED_PANE_VIEWS).
  setPaneView: (key, patch) => set((s) => {
    const { [key]: cur = {}, ...rest } = s.paneView
    const next = { ...cur, ...patch }
    const same = (Object.keys(patch) as Array<keyof PaneView>).every((k) => cur[k] === next[k])
    return same ? s : { paneView: { ...rest, [key]: next } }
  }),
  setFindPending: (target) => set((s) => (
    s.findPending === target ? s : { findPending: target }
  )),
  setFileDirty: (workspaceId, path, dirty) => set((s) => {
    const key = fileKey(workspaceId, path)
    if ((s.dirtyFiles[key] === true) === dirty) return s
    const next = { ...s.dirtyFiles }
    if (dirty) next[key] = true
    else delete next[key]
    return { dirtyFiles: next }
  }),
  renameFiles: (workspaceId, from, to) => set((s) => {
    const cur = layoutOf(s.layouts, workspaceId)
    const layout = renameTargets(cur, fileTarget(from), fileTarget(to))
    const renamed = (key: string): string => {
      const prefix = fileKey(workspaceId, from)
      return key === prefix || key.startsWith(`${prefix}/`) ? fileKey(workspaceId, to) + key.slice(prefix.length) : key
    }
    const dirtyFiles = Object.fromEntries(Object.keys(s.dirtyFiles).map((k) => [renamed(k), true as const]))
    const active = s.activeTabs[workspaceId]
    const activeTabs = active === undefined ? s.activeTabs : {
      ...s.activeTabs,
      [workspaceId]: renameTargets([{ tabs: [active], active }], fileTarget(from), fileTarget(to))[0].active,
    }
    return {
      dirtyFiles,
      activeTabs,
      ...(layout !== cur ? { layouts: { ...s.layouts, [workspaceId]: layout } } : {}),
    }
  }),
  closeFiles: (workspaceId, paths) => set((s) => {
    const cur = layoutOf(s.layouts, workspaceId)
    let layout = cur
    for (const p of paths) layout = removeTarget(layout, fileTarget(p))
    const dirtyFiles = { ...s.dirtyFiles }
    for (const p of paths) delete dirtyFiles[fileKey(workspaceId, p)]
    return {
      dirtyFiles,
      ...(layout !== cur ? { layouts: { ...s.layouts, [workspaceId]: layout } } : {}),
    }
  }),
  setChatDraft: (workspaceId, conversationId, text) => set((s) => {
    const key = chatDraftKey(workspaceId, conversationId)
    const cur = s.chatDrafts[key]
    if ((cur?.text ?? '') === text) return s
    // New text drops the `sent` marker.
    const next = { ...s.chatDrafts }
    if (text === '') delete next[key]
    else next[key] = { text }
    return { chatDrafts: next }
  }),
  setChatSent: (workspaceId, conversationId, sent) => set((s) => {
    const key = chatDraftKey(workspaceId, conversationId)
    const cur = s.chatDrafts[key]
    if ((cur?.sent) === sent) return s
    const next = { ...s.chatDrafts }
    // Don't keep an empty draft with nothing in flight.
    if (sent === undefined && (cur?.text ?? '') === '') delete next[key]
    else if (sent === undefined) next[key] = { text: cur?.text ?? '' }
    else next[key] = { text: cur?.text ?? '', sent }
    return { chatDrafts: next }
  }),
  syncChatDrafts: (workspaceIds) => set((s) => {
    const live = new Set(workspaceIds)
    const kept: Record<string, ChatDraft> = {}
    for (const [key, draft] of Object.entries(s.chatDrafts)) {
      if (live.has(key.slice(0, key.indexOf('|')))) kept[key] = draft
    }
    return Object.keys(kept).length === Object.keys(s.chatDrafts).length ? s : { chatDrafts: kept }
  }),
  focusTerminal: (workspaceId, target) => set((s) => {
    // Also make it its column's visible tab. `layouts` changes only if
    // withActive changed something, so a plain focus doesn't rewrite storage.
    const cur = layoutOf(s.layouts, workspaceId)
    const next = withActive(cur, target)
    return {
      ...(next === cur ? {} : { layouts: { ...s.layouts, [workspaceId]: next } }),
      activeTabs: { ...s.activeTabs, [workspaceId]: target },
      focusNonce: s.focusNonce + 1,
    }
  }),
  beginDelete: (workspaceId) => set((s) => (
    s.pendingDeleteIds.includes(workspaceId)
      || (s.snapshot !== undefined && !s.snapshot.workspaces.some((w) => w.workspaceId === workspaceId))
      ? s
      : { pendingDeleteIds: [...s.pendingDeleteIds, workspaceId] }
  )),
  endDelete: (workspaceId) => set((s) => (
    s.pendingDeleteIds.includes(workspaceId)
      ? { pendingDeleteIds: s.pendingDeleteIds.filter((id) => id !== workspaceId) }
      : s
  )),
  addOptimisticStopped: (entry) => set((s) => (
    s.optimisticStopped.some((e) => e.workspaceId === entry.workspaceId)
      ? s
      : { optimisticStopped: [entry, ...s.optimisticStopped] }
  )),
  removeOptimisticStopped: (workspaceId) => set((s) => (
    s.optimisticStopped.some((e) => e.workspaceId === workspaceId)
      ? { optimisticStopped: s.optimisticStopped.filter((e) => e.workspaceId !== workspaceId) }
      : s
  )),
  dropSession: (sessionId) => set((s) => (
    s.snapshot === undefined ? s : {
      snapshot: {
        ...s.snapshot,
        workspaces: s.snapshot.workspaces.map((w) => (
          w.sessions.some((x) => x.sessionId === sessionId)
            ? { ...w, sessions: w.sessions.filter((x) => x.sessionId !== sessionId) }
            : w)),
      },
    }
  )),
  markWaitingSeen: (sessionId, userId) => set((s) => (
    s.snapshot === undefined ? s : {
      snapshot: {
        ...s.snapshot,
        workspaces: s.snapshot.workspaces.map((w) => (
          w.sessions.some((x) => x.sessionId === sessionId)
            ? {
              ...w,
              sessions: w.sessions.map((x) => (
                x.sessionId === sessionId ? { ...x, waitingSeenBy: [...x.waitingSeenBy ?? [], userId] } : x)),
            }
            : w)),
      },
    }
  )),
}))

/** Fields that change on every keystroke or scroll, saved on a trailing
 *  timer. */
const TYPED_FIELDS: readonly (keyof UiState)[] = ['chatDrafts', 'newWorkspace', 'paneView']

// Save each persisted field as it changes, and mirror the selection into
// the URL so a link is shareable.
useUiStore.subscribe((state, prev) => {
  for (const field of persistedFields) {
    if (!TYPED_FIELDS.includes(field) && state[field] !== prev[field]) savePersisted(field, state[field])
  }
  if (
    state.activeProjectId !== prev.activeProjectId
    || state.selectedWorkspaceId !== prev.selectedWorkspaceId
  ) {
    persistSelection(state.activeProjectId, state.selectedWorkspaceId)
  }
  // A restored selection's owner is known only once the snapshot lists it.
  if (
    state.activeProjectId !== prev.activeProjectId
    || state.selectedWorkspaceId !== prev.selectedWorkspaceId
    || state.snapshot !== prev.snapshot
  ) rememberSelection(state)
})

/**
 * Record the selection as its project's last workspace and its owner's last
 * project. A cleared workspace keeps the one recorded, since a project
 * switch clears the selection before the new project's is restored.
 */
function rememberSelection(s: UiState): void {
  const { activeProjectId: projectId, selectedWorkspaceId: workspaceId } = s
  if (!projectId) return
  const owner = s.snapshot?.projects.find((p) => p.id === projectId)?.owner
  if (workspaceId && s.lastWorkspaceOf[projectId] !== workspaceId) {
    useUiStore.setState({ lastWorkspaceOf: { ...s.lastWorkspaceOf, [projectId]: workspaceId } })
  }
  if (owner !== undefined && s.lastProjectOf[owner] !== projectId) {
    useUiStore.setState({ lastProjectOf: { ...s.lastProjectOf, [owner]: projectId } })
  }
}

/** Delay before saving a change to one of the TYPED_FIELDS. */
const TYPED_PERSIST_MS = 400

let draftTimer: ReturnType<typeof setTimeout> | undefined
const unwrittenDrafts = new Set<keyof UiState>()

/** Save any pending change to the TYPED_FIELDS now, e.g. when the page is
 *  closing. Does nothing if there is none. */
export function flushTypedText(): void {
  if (draftTimer !== undefined) {
    clearTimeout(draftTimer)
    draftTimer = undefined
  }
  const state = useUiStore.getState()
  for (const field of unwrittenDrafts) savePersisted(field, state[field])
  unwrittenDrafts.clear()
}

useUiStore.subscribe((state, prev) => {
  const changed = TYPED_FIELDS.filter((field) => state[field] !== prev[field])
  if (changed.length === 0) return
  for (const field of changed) unwrittenDrafts.add(field)
  if (draftTimer !== undefined) clearTimeout(draftTimer)
  draftTimer = setTimeout(flushTypedText, TYPED_PERSIST_MS)
})

// Warn before leaving with unsaved editor text, or a new workspace's prompt
// too long to keep in localStorage.
window.addEventListener('beforeunload', (e) => {
  const { dirtyFiles, newWorkspace } = useUiStore.getState()
  if (Object.keys(dirtyFiles).length > 0 || (newWorkspace !== null && formTooLongToKeep(newWorkspace))) e.preventDefault()
})
// Flush them on pagehide, and on a hidden visibilitychange, since some
// mobile and bfcache paths skip pagehide.
window.addEventListener('pagehide', flushTypedText)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushTypedText()
})
