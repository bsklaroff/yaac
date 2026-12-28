import { contextBridge, ipcRenderer } from 'electron'
import { env } from '@yaac/shared/env'

/**
 * The IPC surface the renderer gets. contextIsolation keeps ipcRenderer
 * itself out of the renderer.
 */
contextBridge.exposeInMainWorld('yaacWindow', {
  // This app's build, which the SPA sends with feedback (docs/feedback.md).
  app: { kind: 'desktop', version: env.version, gitCommit: env.gitCommit },
  // Open a URL in the system browser (the preview's "open external" action).
  openExternal: (url: string) => ipcRenderer.send('window:open-external', url),
  // The page has something to show, so whatever covers it can go
  // (docs/first-load.md "In a native shell").
  ready: () => ipcRenderer.send('window:ready'),
  // The app's theme, which the page draws in from its first paint, and a
  // choice of another. Undefined until one has been made.
  theme: ipcRenderer.sendSync('window:theme') as string | undefined,
  setTheme: (theme: string) => ipcRenderer.send('window:set-theme', theme),
  // Show the shell's Servers page (the SPA's Servers button and server badge).
  showServers: () => ipcRenderer.send('window:show-servers'),
  // Hide the macOS traffic lights while a dialog covers them.
  setWindowButtonsVisible: (visible: boolean) => ipcRenderer.send('window:set-buttons-visible', visible),
  // Follow where the app routes workspace hostnames (null when it does
  // not): called with the current port, then on every change. Returns an
  // unsubscribe.
  onHostsPort: (cb: (port: unknown) => void) => {
    const listener = (_e: unknown, port: unknown): void => cb(port)
    ipcRenderer.on('forward:hosts-port', listener)
    void ipcRenderer.invoke('forward:hosts-port').then(cb)
    return () => { ipcRenderer.removeListener('forward:hosts-port', listener) }
  },
  // Route a workspace's preview session into that workspace; resolves true
  // once its first request would be.
  routePreview: (workspaceId: string) => ipcRenderer.invoke('preview:route', workspaceId),
  // A hidden preview pane's lifecycle, for the <webview> guest with this
  // webContents id (preview-lifecycle.ts).
  setPreviewFrozen: (id: number, frozen: boolean) => ipcRenderer.invoke('preview:set-frozen', id, frozen),
  canDiscardPreview: (id: number) => ipcRenderer.invoke('preview:can-discard', id),
  // Called with a preview guest's webContents id when Cmd/Ctrl-F is pressed
  // in its page and the page leaves it unhandled (menu.ts). Returns an
  // unsubscribe.
  onPreviewFind: (cb: (id: number) => void) => {
    const listener = (_e: unknown, id: number): void => cb(id)
    ipcRenderer.on('preview:find', listener)
    return () => { ipcRenderer.removeListener('preview:find', listener) }
  },
  // Called on each check that finds critical memory pressure, which the main
  // process makes only while subscribed. Returns an unsubscribe.
  onMemoryPressure: (cb: () => void) => {
    const listener = (): void => cb()
    ipcRenderer.on('preview:memory-pressure', listener)
    ipcRenderer.send('preview:watch-memory-pressure', true)
    return () => {
      ipcRenderer.removeListener('preview:memory-pressure', listener)
      ipcRenderer.send('preview:watch-memory-pressure', false)
    }
  },
})

// The Servers page's bridge (servers-page.ts). The main process answers it
// for that page alone and re-validates every payload (server-switch.ts).
contextBridge.exposeInMainWorld('yaacServer', {
  switchTo: (selection: unknown) => ipcRenderer.invoke('server:switch', selection),
  addRemote: (url: string) => ipcRenderer.invoke('server:add-remote', url),
  // Abandon the connect under way, whichever of those made it.
  cancelConnect: () => ipcRenderer.invoke('server:cancel-connect'),
  remove: (selection: unknown) => ipcRenderer.invoke('server:remove', selection),
  // Deselect the selected server (`yaac remote disconnect`).
  disconnect: () => ipcRenderer.invoke('server:disconnect'),
  // The saved servers that do not answer or refuse this device, and why.
  serverHealth: () => ipcRenderer.invoke('server:health'),
  // "Back" to the server the page was opened over, by re-running the boot
  // flow against the current `server.json`.
  back: () => ipcRenderer.invoke('server:back'),
  // Start or stop one of this machine's servers (`yaac server start`, or
  // `yaac cluster start` for scope 'cluster'); a start lands on it.
  startLocal: (scope: unknown) => ipcRenderer.invoke('server:start-local', scope),
  stopLocal: (scope: unknown) => ipcRenderer.invoke('server:stop-local', scope),
  // This Mac's installs and the setup under way (local-setup.ts).
  localState: () => ipcRenderer.invoke('server:local'),
  // Run one of the main process's fixed setups, named by its scope alone.
  setupLocal: (scope: unknown) => ipcRenderer.invoke('server:setup', scope),
  cancelSetup: () => ipcRenderer.invoke('server:setup-cancel'),
})
