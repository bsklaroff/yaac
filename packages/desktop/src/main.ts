/**
 * Electron entry point: untested glue over the sibling modules, which hold
 * the logic.
 *
 * The shell is a client of whatever server `server.json` names. Which one
 * is chosen on its own Servers page (servers-page.ts), shown when no server
 * is reachable and opened on request from the SPA or the tray. On macOS that
 * page and the tray also set up, start, stop and restart this machine's
 * servers through `brew` and the `yaac` CLI (local-setup.ts,
 * server-control.ts), but only when asked. Close hides to the tray, and Quit
 * exits the shell and its auth daemon and leaves any server running. While
 * running it follows `/events` to show waiting workspaces (badge,
 * notifications) and to hold the workspaces' port forwards.
 */
import fs from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, screen, session, shell,
  systemPreferences, Tray,
  utilityProcess, webContents, WebContentsView, type NativeImage, type WebContents,
} from 'electron'
import { isLoopbackOrigin, resolveServerTarget } from '@yaac/shared/server-api'
import {
  normalizeServerUrl, probeServer, readServerConfig, withServerSelected, writeServerConfig,
} from '@yaac/shared/server-config'
import { env } from '@yaac/shared/env'
import { previewPartition } from '@yaac/shared/workspace-hosts'
import type { DesktopLocalState, DesktopServerOutcome, ProjectSummary, WorkspaceListEntry } from '@yaac/shared/types'
import { AttentionMonitor, badgeText, notificationFor } from '#attention'
import { startEventsMonitor, type EventsMonitor } from '@yaac/shared/events'
import { createPreviewProxies, startForwarder, type DesktopForwarder } from '#forwarder'
import { runFlow } from '#flow'
import {
  CLUSTER_SUPPORTED, MANAGES_LOCAL_INSTALLS, createSetupRunner, localView, onPath, setupConfirmation,
} from '#local-setup'
import { appMenuTemplate } from '#menu'
import { splashUrl, type LaunchError } from '#messages'
import { serversPageUrl, type ServersPageState } from '#servers-page'
import { adoptLoginShellPath, createAuthDaemonRunner } from '#server-process'
import {
  createRunYaac, installOrigin, installState, parseScope, readLocalServer, runServerAction, trayServerItems,
  type LocalServers, type ScopedAction, type ServerScope,
} from '#server-control'
import {
  addServerRemote, applyServerSwitch, disconnect, getServerTargets, onTailnet, parseServerSelection, removeServer,
  restoreSelection, serverHealth, type ServerSwitchDeps,
} from '#server-switch'
import { backgroundColorFor, parseTheme, type ThemePref } from '#theme-bg'
import { buildBadgeBitmap, buildTileBitmap, buildTrayBitmap } from '#tray-icon'
import { canDiscardPreview, setPreviewFrozen, trackPreviewGuest } from '#preview-lifecycle'
import { watchMemoryPressure } from '#memory-pressure'
import { hardenGuestWebPreferences, isAllowedPreviewUrl, isSameOriginNavigation, sanitizeWebviewSrc } from '#webview-guard'
import { boundsVisibleOn, readWindowState, saveWindowState } from '#window-state'

app.setName('Yaac')
// The data dir keeps its lowercase name: it holds every origin's storage, and
// on a case-sensitive disk a renamed dir would start from an empty profile.
// An explicit --user-data-dir (the Playwright scripts' isolated profile) wins.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', path.join(app.getPath('appData'), 'yaac'))
}
// Windows shows a notification only for an app ID its Start menu shortcut
// registers. This is electron-builder.yml's appId, which the installer uses.
if (process.platform === 'win32') app.setAppUserModelId('com.bsklaroff.yaac')

// A second instance would run a second auth daemon, and the two would take
// each other's socket on the server. It hands its launch to this one.
if (!app.requestSingleInstanceLock()) app.exit(0)
app.on('second-instance', () => showWindow())
/*
 * macOS answers a held letter key with its accent picker instead of key
 * repeat, which breaks holding hjkl in a terminal pane. Registered defaults
 * live in memory for this process only, so nothing is written to any plist.
 * The setting is app-wide, so the chat composer loses the picker too; Option
 * dead keys (Option-e e) still type accents.
 */
if (process.platform === 'darwin') {
  systemPreferences.registerDefaults({ ApplePressAndHoldEnabled: false })
}

let win: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
// Set once the user agrees to quit through a running setup.
let quitCancelsSetup = false
let events: EventsMonitor | null = null
let forwarder: DesktopForwarder | null = null
// One monitor per server, kept across WS reconnects so ongoing waits don't
// re-notify. Replaced on a server switch.
let attention = new AttentionMonitor()
/*
 * Set while the window shows the Servers page, with why no server is
 * reachable, or without when it was opened over a server's page.
 * Re-showing an unreachable window re-runs the boot flow, since the user
 * may have fixed things from a terminal.
 */
