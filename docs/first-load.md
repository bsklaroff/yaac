# First load

What the webapp shows from the moment a page starts loading until its first
view, what makes that quick over a slow link, and how the desktop and iPhone
apps switch servers without showing the steps in between.

Three rules shape it:

- **Nothing untrue is painted.** No screen says anything about the server
  (no projects, no workspaces, disconnected) before the server has said it.
- **One reveal.** The page goes from a neutral frame to the real view once.
- **The pane being looked at loads first.** Background work waits for it.

## The frame and the gate

`index.html` carries a static frame (`#boot`): the rail, sidebar and pane as
empty columns, at the width the sidebar was left at, or one blank screen on
a phone. It paints with the HTML, before any script. Its caption
("Connecting to …") is invisible for the first second, so a quick load never
shows words.

An inline script in the same file sends the first two requests at once,
while the bundle downloads: `GET /api/whoami` and the `/api/events` socket.
The app picks both up (`lib/early.ts`), so the first view needs one round
trip after the bundle rather than three after it.

`useBoot` (`lib/boot.ts`) decides what the page is:

| Phase | What shows |
|---|---|
| `connecting` | the frame |
| `starting` | the frame, captioned "The server is starting…" |
| `unreachable` | after 8 s without an answer, a notice with Retry; the page keeps asking |
| `refused` | the server's own reason: it will not identify this device, or its start was refused (`START_REFUSED`) |
| `ready` | the workspace UI |

`Shell` mounts only in `ready`, so everything below it can rely on having a
snapshot. An events socket whose server or network vanished stays open and
silent, so `useEvents` dials again every so often until the stream is live. A
page that was `starting` therefore turns `unreachable` too once a fresh dial
goes unanswered.

`ready` needs whoami (which also carries the caller's shortcut
rebinds, so no key works differently at first), a snapshot that is not
`settling`, and, when the selected workspace is not running, up to 500 ms for
its stopped record, so the page does not open on another workspace first.
Panes then connect in view, each saying so itself.

Requests that are not part of the first view, such as reporting the time
zone, go out after the reveal. So do the background attaches: `useEagerCount`
adds one workspace each time a pane has shown its first content, or every two
seconds if none does.

## A server that has just started

A restarted server listens before it knows its workspaces: the driver has yet
to list them, and until a workspace's watcher has looked, its agents read as
waiting. Snapshots taken in that time have `settling: true`
(`runtime/status/settling.ts`), and `/api/health` answers `ready: false`. It
ends when the driver has listed them all and every workspace's agents have been
classified. It never ends before the listing, however long the work ahead of
that takes, since the list could still be missing workspaces. After it,
settling lasts at most 15 seconds, for a workspace that cannot be reached.

The k8s driver has listed them once its caches hold their first lists, or
after 10 seconds without them. That is not yet `attached`, which starts the
reconcile loop and the queue: those also wait for the image registry, which
can take minutes after a node restart and which no client needs.

A client keeps what it was showing until a snapshot without `settling`: a new
page its frame, an open one its last view, marked as disconnected. The CLI,
the desktop app's badge and its forwards skip such snapshots too
(`parseSnapshotMessage`).

The first snapshot of a connection goes through the same queue as broadcasts
(`EventHub.add`), so a newer one can never be overtaken by it. If it cannot
be built the server closes the socket, and the client's backoff asks again.

## The bundle

The build splits the script along two seams, both through `later` and
`laterModule` (`lib/later.tsx`): what uses CodeMirror (the file panes,
diffs, highlighting) and the settings dialog. The first view needs neither.
`loadLater` fetches both once the page is idle after the reveal, so opening
one waits on nothing, and a part used before it has arrived draws when it
does. The files are fetched as plain files first, by the names the build
leaves in `index.html` (`laterFiles` in `vite.config.ts`), and imported only
once all are there: a browser may remember a failed `import()` for the life
of the page, while a failed fetch can be tried again. A part in use whose
files will not come says so and keeps trying. eslint refuses any other dynamic import in the frontend. The component
catalog is a third chunk, which only `?catalog` loads.

Terminals and chat are not split out, since nearly every load shows one of
them and would wait for one more request.

Dependencies are in chunks of their own (`vendor`, and `vendor-later` for
those only later chunks use), because each build stamps its commit into the
app's chunk and so renames it. After a server upgrade a browser downloads the
app's own code again but not its dependencies'. zod is among the later ones:
schemas live in `@yaac/shared/schemas` and `@yaac/shared/step-graph`, apart
from the types and constants the webapp imports. Importing either from code
the first view uses would bring it back.

The build writes a brotli copy beside every script and stylesheet
(`precompress` in `vite.config.ts`), which the static route sends to a
browser that accepts it. Browsers accept brotli only over https and on
loopback, which is every way a server is reached.

| Path | `Cache-Control` | Why |
|---|---|---|
| `/` | `no-cache` | names the current build's files, so it is asked for on every load |
| `/assets/*` | `public, max-age=31536000, immutable` | a file's name is a hash of its content, so a reload never asks again |

A missing asset carries no cache header, so an answer from the middle of an
upgrade is not kept.

## In a native shell

A shell loads the page the server serves, and shows something else while it
does. The page tells it when to stop, through `window.yaacWindow`
(`lib/platform.ts`):

- **`ready()`** is called at the reveal, and when the page shows a notice
  instead (`unreachable`, `refused`), since that is also worth seeing. A
  shell keeps what it was showing until then. It uncovers the page anyway
  after 10 seconds, so one that never calls, because its script failed or an
  older server sent it, is still seen.
- **`theme` and `setTheme()`.** In a shell the theme belongs to the app, not
  to each origin's storage: the page starts in `theme` and reports every
  choice, and the shell applies it to all it shows. Switching servers so
  never switches palette. Every other preference (sidebar width, text sizes,
  layouts) stays with its origin, as in a browser.

On the desktop, the window opens on a splash drawn like the frame, and a
switch stays on the Servers page, whose clicked row says "Connecting…" and
offers Cancel, until the next server's page is ready
(docs/server-selection.md "The desktop shell"). The iPhone app loads the next
page behind the list and the page being left (ios/README.md).

## Measuring it

The page records when it reached each step, in milliseconds since it began
loading (`lib/bootMarks.ts`): `script` (the HTML has run), `whoami`,
`snapshot`, `reveal`, and `pane` (the first terminal or chat has content).
They go with each feedback report (docs/feedback.md).

`test-playwright-scripts/first-load-filmstrip.js` films a load of a running
server, cold and warm, on a fast link and a slow one, at desktop and phone
widths. It prints the marks, the bytes and the distinct screens each load
went through, and fails if a load shows anything between the frame and the
view, or a warm one downloads an asset.
