# Mobile layout

Below 767px wide, the webapp's three desktop regions (project rail, workspace
list, pane) become three full-screen views the user moves through:
**projects → workspaces → pane**. Above that width nothing changes.

## The breakpoint

`packages/frontend/src/lib/viewport.ts` defines `MOBILE_QUERY`
(`max-width: 767px`) and `useIsMobile()`. The check is width-only, not
`pointer: coarse`, so a narrow desktop window gets the mobile shell too, which
lets a Playwright script drive it. 767px is Tailwind's `md` boundary, so
`max-md:` utilities mean the same thing. Keep them in step.

(`loadViewMode`'s 1024px default is unrelated: it decides how the pane splits.)

## Screen state

`mobileScreen` lives in the ui store, persisted under `yaac.mobilescreen.v1`.
The desktop layout never reads it.

It is stored rather than derived from the selection, because the app fills
the pane on its own whenever something other than a tap empties the
selection (a project switch, a deleted workspace). A derived screen would
then skip the user past the workspace list on every project tap. So the
screen moves only on user intent, and the store has a separate action for the
app's own choices:

| A tap goes through | The app choosing goes through |
|---|---|
| `setActiveProject` → `workspaces` | `resolveActiveProject` (no move) |
| `selectWorkspace` → `pane` | `autoSelectWorkspace` (no move) |
| `openWorkspace` → `pane` (tray/notification jump, just-created workspace) | — |
| `openNewWorkspace` → `pane` (the +, Alt+N, a draft or queued row) | — |
| `openRoutine` → `pane` (a routine row, or a run's "from" link) | — |
| `openHome` → `workspaces` (the rail's or projects screen's Home) | — |
| `selectHomeWorkspace` → `pane` (a session picked on Home) | — |

An eslint rule allows `autoSelectWorkspace` only in `App.tsx`, the store and
the delete flow (`lib/stopWorkspaceFlow.ts`, which selects the row below a
deleted open workspace). Calling it from a component is a lint error.

A shared `?project=…&workspace=…` link is read straight into the initial
state by `loadSelection`, bypassing `openWorkspace`. So `defaultMobileScreen`
starts on the screen the params point at, but only when no screen is saved.
Both conditions matter: `persistSelection` mirrors the selection into the URL
on every change, so after any use the params are always there, and on their
own they would send every reload to the pane.

`selectWorkspace(null)` is a deselect (dismissing a failed provisioning row)
and does not move. Removing the active project falls back to `projects`.

So a cold load with nothing persisted lands on the project list, even with
one project, because nobody chose it.

## Hide with visibility, never display

All three screens stay mounted and laid out. `MobileScreenLayer` hides the
inactive ones with `invisible pointer-events-none` plus `inert`.

This is required for correctness. `WorkspaceView` positions each terminal by
measured pixels (a `ResizeObserver` feeds `computeColumns`). Under a
`display: none` ancestor every rect collapses to zero, and returning would
cost a full resize round-trip to the workspace. `visibility: hidden` keeps the
box measured.

The shell is not a translated `300vw` strip either, despite the easy slide
animation: a transformed ancestor becomes the containing block for
`position: fixed` descendants, silently moving any non-portaled overlay.

The three regions keep the same slots in App's JSX on both sides of the
breakpoint, so the pane's wrapper `<div>` only changes class. That keeps
`WorkspaceView` and its kept-alive terminals mounted when a phone rotates to
landscape (844px, past the breakpoint).

## Back navigation

`lib/mobileHistory.ts` mirrors the screen into browser history: moving
forward pushes an entry, and `popstate` reads the screen back. The header
chevron calls `goBackScreen()`, which pops, so the chevron, Android back and
the iOS edge swipe are one navigation.

- **Depth lives on the entry** (`yaacDepth`), not in a counter. `popstate`
  also fires going forward, so a counter decremented on each pop undercounts
  after back-then-forward, and the chevron then duplicates entries.
- **No "came from popstate" flag.** After a pop the entry's screen and the
  store's already agree, so the sync effect returns early by itself. A flag
  can be left set when a pop lands on a same-screen entry (the store write is
  a no-op), and then swallows the next real push, making back skip a screen.
- **Cold load.** If the app restored, say, `pane` from localStorage, that
  entry is depth 0 and `history.back()` would leave the app. The chevron
  instead goes up one level by replacing the entry.
- **Deep jumps** (`openWorkspace` from a notification) push one entry, so back
  returns to where the user was, not through a list they never saw.

`persistSelection` updates the URL with `replaceState` and keeps the existing
state object, so the stored screen survives.

## The screens

**Projects** is Home, then a list of named rows. The rail's tiles only work
beside what they scope; alone they would be a column of unlabelled letters.
Rows use the rail's `YProjectTile`, so a project shows what is going on in it
the same way, and what the desktop keeps in the logo menu (switching user,
adding a project, feedback, server health, settings) renders as rows. So
does `ServersButton` inside the iPhone app (ios/README.md), naming the
connected server, since this screen has no status row for the server badge.

**Workspaces** reuses the desktop sidebar's `WorkspaceList` as is, so the
Workspace tab's order matches the Alt+K/J cycle order. Opening Home (`openHome`) lands here
too, on every project's sessions by status (`HomeSessionList`), titled
Inbox. It sits under a mobile header with the project's name (a link to
its settings) and new-workspace, over the sidebar's status row (usage,
and the server badge inside the iPhone app) and its Workspace / Workflow /
Site tabs. Touch has no hover, so below `md` each
row's rename, group and delete actions are always shown and finger-sized, and
the title's hover marquee is off. Dragging rows between groups is mouse-only
(a preventDefault on pointerdown would fight scrolling); the group dialog's
"move it to" list covers touch.