let serversPage: { error?: LaunchError } | null = null
/*
 * The view the Servers page renders in, laid over the window's own page.
 * Going back to the server the page was opened over removes it, so the
 * SPA underneath never reloads.
 */
let pageView: { view: WebContentsView, close: () => void } | null = null
/** Whether the window's page has said it has something to show (`ready` on
 *  the bridge), and what to call when it does. */
const pageReady = { is: false, then: (): void => {} }
/** How long a covered page may take to say so once it has loaded. One that
 *  never does, because its script failed or its server is older than the
 *  call, is uncovered then. */
const READY_FALLBACK_MS = 10_000
/** The Servers page's connect under way, which its Cancel aborts. */
let connecting: AbortController | null = null
/** Counts `openWindow` calls, so one overtaken by another gives way to it. */
let openTurn = 0
/** The `openWindow` calls under way. */
let opening = 0
let theme: ThemePref | null = null
// This machine's servers as the tray last read them, and the action under way.
let localServers: LocalServers = { server: null, cluster: null }
let brewFound = false
let serverBusy: ScopedAction | null = null
let refreshing: Promise<void> | null = null
// The tray menu as last built, so a change that leaves it alone keeps it open.
let trayMenuKey = ''
/** Counts server actions, so a status read can tell one overlapped it. */
let actionEpoch = 0
/** The Servers page's calls still awaiting a reply, other than its reads. */
let pageCallsInFlight = 0

const resolveTarget = resolveServerTarget

const distDir = path.dirname(fileURLToPath(import.meta.url))
const PRELOAD = path.join(distDir, 'preload.cjs')
const authDaemonReady = adoptLoginShellPath()
const authDaemon = createAuthDaemonRunner((baseUrl) => utilityProcess.fork(
  path.join(distDir, 'auth-daemon.js'), [baseUrl], { serviceName: 'yaac auth daemon' },
))
const runYaac = createRunYaac()
const setup = createSetupRunner(() => updateTray(), path.join(app.getPath('userData'), 'unfinished-setups.json'))
// A `brew upgrade` or a server started from a terminal shows up within this.
const LOCAL_SERVER_POLL_MS = 60_000

function localState(): DesktopLocalState {
  return localView({
    local: localServers,
    busy: serverBusy,
    setup: setup.current(),
    unfinished: setup.unfinished(),
    brew: brewFound,
    clusterSupported: CLUSTER_SUPPORTED,
  })
}

function windowStateFile(): string {
  return path.join(app.getPath('userData'), 'window-state.json')
}

const themeFile = path.join(app.getPath('userData'), 'theme')

function applyTheme(next: ThemePref | null): void {
  theme = next
  if (next) nativeTheme.themeSource = next
}

let creating: Promise<BrowserWindow> | null = null
/** The window, created if there is none, with the splash in it. */
function ensureWindow(): Promise<BrowserWindow> {
  if (win && !win.isDestroyed()) return Promise.resolve(win)
  creating ??= createWindow().then((w) => (win = w)).finally(() => { creating = null })
  return creating
}

async function createWindow(): Promise<BrowserWindow> {
  const saved = await readWindowState(windowStateFile())
  const displays = screen.getAllDisplays().map((d) => d.workArea)
  const bounds = saved && boundsVisibleOn(saved, displays) ? saved : null
  const w = new BrowserWindow({
    width: bounds?.width ?? 1280,
    height: bounds?.height ?? 860,
    ...(bounds ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: 880,
    minHeight: 560,
    title: 'Yaac',
    show: false,
    backgroundColor: backgroundColorFor(nativeTheme.shouldUseDarkColors),
    /*
     * On macOS the title bar is hidden and the native traffic lights sit in
     * the room the SPA leaves for them (YTrafficLights) at the left of its
     * top bar, past the bar's 12px padding. The 14px buttons are centred on
     * the bar's text, which sits in the 43px above its 1px bottom border.
     * Elsewhere the window keeps its native frame, with the menu bar hidden
     * until Alt is pressed; its accelerators work either way.
     */
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: TRAFFIC_LIGHTS }
      : { autoHideMenuBar: true }),
    // The renderer is web content from the server: sandboxed, no Node.
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: PRELOAD,
      // The attention chime plays on a background event, not a user gesture.
      autoplayPolicy: 'no-user-gesture-required',
      // For the workspace preview. Guests are hardened and pinned to loopback
      // below (will-attach-webview, web-contents-created).
      webviewTag: true,
      // Chromium's PDF viewer, for a PDF opened in a file pane.
      plugins: true,
    },
  })
  // Only the shell moves the window to another origin (loadURL fires no
  // will-navigate), so the preload bridge stays with the pages it loaded.
  w.webContents.on('will-navigate', (e, url) => {
    if (isSameOriginNavigation(w.webContents.getURL(), url)) return
    e.preventDefault()
    if (/^https?:/.test(url)) void shell.openExternal(url)
  })
  w.webContents.on('will-attach-webview', (_e, webPreferences, params) => {
    hardenGuestWebPreferences(webPreferences as unknown as Record<string, unknown>)
    params.src = sanitizeWebviewSrc(params.src)
  })
  w.once('ready-to-show', () => w.show())
  w.webContents.on('did-navigate', () => {
    pageReady.is = false
    spaCoversLights = false
    showTrafficLights(w)
  })
  const onThemeChange = (): void => {
    w.setBackgroundColor(backgroundColorFor(nativeTheme.shouldUseDarkColors))
  }
  nativeTheme.on('updated', onThemeChange)
  w.on('closed', () => {
    nativeTheme.removeListener('updated', onThemeChange)
    pageView?.close()
  })
  // target="_blank" links open in the system browser.
  w.webContents.setWindowOpenHandler(openInBrowser)
  // Close hides to the tray; only an explicit Quit destroys the window.
  w.on('close', (e) => {
    // getNormalBounds() is the windowed geometry even when maximized.
    void saveWindowState(windowStateFile(), w.getNormalBounds())
    if (!quitting) {
      e.preventDefault()
      w.hide()
    }
  })
  void w.loadURL(splashUrl()).catch(() => { /* superseded by the next load */ })
  return w
}

