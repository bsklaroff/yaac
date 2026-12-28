import type { nativeTheme } from 'electron'

/**
 * The app's theme. Chosen on any server's page, which hands it over
 * (`setTheme` in the preload), and applied to every page the app shows
 * through `nativeTheme.themeSource`, so switching servers keeps it. Null
 * until the first page says.
 */
export type ThemePref = typeof nativeTheme.themeSource

/** A theme from a renderer or the file it is kept in; anything else → null. */
export function parseTheme(raw: unknown): ThemePref | null {
  return raw === 'system' || raw === 'light' || raw === 'dark' ? raw : null
}

/** What the SPA's frame is drawn in (`--bg-shell`, `--bg-surface` and
 *  `--line` in the frontend's tokens.css), light then dark, for the pages
 *  the shell draws itself. */
export const FRAME = {
  shell: ['#F6F6F5', '#18181B'],
  surface: ['#FFFFFF', '#202023'],
  line: ['rgb(0 0 0 / 0.08)', 'rgb(255 255 255 / 0.08)'],
} as const

/** A `FRAME` colour in CSS, following the page's color scheme. */
export function frameColor(name: keyof typeof FRAME): string {
  return `light-dark(${FRAME[name].join(', ')})`
}

/** The native window background, visible at the edges during a resize and
 *  under the rounded corners, and before a page has drawn. */
export function backgroundColorFor(dark: boolean): string {
  return FRAME.shell[dark ? 1 : 0]
}