**Pane** is `WorkspaceView` with a back chevron in place of the sidebar toggle:

- **Tabs mode is forced** at render, never written to the store, so a desktop
  tiles preference survives opening the server on a phone. Tabs are not
  draggable, which also avoids a drag vs. scroll conflict.
- **The header takes two lines.** The first holds the title, the warning
  badges and the `⋯` menu (`PaneMenu`), which also lists Preview (in the
  iPhone app). The second holds the git status, with the chips (timeout,
  volume, a release's site, containerless) at its right end.
- **Eager attach drops to 2** (from 12). Each pre-attached pane is a live PTY
  stream; twelve suits a desktop on a LAN, not a metered radio. Either way
  they take turns after the pane being shown (docs/first-load.md).

## Terminals and the soft keyboard

`#root` is `position: fixed` at `var(--app-top, 0px)` with height
`var(--app-height, 100dvh)`. On mobile, `useVisualViewportHeight` sets both
from `window.visualViewport`.

- **Height.** A soft keyboard shrinks the visual viewport but not the layout
  viewport, so sizing to the layout viewport would hide the terminal's bottom
  rows. Sizing to the visual viewport makes the pane's `ResizeObserver`, and
  so the PTY's row count, match what is on screen. The viewport meta also sets
  `interactive-widget=resizes-content`, which shrinks the layout viewport
  where supported.
- **Offset.** iOS does not support that, and its keyboard also slides the
  visual viewport: focusing the chat composer scrolls it into view and never
  scrolls back. The app is then the right size but sits above the visible
  area, with page background and a draggable gap below. `--app-top` is that
  slide, so the fixed root covers the visible area exactly.
- **Zoom.** A pinch-zoom pans the visual viewport too, but that pan is the
  user's. So the hook publishes `0` while `scale` is above 1.01. The margin
  exists because a browser may leave `scale` slightly off 1 after a pinch, and
  a strict `> 1` would switch the keyboard fix off for good.
- **Home indicator.** iOS keeps reporting the indicator's inset while the
  keyboard is over it, which would leave an empty strip above the keyboard.
  The hook publishes the height the keyboard covers as `--app-covered`, and
  `safe-area-inset` takes it off the bottom inset.

A fixed root is not a containing block for fixed descendants (only transforms
and similar create one), so overlays still position against the viewport.
`html` and `body` are `overflow: hidden; overscroll-behavior: none`: every
scroll belongs to a pane, never the page.

A phone keyboard lacks Esc, Tab, Ctrl and arrows, which every agent TUI needs,
so a mobile terminal pane gets `TerminalKeyBar`. It is a sibling of the
measured area, not an overlay, so its height comes out of the terminal's.
Keys fire on `onPointerDown` with `preventDefault`, so pressing one does not
move focus out of xterm and dismiss the keyboard. The bar reaches the PTY
through `lib/ptyInput.ts`, a registry of mounted panes (the socket is private
to its `WorkspaceTerminal`). The sender goes through xterm's `input()`, the
same path as a real keypress.

An `acp` workspace needs none of this: its pane is a chat composer
(docs/agent-modes.md), which makes it the mode that works best on a phone.

## The chat composer

`WorkspaceChat` has four rules for narrow screens, on top of the 16px minimum
below:

- **Moving to the pane does not focus the input.** On desktop it does (a
  tab click, a pane shortcut, a workspace switch), so typing works without a
  click. On a phone, focus raises the soft keyboard and iOS's
  form accessory bar, which cover most of the conversation, so the user taps
  the input when they want to write. Terminal panes, the Files and Changes
  panes' filters, and a file opened from a chat link skip focusing on open
  for the same reason. The check is `focusRaisesKeyboard()`: unlike the
  shell, it also covers a touch-only device past the breakpoint (a
  landscape phone, a tablet), which has the desktop layout but the soft
  keyboard.
- **The message list is `break-words`.** `overflow-wrap` is inherited, so one
  class covers every row. Agents print SHAs and URLs with no break
  opportunities, and one is enough to make the conversation scroll sideways.
  Fenced code keeps its own horizontal scroller instead.
- **The input grows with the message**, from its `scrollHeight` in a layout
  effect, up to a max height where it scrolls again.
- **The list stays pinned when the pane shrinks.** A scroller keeps its
  `scrollTop` when its box shrinks, so opening the keyboard would push the
  latest messages out of view. A `ResizeObserver` re-pins it, but only if the
  reader was already at the bottom.

## No text control under 16px

Mobile Safari zooms the page when a control with text under 16px takes focus,
and never zooms back out. It looks like a layout bug (the pane runs off the
right and the shell pans under a finger). The app's type scale is `text-xs`
and `text-[11px]`, so every input is affected.

Below the breakpoint, `index.css` sets `input, textarea, select, .cm-content`
to 16px (`.cm-content` is CodeMirror's contenteditable, which zooms the same
way). It is one global rule because the failure is silent and a per-control
utility would be forgotten. It beats Tailwind utilities because those are in
`@layer utilities`, and unlayered rules outrank layers. It does not beat
CodeMirror's own theme rules (unlayered and more specific), so an
`EditorView.theme` that sets a content font size would bring the zoom back. The
file pane's text size on phones is a `transform: scale` over a 16px editor
for this reason (docs/file-editor.md, "Text size").

The same rule sets `min-width: 0`. A flex or grid item's minimum width is its
intrinsic width, which just grew, so a row holding the input would stop
shrinking and push its submit button off screen. It is global because some
affected rows (the remote-server form, desktop app only) are not reached by
the Playwright sweep.

## Scrolling a terminal by touch

`lib/touch-scroll.ts` makes a swipe scroll a terminal pane. xterm has no touch
handling (its viewport uses transforms, not a native scroller), and browsers
generate no wheel events from a touch pan, so the wheel path
(`lib/wheel-pacing.ts`) never fires.

Where the swipe goes follows the wheel (docs/terminal-mirror.md). If the
pane's app tracks the mouse (every agent's fullscreen TUI), the
app holds the transcript, and the handler turns finger travel into the same
SGR wheel reports the mouse sends, one per five cell-heights, which keeps
content roughly under the finger. Otherwise the history is in xterm's own
scrollback, and the travel scrolls it locally, one line per cell height. The
mode is read when the gesture starts.