/*
 * The SPA hides the macOS traffic lights while one of its dialogs covers
 * the window's corner. They show again over the Servers page, which keeps
 * its own room for them, and when a fresh page load drops the dialog.
 * Showing them again lays them out at macOS's default spot rather than
 * `trafficLightPosition`, so the position is set again each time.
 */
const TRAFFIC_LIGHTS = { x: 12, y: 15 }
let spaCoversLights = false
function showTrafficLights(w: BrowserWindow): void {
  if (process.platform !== 'darwin' || w.isDestroyed()) return
  const visible = !spaCoversLights || pageView !== null
  w.setWindowButtonVisibility(visible)
  if (visible) w.setWindowButtonPosition(TRAFFIC_LIGHTS)
}

function openInBrowser({ url }: { url: string }): { action: 'deny' } {
  if (/^https?:/.test(url)) void shell.openExternal(url)
  return { action: 'deny' }
}

/**
 * The Servers page's view over `w`, added if it is not there yet. It has
 * the window's preload, and every link it follows opens in the browser.
 */
function showPageView(w: BrowserWindow): WebContentsView {
  if (pageView) return pageView.view
  const view = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: PRELOAD },
  })
  view.setBackgroundColor(backgroundColorFor(nativeTheme.shouldUseDarkColors))
  const fit = (): void => {
    const { width, height } = w.getContentBounds()
    view.setBounds({ x: 0, y: 0, width, height })
  }
  fit()
  w.contentView.on('bounds-changed', fit)
  view.webContents.setWindowOpenHandler(openInBrowser)
  view.webContents.on('will-navigate', (e, url) => {
    e.preventDefault()
    openInBrowser({ url })
  })
  w.contentView.addChildView(view)
  view.webContents.focus()
  pageView = {
    view,
    close: () => {
      pageView = null
      showTrafficLights(w)
      if (!w.isDestroyed()) {
        w.contentView.removeListener('bounds-changed', fit)
        w.contentView.removeChildView(view)
        w.webContents.focus()
      }
      view.webContents.close()
    },
  }
  showTrafficLights(w)
  return view
}

/**
 * Run the boot flow and load the server's origin, or the Servers page when
 * no server will accept this device. Returns whether a server was loaded.
 * Leaving the Servers page for the server it was opened over only closes
 * the page, uncovering that server's page with its events still running.
 * For another server the page stays, over the one being loaded, until that
 * has something to show. `probed` skips the probe right after a switch,
 * which made it, and `signal` gives the whole thing up.
 */
async function openWindow({ probed = false, signal }: { probed?: boolean, signal?: AbortSignal } = {}): Promise<boolean> {
  const turn = ++openTurn
  opening++
  try {
    const w = await ensureWindow()
    const result = await runFlow({
      resolveTarget,
      ensureAuthDaemon: async (target) => {
        await authDaemonReady
        authDaemon.ensure(target)
      },
      probe: (origin) => (probed ? Promise.resolve() : probeServer(origin)),
      rendererBaseUrl: env.desktopRendererUrl,
    })
    if (turn !== openTurn) return false
    if (!result.ok) {
      await showUnreachable(w, result.error)
      return false
    }
    const back = serversPage !== null && !serversPage.error && isSameOriginNavigation(w.webContents.getURL(), result.url)
    if (!back) {
      // Started only once a server is reachable, so the Servers page doesn't
      // spin a reconnect loop, and before its page loads, which may route a
      // preview pane through the forwarder at once.
      startEvents()
      const failed = await land(w, result.url, signal)
      if (turn !== openTurn) return false
      if (failed !== null) {
        await showUnreachable(w, { title: `Could not open ${result.url}`, detail: failed, hint: 'Connect again, or pick a different server below.' })
        return false
      }
    }
    serversPage = null
    pageView?.close()
    // A landing often follows a start from a terminal; read it now, so the
    // Servers page opens on current state.
    void refreshLocalServer()
    return true
  } finally {
    opening--
  }
}

