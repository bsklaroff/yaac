/**
 * What the desktop shell shows before any server's page: the splash (a
 * data: URL, so no bundled assets or renderer build exist at all), and the
 * shape a failure takes on its way to the Servers page (`#servers-page`).
 */
import { frameColor } from '#theme-bg'

export interface LaunchError {
  title: string
  /** Verbatim machine output (e.g. `yaac server start` stderr). */
  detail?: string
  /** Recovery instructions. */
  hint?: string
}

/**
 * What the window shows until a server's page takes over: the same empty
 * frame that page opens on (the frontend's index.html), at its default
 * widths, so the one replaces the other unnoticed. Its word waits a second,
 * so a quick start never shows it.
 */
export function splashHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Yaac</title>
    <style>
      :root { color-scheme: light dark; }
      body { margin: 0; background: ${frameColor('shell')}; }
      div { position: absolute; inset: 0; box-sizing: border-box; border: 0 solid ${frameColor('line')}; }
      .rail { right: auto; width: 45px; border-right-width: 1px; }
      .pane { left: 301px; border-left-width: 1px; background: ${frameColor('surface')};
              display: flex; align-items: center; justify-content: center; }
      .bar { bottom: auto; height: 44px; border-bottom-width: 1px; -webkit-app-region: drag; }
      p { font: 14px system-ui, sans-serif; color: light-dark(#6A6A69, #97979A); animation: late 0s 1s both; }
      @keyframes late { from { visibility: hidden } to { visibility: visible } }
    </style>
  </head>
  <body><div class="rail"></div><div class="pane"><p>Connecting…</p></div><div class="bar"></div></body>
</html>`
}

export function splashUrl(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(splashHtml())}`
}