A flick keeps gliding after the finger lifts. The release velocity comes from
the last 100ms of event timestamps (so queued moves on a busy thread do not
read as fast) and decays with iOS's 500ms time constant. The glide starts at
most at about one report per frame, so it cannot outrun the app. A frame more
than 100ms late (backgrounded tab, locked phone) ends it. Touching the pane
stops a glide, and that touch's touchend is canceled so it is not also a tap.

- `.xterm` has `touch-action: none` (`index.css`). A touchmove the browser
  has claimed for panning can no longer be canceled, and canceling is the
  whole mechanism. `pinch-zoom` would keep two-finger zoom, but how long a
  gesture stays cancelable then varies by engine; `none` has no race.
- The gesture is claimed only past 8px, so a tap stays a tap: the browser
  still generates the click that `patchClickForwarding` passes to the TUI. A
  swipe cancels that click.

## Chrome

The viewport meta sets `viewport-fit=cover`, and `safe-area-inset` keeps
content clear of the notch and home indicator. Each phone screen has it, and
so does the shell's container in the desktop layout, which a notched phone
gets in landscape (it is wider than `md`). The insets are transparent
borders, which an element's background paints under, so each screen's own
colour reaches the display's edges instead of ending in a strip of the
shell's. The top border is 6px short of the inset: the mobile top bars are
48px tall around 36px controls, and the full-screen dialogs below are padded,
so their empty top edge may sit in the safe area while their controls start
at its line. The bottom border is 12px short, the space under the chat
composer, so the two do not add up to a gap. It keeps at least 16px, since the
indicator covers 8–13px from the edge: portrait's 34px inset becomes 22px, and
landscape's 21px becomes 16px. Off a notched device every inset is 0.