const CANCELLED = 'Cancelled.'

/** Load a server's page and, when the Servers page covers it, wait until it
 *  has something to show. Returns why it was not opened, or null. */
async function land(w: BrowserWindow, url: string, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return CANCELLED
  const cancel = (): void => {
    w.webContents.stop()
    pageReady.then()
  }
  signal?.addEventListener('abort', cancel)
  try {
    await w.loadURL(url)
    if (pageView && !pageReady.is) {
      await new Promise<void>((resolve) => {
        pageReady.then = resolve
        setTimeout(resolve, READY_FALLBACK_MS)
      })
    }
  } catch (err) {
    if (!signal?.aborted) return err instanceof Error ? err.message : String(err)
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
  return signal?.aborted ? CANCELLED : null
}

/**
 * Show the Servers page because no server is reachable. Events, forwards
 * and the badge are cleared first, and the page it covers emptied, so
 * nothing claims state from a server the shell cannot reach.
 */
async function showUnreachable(w: BrowserWindow, error: LaunchError): Promise<void> {
  serversPage = { error }
  events?.stop()
  events = null
  forwarder?.stop()
  forwarder = null
  attention = new AttentionMonitor()
  applyAttention(0, [], [])
  await renderServersPage(w)
  if (!w.webContents.getURL().startsWith('data:')) {
    await w.loadURL(splashUrl()).catch(() => { /* superseded by the next load */ })
  }
}

/**
 * Open the Servers page on request, from the SPA or the tray, with one
 * setup opened if `setup` names it. The page stays until the user goes back
 * or picks a server; events and forwards for the selected server keep
 * running underneath.
 */
async function openServersPage(setup?: ServerScope): Promise<void> {
  const w = await ensureWindow()
  w.show()
  w.focus()
  serversPage ??= {}
  await renderServersPage(w, setup)
}

/**
 * Render the Servers page afresh. It renders from the last read of this
 * Mac's installs, so it shows at once even though a read runs the CLI
 * twice, then reads them again in the background and renders once more if
 * that, or whether Tailscale is up, changed while the page still shows. It
 * leaves alone a page with a call, a connect or a server action under way,
 * since the reply to it, an error included, goes to the page that made it;
 * the action itself moves the window or renders the page again when it
 * ends. Before the first read the page says it is still looking. A page the
 * window has left by the time the reads return, as when a start lands it
 * meanwhile, is not shown.
 */
async function renderServersPage(w: BrowserWindow, setup?: ServerScope): Promise<void> {
  const page = serversPage
  const machine = (): Pick<ServersPageState, 'local' | 'reading' | 'tailnet'> => ({
    local: localState(),
    reading: MANAGES_LOCAL_INSTALLS && localServers.server === null,
    tailnet: serverSwitchDeps.tailnetUp(),
  })
  const load = async (): Promise<string> => {
    const shown = machine()
    const targets = await getServerTargets(serverSwitchDeps)
    if (serversPage !== page) return ''
    await showPageView(w).webContents.loadURL(serversPageUrl({ error: page?.error, targets, setup, ...shown }))
      .catch(() => { /* superseded by the next load */ })
    return JSON.stringify(shown)
  }
  const shown = await load()
  void refreshLocalServer().then(async () => {
    const still = serversPage === page && pageView !== null
    const idle = !serverBusy && pageCallsInFlight === 0 && opening === 0
    if (still && idle && JSON.stringify(machine()) !== shown) await load()
  })
}

function showWindow(): void {
  if (win && !win.isDestroyed()) {
    win.show()
    win.focus()
    // The user may have started a server since the page was shown.
    if (serversPage?.error) void openWindow()
    return
  }
  // The window was destroyed (e.g. a renderer crash).
  void openWindow()
}

/**
 * The tray icon. macOS recolors a template glyph for its menu bar; Windows
 * shows the glyph as drawn, so it follows the taskbar's light or dark theme;
 * Linux gets the app icon's tile, which reads on any panel (tray-icon.ts).
 */
function trayImage(): NativeImage {
  const bmp = process.platform === 'linux'
    ? buildTileBitmap(36)
    : buildTrayBitmap(36, process.platform === 'win32' && nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? 'white' : 'black')
  const image = nativeImage.createFromBitmap(bmp.data, { width: bmp.width, height: bmp.height, scaleFactor: 2 })
  if (process.platform === 'darwin') image.setTemplateImage(true)
  return image
}

function createTray(): void {
  tray = new Tray(trayImage())
  tray.setToolTip(app.name)
  updateTray()
  tray.on('click', () => showWindow())
  if (process.platform === 'win32') nativeTheme.on('updated', () => tray?.setImage(trayImage()))
  setInterval(() => void refreshLocalServer(), LOCAL_SERVER_POLL_MS)
}

function updateTray(): void {
  if (!tray) return
  const items = trayServerItems(localState())
  // Rebuilding swaps the tray's menu, which empties it if it is open.
  const key = JSON.stringify(items)
  if (key === trayMenuKey) return
  trayMenuKey = key
  const serverItems = items.map((item) => ({
    label: item.label,
    enabled: item.action !== undefined,
    click: () => {
      const action = item.action
      if (action?.action === 'setup') void openServersPage(action.scope)
      else if (action) void trayServerAction(action)
    },
  }))
  const menu = Menu.buildFromTemplate([
    // A Linux tray reports no clicks, so the window needs a menu item.
    ...(process.platform === 'linux' ? [{ label: 'Show Yaac', click: () => showWindow() }] : []),
    { label: 'Servers…', click: () => void openServersPage() },
    { type: 'separator' },
    ...serverItems,
    ...(serverItems.length > 0 ? [{ type: 'separator' as const }] : []),
    { label: 'Quit Yaac', click: () => app.quit() },
  ])
  // An open menu cannot change, so this refresh is for the next opening.
  menu.on('menu-will-show', () => void refreshLocalServer())
  tray.setContextMenu(menu)
}

/**
 * Re-read this machine's servers for the tray. Callers share one read in
 * flight, and a read that an action overlapped is dropped, since it may
 * describe the server from before the action.
 */
function refreshLocalServer(): Promise<void> {
  if (!MANAGES_LOCAL_INSTALLS) return Promise.resolve()
  refreshing ??= readLocalServerState().finally(() => { refreshing = null })
  return refreshing
}

async function readLocalServerState(): Promise<void> {
  if (serverBusy) return
  const epoch = actionEpoch
  // The login-shell PATH is what finds `yaac` and `brew`.
  await authDaemonReady
  const [server, cluster] = await Promise.all([readLocalServer(runYaac, 'server'), readLocalServer(runYaac, 'cluster')])
  const brew = onPath('brew')
  if (serverBusy || epoch !== actionEpoch) return
  localServers = { server, cluster }
  brewFound = brew
  // An install finished from a terminal is no longer the app's to set up.
  for (const scope of setup.unfinished()) {
    if (installState(localServers, scope) === 'running') setup.forget(scope)
  }
  updateTray()
}

/**
 * Set up, start, stop or restart one of this machine's servers. A start
 * selects it (a restart only when no other server is selected), so a window
 * showing a remote server puts that selection back and stays where it is.
 * A setup, and a start or restart from the Servers page, lands on the
 * server it selects; otherwise the window reloads the selected server
 * after a start or restart. Stopping the selected server disconnects the
 * window, which moves to the Servers page; any other stop leaves the window
 * where it is, rendering the page again if it shows. A setup runs the
 * steps its confirmation listed, which `setupCli` decided.
 */
async function serverAction(scoped: ScopedAction, setupCli = false): Promise<DesktopServerOutcome> {
  if (!MANAGES_LOCAL_INSTALLS) return { ok: false, error: LOCAL_INSTALLS_UNMANAGED }
  if (serverBusy) return { ok: false, error: 'a server action is already running' }
  const { scope, action } = scoped
  serverBusy = scoped
  actionEpoch++
  updateTray()
  const origin = installOrigin(localServers, scope)
  await authDaemonReady
  const remote = action === 'setup' || serversPage || await showingLocalServer() ? null : await readServerConfig()
  const outcome = action === 'setup' ? await setup.run(scope, setupCli) : await runServerAction({ scope, action }, runYaac)
  if (remote) await restoreSelection(remote, serverSwitchDeps)
  serverBusy = null
  await refreshing
  await refreshLocalServer()
  if (!outcome.ok) return outcome
  if (action === 'stop') {
    const cfg = await readServerConfig()
    if (cfg && cfg.url === origin) setImmediate(() => void openWindow())
    else if (serversPage) setImmediate(() => void openServersPage())
  } else if (!remote) setImmediate(() => void openWindow())
  if (outcome.hostCheckFailures) {
    void dialog.showMessageBox({
      type: 'warning',
      message: 'The server is running, but this Mac cannot run every workspace yet',
      detail: `yaac host check:\n\n${outcome.hostCheckFailures}`,
    })
  }
  return { ok: true }
}

const LOCAL_INSTALLS_UNMANAGED = 'the app manages local servers only on macOS'

async function trayServerAction(scoped: ScopedAction): Promise<void> {
  const outcome = await serverAction(scoped)
  if (!outcome.ok) dialog.showErrorBox(`Could not ${scoped.action} the server`, outcome.error)
}

async function showingLocalServer(): Promise<boolean> {
  try {
    return isLoopbackOrigin((await resolveTarget()).baseUrl)
  } catch {
    return false
  }
}

/**
 * How many workspaces wait, on the dock icon (macOS), the launcher icon
 * where a Linux desktop shows counts, or as a dot over the taskbar button
 * (Windows, which has no count badge).
 */
function showBadge(waitingCount: number): void {
  if (process.platform === 'darwin') app.dock?.setBadge(badgeText(waitingCount))
  else if (process.platform === 'linux') app.setBadgeCount(waitingCount)
  else if (win && !win.isDestroyed()) {
    const dot = buildBadgeBitmap(32)
    const image = waitingCount > 0
      ? nativeImage.createFromBitmap(dot.data, { width: dot.width, height: dot.height, scaleFactor: 2 })
      : null
    win.setOverlayIcon(image, waitingCount > 0 ? `${waitingCount} waiting` : '')
  }
}

function applyAttention(
  waitingCount: number,
  toNotify: WorkspaceListEntry[],
  projects: ProjectSummary[],
): void {
  showBadge(waitingCount)
  if (!Notification.isSupported()) return
  for (const s of toNotify) {
    const n = new Notification(notificationFor(s, projects))
    n.on('click', () => showWindow())
    n.show()
  }
}

function startEvents(): void {
  events?.stop()
  forwarder?.stop()
  // Each snapshot carries both the attention signal and the port forwards
  // on offer (docs/port-forward-tunnel.md).
  forwarder = startForwarder({
    resolveTarget,
    onHostsPort: (port) => { if (win && !win.isDestroyed()) win.webContents.send('forward:hosts-port', port) },
  })
  events = startEventsMonitor({
    resolveTarget,
    onSnapshot: (snapshot) => {
      const { waitingCount, toNotify } = attention.update(snapshot)
      applyAttention(waitingCount, toNotify, snapshot.projects)
      forwarder?.apply(snapshot)
    },
  })
}

/**
 * After a server switch: reset the badge and attention monitor, then re-run
 * the boot flow to load the new origin (or the Servers page if it fails).
 */
function relandOnNewServer(signal?: AbortSignal): void {
  attention = new AttentionMonitor()
  applyAttention(0, [], [])
  void openWindow({ probed: true, signal })
}

// The Servers page's IPC. Handlers reply before relanding, which destroys
// the calling page.
const serverSwitchDeps: ServerSwitchDeps = {
  readServerConfig,
  writeServerConfig,
  select: withServerSelected,
  probeServer,
  normalizeUrl: normalizeServerUrl,
  tailnetUp: () => onTailnet(networkInterfaces()),
}

/**
 * Answer `channel` for the Servers page alone: the top frame of its view
 * showing a `data:` page, which only the shell loads, since the view
 * follows no navigation. No server's page may
 * switch servers or drive this Mac's, so a remote server cannot move the
 * machine onto one it chooses, nor a port forwarded onto loopback pass for
 * one of this Mac's servers. Calls other than `reads` count as in flight
 * until they reply (`renderServersPage`).
 */
function handleFromServersPage<T>(
  channel: string, listener: (raw: unknown) => Promise<T>, opts: { reads?: boolean } = {},
): void {
  ipcMain.handle(channel, (e, raw: unknown) => {
    let fromPage = false
    try {
      const frame = e.senderFrame
      fromPage = e.sender === pageView?.view.webContents && frame?.parent === null && frame.url.startsWith('data:')
    } catch {
      // The frame is gone.
    }
    if (!fromPage) throw new Error('only the Servers page can change servers')
    if (opts.reads) return listener(raw)
    pageCallsInFlight++
    return listener(raw).finally(() => { pageCallsInFlight-- })
  })
}

// "Back" to the server the page was opened over. A failure renders the page
// afresh, showing why.
handleFromServersPage('server:back', async (): Promise<DesktopServerOutcome> => {
  const ok = await openWindow()
  return ok ? { ok: true } : { ok: false, error: 'still no server' }
})
/** Select a server with `select`, then move the window to it. */
async function connect(select: (deps: ServerSwitchDeps) => Promise<DesktopServerOutcome>): Promise<DesktopServerOutcome> {
  connecting = new AbortController()
  const { signal } = connecting
  const outcome = await select({ ...serverSwitchDeps, probeServer: (origin) => probeServer(origin, signal) })
  if (outcome.ok) setImmediate(() => relandOnNewServer(signal))
  else if (signal.aborted) return { ok: false, error: CANCELLED }
  return outcome
}
handleFromServersPage('server:switch', (raw): Promise<DesktopServerOutcome> => {
  const sel = parseServerSelection(raw)
  if (!sel) return Promise.resolve({ ok: false, error: 'invalid selection' })
  return connect((deps) => applyServerSwitch(sel, deps))
})
handleFromServersPage('server:add-remote', (url): Promise<DesktopServerOutcome> => {
  if (typeof url !== 'string') return Promise.resolve({ ok: false, error: 'invalid arguments' })
  return connect((deps) => addServerRemote(url, deps))
})
handleFromServersPage('server:cancel-connect', () => Promise.resolve(connecting?.abort()), { reads: true })
// Leaves the machine with no server, so the window lands on this page again.
handleFromServersPage('server:disconnect', async (): Promise<DesktopServerOutcome> => {
  const outcome = await disconnect(serverSwitchDeps)
  if (outcome.ok) setImmediate(() => relandOnNewServer())
  return outcome
})
// Removal never touches the selected server, so the page renders again.
handleFromServersPage('server:remove', async (raw): Promise<DesktopServerOutcome> => {
  const sel = parseServerSelection(raw)
  if (!sel) return { ok: false, error: 'invalid selection' }
  const options = {
    type: 'question' as const, buttons: ['Cancel', 'Remove'], defaultId: 0, cancelId: 0,
    message: `Remove ${sel.url}?`,
    detail: 'It leaves this machine\'s server list, for the app and the yaac CLI alike. The server itself keeps '
      + 'running; add it again to reconnect.',
  }
  const { response } = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
  const outcome = response === 1 ? await removeServer(sel, serverSwitchDeps) : { ok: true as const }
  if (outcome.ok) setImmediate(() => void openServersPage())
  return outcome
})
// Start and stop buttons. The reply comes back before the window moves on.
handleFromServersPage('server:start-local', async (raw): Promise<DesktopServerOutcome> => {
  const scope = parseScope(raw)
  return scope ? serverAction({ scope, action: 'start' }) : { ok: false, error: 'invalid arguments' }
})
handleFromServersPage('server:stop-local', async (raw): Promise<DesktopServerOutcome> => {
  const scope = parseScope(raw)
  return scope ? serverAction({ scope, action: 'stop' }) : { ok: false, error: 'invalid arguments' }
})
// Which saved servers are down or refuse this device, asked once as the page loads.
handleFromServersPage('server:health', () => serverHealth(serverSwitchDeps), { reads: true })
// This Mac's installs and setup, which the page polls.
handleFromServersPage('server:local', () => Promise.resolve(localState()), { reads: true })
// A setup runs only once the user confirms it in a native dialog, then in
// the background: the reply comes once it has begun, the page follows it
// through `server:local`, and it lands the window when it ends.
handleFromServersPage('server:setup', async (raw): Promise<DesktopServerOutcome> => {
  const scope = parseScope(raw)
  if (!scope) return { ok: false, error: 'invalid arguments' }
  if (!MANAGES_LOCAL_INSTALLS) return { ok: false, error: LOCAL_INSTALLS_UNMANAGED }
  if (serverBusy) return { ok: false, error: 'a server action is already running' }
  if (localState().choices[scope].blocked === 'unsupported') return { ok: false, error: 'this Mac cannot run a local cluster' }
  // Probed afresh, since the run's steps follow from it and the cached read can be a minute old.
  const cli = onPath('yaac')
  const { message, detail } = setupConfirmation(scope, cli)
  // Cancel is the default: the page chooses when this appears, so a key
  // pressed for something else must not consent.
  const options = { type: 'question' as const, buttons: ['Cancel', 'Set up'], defaultId: 0, cancelId: 0, message, detail }
  const { response } = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
  if (response !== 1) return { ok: false, error: 'setup not started' }
  if (serverBusy) return { ok: false, error: 'a server action is already running' }
  void serverAction({ scope, action: 'setup' }, cli)
  return { ok: true }
})
handleFromServersPage('server:setup-cancel', (): Promise<DesktopServerOutcome> => {
  void setup.cancel()
  return Promise.resolve({ ok: true })
})

// The SPA's Servers button and server badge, which can only be clicked in
// a focused window, so a page cannot use it to raise a hidden one.
ipcMain.on('window:show-servers', (e) => {
  if (e.sender === win?.webContents && win.isFocused()) void openServersPage()
})
ipcMain.on('window:ready', (e) => {
  if (e.sender !== win?.webContents) return
  pageReady.is = true
  pageReady.then()
})
// Asked by the preload of every page, which waits for the answer.
ipcMain.on('window:theme', (e) => { e.returnValue = theme ?? undefined })
ipcMain.on('window:set-theme', (e, raw: unknown) => {
  const next = parseTheme(raw)
  if (e.sender !== win?.webContents || next === null || next === theme) return
  applyTheme(next)
  fs.writeFile(themeFile, next).catch((err: unknown) => console.error('saving the theme failed', err))
})
ipcMain.on('window:set-buttons-visible', (e, visible: unknown) => {
  if (e.sender !== win?.webContents) return
  spaCoversLights = visible === false
  showTrafficLights(win)
})
ipcMain.on('window:open-external', (_e, url: unknown) => {
  if (typeof url === 'string' && /^https?:/.test(url)) void shell.openExternal(url)
})
// Where this app routes workspace hostnames for a remote server, or null.
ipcMain.handle('forward:hosts-port', () => forwarder?.hostsPort() ?? null)

// A preview pane's session sends every request through its workspace's
// listener, which tunnels loopback into the workspace and refuses anything
// else on this machine (docs/port-forward-tunnel.md "The desktop preview
// pane"). `<-loopback>` stops Chromium sending loopback direct. The pane
// loads nothing until this answers, so its first request is proxied.
const previewProxies = createPreviewProxies(
  (workspaceId, port) => forwarder?.route(workspaceId, port) ?? Promise.resolve(undefined),
)
ipcMain.handle('preview:route', async (e, workspaceId: unknown) => {
  if (e.sender !== win?.webContents || typeof workspaceId !== 'string' || !/^[\w-]{1,64}$/.test(workspaceId)) return false
  const port = await previewProxies.portFor(workspaceId)
  await session.fromPartition(previewPartition(workspaceId)).setProxy({
    proxyRules: `socks5://127.0.0.1:${String(port)}`,
    proxyBypassRules: '<-loopback>',
  })
  return true
})

// A hidden preview pane's lifecycle (preview-lifecycle.ts), for guests the
// asking window embeds.
const previewGuestOf = (sender: WebContents, id: unknown): WebContents | undefined => {
  const guest = typeof id === 'number' ? webContents.fromId(id) : undefined
  return guest?.getType() === 'webview' && guest.hostWebContents === sender ? guest : undefined
}
ipcMain.handle('preview:set-frozen', (e, id: unknown, frozen: unknown) => {
  const guest = previewGuestOf(e.sender, id)
  return guest ? setPreviewFrozen(guest, frozen === true) : false
})
// Edit > Find, reached when the focused page leaves Cmd/Ctrl-F unhandled
// (menu.ts): a preview's page opens that pane's find bar.
function findInFocusedPreview(): void {
  const focused = webContents.getFocusedWebContents()
  if (!win || !focused || !previewGuestOf(win.webContents, focused.id)) return
  win.webContents.send('preview:find', focused.id)
}
ipcMain.handle('preview:can-discard', (e, id: unknown) => {
  const guest = previewGuestOf(e.sender, id)
  return guest ? canDiscardPreview(guest) : false
})
// Watched only while the window's page has a hidden preview to discard.
let stopPressureWatch: (() => void) | undefined
ipcMain.on('preview:watch-memory-pressure', (e, on: unknown) => {
  if (e.sender !== win?.webContents) return
  stopPressureWatch?.()
  stopPressureWatch = on === true ? watchMemoryPressure(e.sender) : undefined
})

// Preview <webview> guests stay on loopback; new windows and off-loopback
// navigations open in the system browser instead.
app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() !== 'webview') return
  trackPreviewGuest(contents)
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (e, url) => {
    if (!isAllowedPreviewUrl(url)) {
      e.preventDefault()
      if (/^https?:/.test(url)) void shell.openExternal(url)
    }
  })
})

async function boot(): Promise<void> {
  // A connection held across a sleep is often dead without either end being
  // told, so reconnect on wake rather than waiting out the heartbeat.
  powerMonitor.on('resume', () => events?.reconnect())
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate(findInFocusedPreview, process.platform)))
  applyTheme(parseTheme(await fs.readFile(themeFile, 'utf8').catch(() => null)))
  // Before the window, whose server may take a while to answer.
  createTray()
  // A failed boot still shows the Servers page, so the shell keeps running.
  await openWindow()
}

void app.whenReady().then(boot)

// Dock icon click (macOS) and tray both reopen the hidden window.
app.on('activate', () => showWindow())

// Stay in the tray; quitting is explicit (tray Quit, or the menu's Quit).
app.on('window-all-closed', () => { /* stay in the tray */ })

/*
 * A setup's commands run in their own process group, so quitting would
 * leave one running with no reader for its output, to die at whatever
 * point it next writes. Quit asks first, and cancels the setup cleanly.
 */
app.on('before-quit', (e) => {
  if (setup.current()?.phase === 'running' && !quitCancelsSetup) {
    e.preventDefault()
    void dialog.showMessageBox({
      type: 'warning',
      buttons: ['Keep running', 'Cancel setup and quit'],
      defaultId: 0,
      cancelId: 0,
      message: 'A setup is still running',
      detail: 'Quitting cancels it. Run it again later to pick up where it stopped.',
    }).then(async ({ response }) => {
      if (response !== 1) return
      quitCancelsSetup = true
      await setup.cancel()
      app.quit()
    })
    return
  }
  quitting = true
  events?.stop()
  events = null
  authDaemon.stop()
})