Dialogs are portaled to `<body>`, outside the shell, so `Modal`'s large
variants clear the insets themselves: full screen they take the same
transparent border (`max-md:safe-area-inset`, a Tailwind utility so it takes
variants), and in the desktop shapes their margins grow by the insets.

Below `md`, fixed-size dialogs go full screen. Settings (full screen on
every width) turns its left nav into a scrolling row of chips, and an
image build's page (a full-window sheet) goes edge to edge.

Settings' Skills section is a list/detail layout, and a 20rem list leaves
the detail a few dozen pixels at 390px. `components/MasterDetail` is its
body: side by side above `md`, one at a time below it (the list until
a row is tapped, then the detail with a back chevron).

- **The hidden side uses `max-md:hidden`** (`display: none`). Here that is
  right: the visible side needs the full width, and nothing in these views
  measures itself while hidden.
- **The list keeps its scroll and query** across drill-down and back, since
  both sides stay rendered. What the detail keeps is up to the caller
  (Skills remounts its detail each time).
- **`detailOpen` means "the user picked a row"**, not "a row is selected".
  Each view auto-selects its first row so the desktop detail is never
  blank; below the breakpoint that auto-pick is skipped. Only reads may ride
  on the auto-picked row.

Stopped workspaces are a section of the workspace list rather than an
overlay. Tapping one selects it like any row, so on a phone it opens the
pane screen, which shows it read-only.

Elsewhere, no row of controls may assume desktop width. `min-width: 0` stops
overflow, but fitting is not usable: Settings' add-git-credential row stacks
below `md` because its token field would be about 70px wide.

## Testing

Unit tests in `packages/frontend/test/`: `viewport.test.ts`,
`mobile-nav.test.ts` (the tap vs. app-choosing split; the
`autoSelectWorkspace` case is the regression this design prevents),
`mobile-shell.test.tsx` (layer visibility, history stack),
`master-detail.test.tsx` (both panes stay mounted, one hidden below `md`),
`workspace-list.test.tsx`, `pty-input.test.ts`,
`terminal-key-bar.test.tsx`, `touch-scroll.test.ts`.

**Layout is not covered by CI.** jsdom has no layout engine, so the geometry
this design depends on is checked only by standalone Playwright scripts in
`test-playwright-scripts/`. Nothing in `pnpm test` runs them, so a regression
there passes CI. Run the relevant one by hand after changing what it covers:

| Script | Checks |
|---|---|
| `mobile-shell-test.js` | walks the phone shell on a live workspace: hidden layers still measure full-viewport and stay inert, the key bar sits below the terminal, back/forward, the overlays' master/detail width, overflow, 32px targets and scroll survival, the font size of every control it opens (read the inventory: a control never reached passes vacuously), a faked keyboard and pinch-zoom against `#root`, and the pane surviving a widen. Re-run after changing `MobileScreenLayer`, `MasterDetail`, `useVisualViewportHeight` or `WorkspaceView`'s layout math. |
| `acp-chat-mobile-layout-test.js` | on a live `acp` workspace, sends an unbreakable token and measures overflow, input font size and growth. Uses the built app, since `React.StrictMode`'s dev double-mount makes the second ACP socket displace the first. |
| `xterm-touch-scroll-test.js` | real touch input on a real `mouse on` tmux: cancelable gesture, suppressed click, actual scrolling. Needs no cluster. |
