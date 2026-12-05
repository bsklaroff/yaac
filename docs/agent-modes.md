# Agent modes: `tui` and `acp`

A workspace runs coding agents, each in a session of its own
(docs/sessions.md). How the server talks to a session's agent is its
**mode**, and one workspace can run sessions of both:

| | `tui` | `acp` |
|---|---|---|
| What runs | the tool's own terminal UI | the tool's ACP (Agent Client Protocol) adapter, JSON-RPC over stdio |
| Server sees | tmux control-mode notifications | `session/update` notifications |
| Browser sees | PTY bytes in xterm.js | structured messages in a chat pane |
| Status from | pane titles / rendered content | prompt-turn boundaries |
| Conversation ids from | a pane option the tool's reporter sets | `session/new`'s reply |

Mode is independent of the tool: it picks the protocol, not the agent. Every
tool has an adapter, listed in `ACP_ADAPTERS` in `@yaac/shared/types`. The
image install, the host preflight, the launch command and the create form's
Terminal / Chat dropdown (remembered per agent, see
docs/permission-modes.md) all read that one table:

| tool | adapter | notes |
|---|---|---|
| claude | `claude-agent-acp` | bundles its own SDK |
| codex | `codex-acp` | drives `codex app-server` (the CLI on PATH, via `CODEX_PATH`), so the CLI must be installed too |
| opencode | `opencode acp` | a subcommand of the CLI |
| pi | `pi-acp` | drives `pi --mode rpc`, so the CLI must be installed too; yaac's patch adds `--approve`, so pi trusts the project and loads its `.pi/` and `.agents/skills` as the TUI does |
| omp | `omp acp` | a subcommand of the CLI (its release binary, behind a wrapper: `dockerfiles/agent-patches/omp-homes.js`), taking the TUI's flags: the posture's approval mode and the model |

Each file a Node program opens is slow under gVisor, so the workspace image
starts the Node adapters from one file: `dockerfiles/Dockerfile.tools`
bundles claude-agent-acp and pi-acp with esbuild after patching them, and
links `codex` to its native binary rather than npm's Node shim. Compiling an
adapter is a good part of its start, so the two bundles and codex-acp
(published as one file already) start behind an entry
(`dockerfiles/agent-patches/bundle-entry.mjs`) that turns on Node's compile
cache in a folder beside it, and the build runs each bundled adapter once,
to its first reply, to fill that folder: a pod's first start of one reads
it, and codex-acp's first start fills its own for later ones. Node names a
cache folder for the uid that wrote it, and a pod runs as the install's
uid, so the entry links the build's folder under its own uid's name. A node
whose CPU gives V8 other features than the build's names its caches
differently: there the first start compiles and later ones read what it
wrote. Host installs run the adapters as npm lays them out, since bundling
would need esbuild on the host.

How the adapters differ is described by per-tool profiles in
`#runtime/agents/acp-adapters.ts`: the argv, the environment that carries a
posture or model, the session mode ids for yaac's postures, whether the
adapter's asks are permission prompts, and whether a message can join a
running turn. These facts depend on each other (a
tool that can't take a model at launch must be sent one over the protocol),
so they live in one table.

`acp` is the better mode on a phone. A chat pane needs only a message list
and a composer, while a TUI needs Esc, Tab, Ctrl and arrow keys, which is why
the mobile layout gives terminal panes an extra key bar
(docs/mobile-layout.md).

## tmux supervises both

tmux is the process supervisor that outlives the viewer. A closed tab, a
dropped connection or a server restart must not kill a turn in progress.

An ACP agent can't run under tmux directly: a PTY would corrupt the protocol,
and a streamd `ctrl` stream kills its child when the socket closes. **acpd**
(`daemons/acpd/`) fills that gap. It runs inside the tmux window, owns the
agent's stdio, and republishes it on a UNIX socket that clients can attach to
and detach from freely.

```
tmux window                                   server
┌─────────────────────────────┐               ┌──────────────────┐
│ acpd ── stdio ── ACP agent  │               │ AcpConversation  │
│   └── /tmp/yaac-acp/<w>.sock│◄─socket dial──┤ (JSON-RPC peer)  │
└─────────────────────────────┘               └──────────────────┘
```

So acpd is to JSON-RPC what tmux is to a PTY. Everything built on "a
session is a tmux window" works unchanged for both modes: launch, restart,
window-close teardown, and workspace GC.

acpd works the same under both drivers. The launch command passes everything
that differs: the socket path, the record path, and `--cwd`, the checkout to
run the agent in (`/workspace` in a pod, a path under the data dir on a
host). A missing cwd fails the spawn with `ENOENT`, the same error as a
missing binary, so the path must be right.

A create whose sessions are all `acp` agents of adapters that read nothing
from the workspace until a conversation opens (`bootsEarly` in the adapter
profiles) opens their windows as its runtime comes up, before its checkouts
are final: the adapters' boot then overlaps the rest of the start. Only
claude's adapter is marked: before `initialize` it reads only managed-policy
settings, and it reads the cwd from `session/new` on. The others (opencode
and omp start whole servers) are unchecked, so their windows open last. The
driver runs the windows' command the moment the workspace's tmux
session exists (`awaitReady`'s `open`): under k8s inside the claim call,
ahead of its wait for the tree (docs/generic-workspace-pods.md "A claim"),
on a host at once. The server holds those conversations' handshakes until
the checkouts are final (`holdAcpHandshakes`): it dials acpd and gets its
hello as usual, but sends `initialize` only once the catch-up with origin
has run, so a conversation opens on the finished checkout. A start that
fails keeps the hold until its unit is torn down. The hold lives in the
server's memory, so a server restarted mid-create loses it: the reaper
keeps the row while its runtime runs, and the new server's watcher
hand-shakes the early windows at once, perhaps before the checkouts are
final. That window is the few seconds a create takes, and is accepted. A
`tui` agent
starts on its opening message as soon as it is up, so its window opens last,
as does every window of a restart, whose checkouts are restored first.

## The driver interface

`agentDriver(mode)` in `#runtime/agents` returns an `AgentDriver` with
`launchCmd(spec)` and `connect(workspace, sink, deps)`. `connect` produces a
stream of `AgentObservation`s (`up`, `down`, `live-agents`, `status`,
`command-channel`, `windows-changed`) for that mode's sessions, which it
reads from `deps.sessions` on every listing of the windows.
`WorkspaceStatusWatcher` connects both modes per workspace and owns what
they need: respawn, backoff, the streamd self-heal, merging their live
agents, and the workspace's window listing, which it re-reads over a
command channel whenever tmux adds, closes or renames a window or the live
agents change, so the snapshot carries it. A watcher lives exactly as long
as the driver reports its workspace running (`StatusWatcherManager.sync`
over the driver's `workspacesChanged`): its retries assume the workspace is
still there, so a driver that stops a workspace without reporting it leaves
the watcher re-dialling a socket nothing serves.

Content is not part of the interface. PTY bytes and ACP events have nothing
in common, and the webapp already picks a renderer from a pane's target
string.

ACP's message shapes live only in `acp-protocol.ts`, which turns every
`session/update` into the closed `AcpEvent` union. A protocol change is made
there and nowhere else.

## Handles

The status store keys an agent's busy/idle state by its **handle**: its
session's window name, in both modes, which under `acp` also names its acpd
socket. The store never knows which protocol produced a status. The
session row holds the same window, which is how a live status joins back to
its session.

## Where history lives

Not in the server. acpd appends every line it relays, in both directions, to
a **record** file on a host-mounted path (`acpLogDir()` in
`@yaac/shared/project-paths`). That file is the conversation's history:

- It is written whether or not anyone is attached, so an unwatched turn is
  still recorded.
- It is in ACP's own format, so replaying it uses the same projection as the
  live path.
- It is on the host, so the server can read it without the pod, including
  after the pod is gone. That is what makes a stopped workspace's
  conversation readable.
- It holds one agent life. acpd starts it afresh, opening with an
  `_acpd/life` line that says when, and the lives before are read from the
  tool's own history (see "Pages and compaction").

Both directions are needed because the agent echoes user messages only when
replaying under `session/load`; without the client's `session/prompt` lines
the record would show no live user turns. Nothing is buffered for an absent
client, and the server keeps no copy.

Every message the server sends carries an id it mints as the message is
accepted (`AcpConversation.prompt`, which every sender goes through: a
pane, `yaac workspace send`, `yaac-mama send`, the opening message), in the
request's `_meta.yaac.messageId`, beside a steer's `_meta.steering`. ACP has
adapters ignore `_meta` they do not know, so the id costs the agent nothing,
and acpd records the line verbatim, so the projection gives the `user`
event it makes from a `session/prompt`, or from a steer once taken, that
`messageId`. A message from a tool's own history has none. The project
webhook pairs turns with these ids (docs/webhooks.md "Pairing replies").

The record also dates its lines, for the times a pane shows beside each user
message and in a "Woken by" caption. ACP messages carry no time, so acpd
writes an `_acpd/time {at}` line right after the life line, and another
before a relayed line once a second has passed since the last: every line
is dated to within a second, at no more than one extra line a second. A
record with no marks shows its messages undated.
The projection stamps `user` and `woken` events with the last mark as `at`.
A `session/load` replay is dated only by marks older than the load request,
because acpd's marks during it say when it was replayed, not when the
conversation happened. The translators that rebuild history from a tool's
own files (`*-acp-replay`) write marks from that history's timestamps, which
are older than their replay, so those messages are dated. A time travels as
epoch milliseconds and the pane formats it in the viewer's own zone, never
the session owner's: the one they pinned in settings, or else their
device's.

Images are the exception to recording lines verbatim. A screenshot is
megabytes of base64, claude repeats each one in a tool result's `rawOutput`
and again in `_meta.claudeCode.toolResponse.file.base64`, and pi sends each
one twice when it replays a tool result, so a few dozen would fill a page of
the record (`PAGE_BYTES`) with base64. acpd parses
each long line, writes every `data` or `base64` string that decodes to a
PNG, JPEG, GIF or WebP to `images/<sha256>` beside the record, and records
`yaac-image:<sha256>` in its place. Other keys, and the `data` of codex's
and pi's `_meta.terminal_output*` shell output, stay verbatim even when they
hold image base64, since the pane renders them as text (a Write's diff, a
pasted prompt, `base64 shot.png`). The projection turns that into an image
event carrying the hash, and a pane loads it from
`GET /workspace/:id/acp-images/:hash`, which serves only a file whose bytes
are one of those four types, since the workspace can write there. Small
images (under about 6 KB) stay inline.

acpd syncs the record (`fdatasync`) after each client line and whenever the
agent's output pauses (at least every 200 ms while it streams). On a byo
install the record is on NFS and the server reads it from another node, and
NFS sends a held-open file's bytes only on close, sync or writeback
(docs/workspace-storage.md "The shared tier on a network filesystem").

### Reading a stopped conversation

`GET /workspace/:id/conversations/:sessionId/transcript?page=` returns one
page of the same `AcpEvent[]` a pane renders (the last page without
`page`), read from files rather than from a running workspace, so the
read-only pane can show a stopped workspace's whole conversation.

- An `acp` conversation's current life is a replay of its acpd record; the
  lives before it are the tool's own history, read as a `tui`
  conversation's is.
- A `tui` conversation has no record, so the tool's own history is
  translated on demand into the `session/update` lines its adapter would have
  sent live, then fed through the same replay as an acpd record. No adapter
  process, pod or credential is involved, and a stopped conversation renders
  the same way it would have looked in an `acp` pane.
  - claude: the server calls `claude-agent-acp`'s `toAcpNotifications` (the
    function its `session/load` uses) over claude's transcript. The package
    exports only its server, so the server loads that module by file path
    from the pinned install.
    The package the server imports must match the version
    `dockerfiles/Dockerfile.tools` installs; a unit test fails if they drift.
  - codex, pi, omp and opencode: their adapters export no translation, so
    yaac carries its own (`codex-acp-replay.ts`, `pi-acp-replay.ts`,
    `opencode-acp-replay.ts`), written against the pinned versions and
    matching what each adapter streams live rather than its `session/load`
    replay, which is lossier. codex reads the rollout and its subagents'
    rollouts; pi its session log, and omp, a fork of pi that keeps pi's log
    format, its own through the same translator; opencode its database (see
    docs/workspace-storage.md, "opencode", for how a sandboxed workspace's
    database is read without the server opening it).
  - A conversation a reader follows live (docs/multi-user.md "Following a
    teammate's conversation") is translated by its tail once per change to
    its files (`followHistory` in `#domain/workspaces`), and a claude
    transcript that only grew is extended rather than translated again
    (`ClaudeTranscriptReplay`), so following a long conversation costs what
    each write added. The transcript route reads afresh each time and keeps
    nothing.

### How content reaches a pane

**Pane content comes only from the record.** The socket carries requests,
replies and the agent's own questions, but no rendered messages. Record and
socket carry the same `session/update` notifications, which have no `id`, so
two copies can't be merged without duplicating or dropping the overlap.

A pane's content is a tail of the record: the first pass delivers the
record's last page and the pane replaces what it held; later passes deliver
only new lines. The cost is polling latency; replies arrive in bursts.

Two events come over the socket because the record can't carry them: turn end
and error, built from a `session/prompt` reply that acpd never sees or from
the adapter's own state report (below). No event comes from both sources, so
nothing is duplicated. The tail is flushed
before either is forwarded, so a turn never appears to end before its last
words.

Those turn events (`turn-start`, `turn-end`, `error`) and the busy flag in the
attach greeting are the only things that move a pane's working indicator.
Messages can't be used for this: `session/load` replays the whole
conversation as live `user` messages, and the record has no boundary to close
them. A pane inferring from content would come back from a restart stuck at
"working…".

acpd starts the record afresh with each agent life. A tail tells the new
life by its `_acpd/life` line rather than by the file shrinking, since a
restart's `session/load` replay can regrow it within one pass, and starts
over: the pane replaces its content.

A restart's `session/load` replays the conversation into the new record,
but not always all of it (pi replays only what followed its latest
compaction), and undated. So the history before the life comes from the
tool's own files instead, cut at the life's start (see "Pages and
compaction"), and the replay contributes only session state: commands,
models and context usage (`RecordOrigin`). Where the tool's history is not
found, the replay is shown as all there is of it.

Every reader holds one page at a time, so memory stays bounded by the page
size whatever the record's. Reading still costs time in the record's size,
which is the workspace's to choose, so a record past 1 GB
(`MAX_ACP_SCAN_BYTES`) is not read at all. The tail reports it once as an
`error` event, so a pane attaching to an oversized record shows why it has
nothing to show rather than an empty conversation, and one following a
record as it crosses the cap says the pane stops there.

The record is named for the conversation, not the window, since a session
holds several conversations over its life. On a resume the id is known at
launch; a fresh conversation's file starts under its session's id and is
renamed once `session/new` answers.

### What the pane keeps

A pane holds none of the conversation, only the unsent draft, which lives in
the webapp's persisted ui store (keyed per conversation) so it survives a
stop, a closed tab or a reload. A sent message stays in the composer until
the server echoes it. If the pane is torn down in between, the store also
keeps the exact text sent: the composer is cleared only if it still holds
that text and the replayed history shows it arrived, or the server holds it
queued. (Matching on history alone would clear a fresh "ok" because of an
earlier one.)

An off-screen pane stays mounted and keeps its socket, like a terminal, so
switching tabs or workspaces costs no network. Attaching is the slow part (a
handshake, then the conversation's last page in one `hello` frame): that is
the wait its spinner calls "connecting". The warm-up that pre-attaches terminals
after a page load covers chat panes too.

A reply arrives as some twenty events a second, so the pane does not render
each as it lands. It collects them and renders at most every 50 ms, or every
second while it is off screen, and at once on a turn's start or end and when
it comes back on screen. A render reaches only the rows whose group changed:
rows are memoized, and a group that equals the one it replaces keeps its
identity. A message still arriving is parsed a block at a time
(`markdownBlocks`), so a chunk re-parses the block it lands in; once the
message is whole it is parsed as one text, since some markdown (a link or
footnote definition) reads across blocks.

### File links

A path that names a file in the checkout opens the file pane on click, at
the line it names (`:12`, or a link's `#L12`), wherever the agent writes
it: in prose, as inline code, as a link's target (claude writes
`[main.ts:12](src/main.ts#L12)`), in a tool call's label, or in an edit's
per-file headers. A tool call's file and line come from its `locations`
where the adapter reports them (claude: a Read's offset and a finished
Edit's first hunk; pi: an edit's first changed line). The agents label
calls differently, so the row adapts: claude and codex name the file in
the label, pi and opencode label a call with the bare tool name (`read`),
so their file follows the label, and codex titles every edit "Editing
files" with no locations, so its edit always shows the file header.
Matching is the terminal's (`fileLinksIn` in `#lib/files`,
docs/terminal-mirror.md "Links") against the listing the top bar's git
status polls, so a file the agent just created links once the next poll lists it.
Nothing inside a link's label links again, so a backticked path labelling
a link opens what the link says. Only the live pane links paths; a stopped
workspace has no file pane, so its transcript leaves them as text.

## Pages and compaction

A conversation can outlive any one view of it: an agent compacts its context
(replacing what it holds with a summary and carrying on), the workspace
restarts, and a long conversation grows past what is worth sending at once.
So a conversation's history is split into **pages**, and every view starts
at the last one.

**The history is the tool's own.** Every tool keeps a conversation's whole
history in one place across compactions and restarts: claude's transcript,
codex's rollout, pi's session log and opencode's database, each found by the
conversation's id, which every adapter takes from its tool. A `tui`
conversation's pages are that history translated (see "Reading a stopped
conversation").

An `acp` conversation's live pane shows acpd's record, which holds only the
current life. So its pages are the tool's history up to the life's start,
then the record's, whose `session/load` replay repeats that history and is
not shown. The tool's history is read only up to the first entry stamped at
or after the life's `startedAt`, so what is read stays the same while the
life runs. Every subagent and task that history leaves running is settled
as stopped, as at an agent's exit, since it died with an earlier life. The
live pane and the transcript route both take the record's
first page from `recordOrigin` in `#domain/workspaces`, cached per life, and
every page carries the life's id (`AcpTranscriptPage.life`): a restart
numbers the pages afresh, so a pane starts over at a new life and drops a
page read for another. opencode is the exception: its replay holds the whole
conversation, while a sandboxed workspace's export of its database lags by
up to the checkpoint interval, so its earlier lives are the replay. What
this cannot bring back of what the live pane showed is listed in
docs/acp-history-differences.md.

**A page starts at each compaction, and past a size cap.** The cap
(`PAGE_BYTES`, 16 MB of record) ends a page at the next user message, or at
once at twice the cap, so a conversation that never compacts still loads a
page at a time. `Pager` numbers each event's `seq` in its page's own range
(`ACP_PAGE_SPAN` values per page, so `acpPageOf(seq)` names the page), and
events from different reads of one conversation never collide. A new page
opens with the session state the pages before it left standing: the latest
commands, models and context usage, the subagents and tasks still running,
and the permission asks not yet answered. A page read alone therefore still
gives the composer its commands, the strip what is running and the pane what
the agent is waiting on. A compaction stays first on its page.

**A compaction is its own event** (`compaction`), drawn as a divider across
the column with its trigger and token counts, which opens to the summary the
agent kept. yaac declares `session.compaction`, so claude's, codex's and
opencode's adapters report one as `compaction_update`s (claude and opencode
add the summary, streamed as `compaction_summary_chunk`s; claude's trigger
and token counts come from the `compact_boundary` SDK message the handshake
asks for). pi-acp listens only for event names pi no longer sends, so
automatic compactions are otherwise invisible; yaac's patch
(`dockerfiles/agent-patches/pi-acp.js`) reports every one as
`compaction_update`s, with the summary and the token counts under the
`yaac/compaction` `_meta` key.

The tui transcript translators report compactions the same way: claude's cuts
its transcript at each `compact_boundary` and parses each part alone, since
the SDK's parser stops at the latest one; codex's and opencode's read theirs
from the rollout and the database, and pi's from its log's `compaction`
entries. A record written before yaac declared `session.compaction` holds a
think call titled `Compact conversation`, which is read as a compaction too,
and a `/compact` that an older opencode answered without reporting one is
shown as one where its reply arrives (`AcpProjection.unreportedCompaction`;
docs/legacy-compat-shims.md).

**Panes load pages as the reader moves** (`useTranscriptPages`). The live
pane's `hello` and the read-only pane's first read are the last page, shown
at its end. Scrolling near the top reads the page before from the
transcript route and keeps the reader where they were. The buttons over the
conversation jump to the start, which shows the first page alone and reads
each next one as the reader scrolls down, and back to the latest. The live
pane follows new output only while it shows the last page. A pane says a
conversation has no messages only when it shows the first page: past it, an
empty list means the page before is still to be read (an agent restart's new
life can open on an empty last page), so the pane shows that page loading,
or, if reading it failed, says so and offers to read it again, since a list
with nothing in it cannot be scrolled to retry.

## Find

Cmd/Ctrl-F searches the whole conversation in the main pane, whichever mode
it runs in and whether the workspace is running or stopped. The chord is
claimed on `window` by the conversation pane the user is in, so it never
reaches a terminal or the browser's own find. One find bar
(`useConversationFind`) serves every case:

- **`acp`, running:** the chat pane searches the view it shows (the
  conversation, a subagent's thread or a task).
- **Stopped, or a teammate's:** the read-only pane searches the transcript
  it shows.

Either pane searches the pages it has loaded (see "Pages and compaction");
jumping to the start and scrolling down loads the rest.
- **`tui`, running:** the terminal holds only the screens tmux last drew, so
  the chord lays the tool's own history over it instead, read through the
  transcript route above and refreshed while the workspace runs. Escape
  returns to the terminal.

A search must find what a row hides until opened (tool output, thinking the
reader closed, a condensed view's folded runs), so it runs in two passes, each counted in a
Worker like the file editor's find (docs/file-editor.md): first over the
conversation's events, to open the rows that hold a match, then over the
text rendered on screen. The first pass reads messages as markdown source,
so it only approximates what the second will find; it never affects the
count. The count, previous / next and the highlights work
on the second pass, so they agree with what the reader sees, and it reruns
as a live turn streams. Highlights are CSS custom highlights, which leave the
transcript's DOM alone. A search opens rows without changing what the
reader chose: they can close a row while it holds a match, and once it no
longer does, it goes back to how they left it. Closing the bar keeps only
the current match's row open, so the rows a search opened don't stay open.

## Sending mid-turn

The composer stays open while the agent works, as a TUI's prompt does: Enter
sends, and Stop sits beside Send. What happens to the message is the adapter
profile's `steers` fact, matching what each tool's TUI does with a message
typed mid-turn where its adapter allows:

- **claude, codex, pi and omp steer.** Their adapters implement the
  `_session/steering` extension, which adds the message to the running turn.
  When it lands differs per adapter:
  - codex delivers it at the turn's next model call, as its TUI does.
  - omp delivers it at the next tool batch or model call; its ACP server
    implements the method itself and hands back a steer to an idle
    session.
  - pi delivers it once the current tool calls finish, before the next model
    call, as Enter does in its TUI. pi-acp steers only as yaac patches it at
    install, in the image and in a host install alike
    (`dockerfiles/agent-patches/pi-acp.js`, which says when it can go).
  - claude's adapter interrupts: the generation in progress is cut off where
    it stands and the message runs as a second cycle of the same turn. While
    a permission ask is open it waits for the answer instead. claude's TUI
    holds a typed message for the next tool boundary, and the pinned adapter
    offers no way to ask for that. Stop after a steer does not stop the
    turn: the adapter interrupts the cycle the steer pre-empted, the SDK
    keeps the steered message queued across the interrupt, and the turn runs
    on until that message is answered before it reports `cancelled`. yaac
    sends `session/cancel` at once; the hold-up is the adapter's.

    claude's adapter counts only a turn a prompt began as running, so a
    message sent while a finished background task has woken the agent is
    handed back and goes as a `session/prompt`. The agent then takes it
    into the run already going, and the adapter answers the prompt with
    that run's result, which names the messages it consumed.

  The request asks for `idleBehavior: promptRequired`, so a steer that
  arrives just after the turn ended is handed back. Any steer the agent does
  not take (handed back, refused, or an adapter without the method, such as
  an unpatched pi-acp in a workspace older than the patch) is queued rather
  than lost. Messages are routed one at a time, so one sent while an earlier
  steer awaits its answer cannot overtake it.

  A steered message has no turn of its own, so it moves no status. In the
  record it is a request whose reply says whether the agent took it, so the
  projection shows it as a `user` event only once that reply arrives (marked
  `steered` when it joined the turn, so the pane does not read it as ending
  the calls before it); one that was not taken shows once, as the prompt
  that followed.

  Every pinned adapter honors `promptRequired`. One that did not could
  answer `startedNewTurn`, starting a turn of its own that answers no
  `session/prompt` of yaac's. Like any turn an agent starts itself, it
  counts as running until the agent reports itself idle, both live and when
  a reattach reads the record (see "The agent can start turns itself").
- **opencode queues.** Its TUI steers by default, but its acp refuses a
  second `session/prompt` while one runs. It advertises `_session/steering`,
  which yaac does not send it.

**The queue.** A message that is not steered waits in `AcpConversation`'s
queue and runs as the next turn. The queue is server state, not history, so
it reaches panes beside the record: in `hello` and as `queue` frames. Every
pane shows it, the composer clears as soon as its message appears there, and
a queued message can be removed (`unqueue`) until it is sent.

The queue is in the server's memory. It survives a dropped connection,
whether one conversation's relay or the whole workspace's: acpd keeps the
agent, and the conversation that replaces the dropped one takes the queue
over (keyed by session id, since a restart can move window names) and sends
it once it knows no turn is running. The status watcher stopping is what
discards it. It does not survive a workspace stop, a server
restart or the agent's window closing; those messages are dropped with only
a log line, so a resumed conversation never acts on stale instructions.

**Stop cancels the running turn, not the queue.** A queued prompt is
something the user asked for, so it runs once the turn ends; removing it is a
separate click. A turn recovered after a reattach is treated the same way.

## Reconnect

acpd keeps the agent alive across detaches, so a reconnect may land mid-turn.

**The handshake runs once per agent process, not per connection.** acpd's
first line on every attach is `_acpd/hello {firstAttach}`. When it is false,
the client skips `initialize` and `session/new` and keeps the session id it
already holds. `firstAttach` tracks whether a client ever *sent* anything, not
whether one connected: a client that died during an adapter's cold start ran
no handshake, and its successor must run one.

**The agent can start turns itself.** In ACP v1 a turn is running only while
*your* `session/prompt` is unanswered, but agents also work unprompted: a
claude background task finishing or scheduled wakeup, a codex goal
continuing, a pi extension triggering a run. v1 has no standard report for
this (v2's `state_update` is still a draft), so each adapter's own is read
(`agentRunningReport`):

- claude's adapter forwards the Agent SDK's `session_state_changed` as a
  `_claude/sdkMessage` notification, which the handshake asks for in `_meta`.
- codex-acp sends `session_info_update` carrying `_meta.codex.threadStatus`
  (`active`/`idle`) for every turn.
- pi-acp sends `session_info_update` carrying `_meta.piAcp.running`. As yaac
  patches it, that covers a run pi-acp did not start too: pi-acp adopts the
  run at pi's `agent_start` as a turn with no `session/prompt` to answer,
  and queues prompts behind it.
- opencode's ACP server forwards nothing from a turn it did not start, not
  even its content, so such a turn never reaches the record or the pane
  (bsklaroff/yaac#288 tracks the upstream fix). omp's sends no running
  report either.

A conversation is working while either signal says so. The pane's busy
indicator, Stop and steering follow the combination: a message sent during a
turn the agent started itself steers into it like any other, and one
pi-acp cannot steer into such a run queues behind it in pi-acp.

A report the adapter never follows up would pin the conversation running:
claude's adapter sends no idle once the CLI under it exits. So the report is
dropped when Stop is pressed with no prompt of ours running, and when the
adapter refuses a prompt; a run that goes on reports again. Recovery reads
the record the same way.

The record projection turns each reported run start into an `agent-turn`
event. It moves no status; the transcript uses it to keep a self-started
reply from running on from the reply before, which has no user message
between them.

For claude, a `woken` event names what started such a run, and the pane
captions the run's first row with it, in the condensed view too. A claude
run ends at its result, the `usage_update` whose `_meta["_claude/origin"]`
says what started it. Causes are credited there, and only when that origin
is `task-notification`, so a run the user started is never captioned. They
are taken when the run began:

- A finished background task or background subagent sends its
  `task_notification` between runs, just before the run it starts. The
  notifications seen since the last run ended are the cause. A task that a
  subagent started (`owned_by_subagent`) notifies that subagent, and an
  ambient watch is not the agent's, so both are skipped. A prompt or a new
  agent life drops notifications no run has claimed.
- A monitor's event wakes the agent with nothing before the run. A run with
  no notification at all before it, skipped ones included, is credited to
  the one monitor running when it began, or "a monitor" when several were.

The adapter does not always report idle between runs. While a background
subagent works it stays `running` and holds our prompt open, so a run that
a notification or a monitor's event starts then is found by its first
output after a result. A steer is the exception: it aborts the cycle it
interrupts, which sends a result of its own, so a result that comes after an
injected steer with no output between them does not end the run. A
notification that arrives mid-run joins that run and wakes nothing. The
notification text the agent itself received is not available: the CLI
replays it only when it joins a running turn.

A `session/load` replays the history with none of these signals: no state reports, no task messages, and each
notification a user message of `<task-notification>` markup in the replay
yaac makes from claude's transcript (`claudeTranscriptAsAcp`). The
adapter's own replay leaves notifications out, so in it nothing settles
before the reply. (The adapter replays subagents itself only to an AIR
client.) So between the
`session/load` request and its reply, the projection rebuilds what it can
from the launching calls. An `Agent` call is its subagent, with its prompt
as the task and, in the foreground, its hand-back report as the summary;
its result names the agent id that a notification may name it by instead.
A `Bash` result for a command that went to the background, whether started
there or moved by the user, by its timeout, or to deliver a message, names
its task id, as does a `Monitor` result. A notification moves the
subagents or tasks it names and is shown as the run it began, woken by
that work. One block names several when it reports what a previous session
left unfinished, and a monitor's expiry is an event with no status that
stops it. A `TaskStop` result stops the task it names, since that sends no
notification. A notification must be one whole block naming something the
replay rebuilt (a monitor's event names only its task id), or one whose
output file is in this conversation's own tasks dir: a subagent's own
background work, which claude may notify the conversation of but which the
replay cannot rebuild, captioned with the name its summary quotes.
Anything else, such as a user quoting the markup, stays an ordinary
message. Consecutive notifications wake one run. At the reply, what the
replay rebuilt and left running is settled as stopped, since it died with
the agent life before; nothing else is touched. A mid-run notification
replays the same way, so after a reload it gets a caption too. In the
adapter's own replay, a message's output straight after another's, with
nothing between them, begins a run, since that is where a notification it
left out stood. The run has no caption. The adapter shows almost every tool
call, but not a `TaskGet` or a failed Task call, so a run that made one
between two messages is split there too. The rule applies only to the
replay a record's `initialize` reply names claude's adapter for: yaac's own
replay holds the notifications, and opencode's gives a message's reasoning
an id of its own.

A tui claude transcript is rendered through the same replay: its synthesized
record opens with a `session/load` request but has no reply, because the
conversation may still be live. What it leaves running stays running, and a
stopped conversation's pane shows it as unfinished.

A replayed subagent's own messages are not in the record: claude keeps
them in a transcript of their own, `<session>/subagents/agent-<id>.jsonl`
beside the conversation's, with a `.meta.json` naming the Agent call.
`claudeSubagentThreads` maps the metas in one pass (capped in number,
skipping any it cannot read), then reads the transcripts asked for in order
under one byte budget, through the adapter's converter, the same way a tui
transcript is rendered. Each event is tagged with its subagent's thread.
A thread leaves out everything up to its first user message: for a
subagent that is the prompt, which its view already shows as its task, and
a fork (`subagent_type: "fork"`) has before its directive what it inherited
from the parent's message that launched it. The live pane asks for one subagent's over its socket
(`subagent-transcript`) when it opens a finished subagent that has no thread
in the record. A stopped conversation's transcript has those threads filled
in before it is served, under what is left of the transcript cap.

**Background work is its own status.** Between turns, a claude conversation
whose background shells, monitors or background subagents are still live
reports `background` rather than `waiting`: that work will usually wake the
agent, so nothing needs a person yet, and the sidebar shows a slow-breathing
marker instead of the unread dot (the chime and dock badge stay quiet too).
The source is claude's `background_tasks_changed`, which lists every live
background task; ambient tasks are not counted, as the SDK asks of activity
indicators. claude reports a finished task gone just before its
notification wakes the agent, so the drop back to `waiting` waits a few
seconds, and an agent waking in that time skips the waiting spell (and its
chime) entirely. While the adapter holds a turn open for a background
subagent, the conversation stays `running`. Other adapters, and `tui`
conversations, report no background work, so they never show this status.
The workspace's status is its most pressing conversation's: `asking`, then
`waiting`, then `running`, then `background`. A client that predates
`background` reads it as quiet, like `running`.

`background` has no time limit: it lasts as long as claude lists the work.
A task that never ends by itself (a dev server or `pnpm watch` run in the
background, a `tail -f` monitor, or the persistent `yaac-watch-prs` monitor
that the `push-pr` and `review-pr` skills arm) therefore keeps its workspace
in `background` for the task's whole life. That holds even when the agent
ends a turn with a question, so such a workspace never shows the unread dot
or chimes. The sidebar's marker still shows that its turn is over.

**Busy state is recovered from the record.** The protocol has no status
query. A connection taking over a live agent reads the record, which shows
whether the last prompt was answered and what state the adapter last
reported. Until then the conversation is
*unclassified* rather than idle, and no status is published, since guessing
`waiting` would show a working agent as idle. A recovered turn is sent to
panes as `turn-start`, so a pane can show a turn it didn't start.

**A pane is closed with its conversation.** Tearing down a conversation
closes its panes' sockets. A pane holds the conversation object it attached
to, so it would never see a replacement registered under the same `acp:<id>`
(as a workspace restart creates); a Stop sent down the old socket would reach
a closed peer. Closing forces the pane to re-attach, which binds it to the new
conversation.

**An in-flight `session/prompt` reply arrives as an orphan** and is read as
"that turn ended". Request ids carry a per-connection prefix, so a duplicate
of this connection's own reply is dropped instead of ending a live turn. A
reply produced while nobody was attached is never delivered, so only the
record has it; a reply arriving after the reattach may beat the record scan,
and the first classification wins.

## State

The conversation's row records its mode (`conversations.mode`), because a
restart must bring it back the same way and nothing else on disk says which.

Recording is the same for both modes: the live agent set names each running
conversation, and the registry records exactly those as active
(docs/workspace-storage.md). Only the id's source differs: a `tui` tool names
it on its pane through a hook or plugin, while `session/new` gives an `acp`
one to the server.

An ACP row records no transcript path. Each tool's history is found by the
conversation's id when it is read (see "Pages and compaction"), but the
row's opening message and last-active time are read from the record, which
every tool's conversation has.

The model comes from the adapter: the handshake reply names it (as a
`models` block, a `configOptions` entry with `id: model`, or both), and later
changes arrive as `config_option_update`. A reattach runs no handshake, so
it reads the model back from acpd's record, which also holds any switch made
while no connection was attached. It is published on the live agent
set and stored as the catalog's id, matched by display name when the adapter
uses its own id (claude's adapter may answer with a picker alias such as
`opus`), so the sidebar label matches the create form. Mode changes
travel the same way and become the session's posture
(docs/permission-modes.md, "Following the agent"), as do effort changes,
through the adapter's `thought_level` option (docs/effort-levels.md).

The row is written by the reconciler's conversation sweep, so the id
appearing in the live agent set is itself a reconcile trigger (`live-agents`,
docs/event-driven-reconcile.md). A fresh ACP session does not wait for it:
its opening message waits on its session row (`pendingPrompt`) from before
the agent starts, and the create or open returns once the agent's window is
launched, as a `tui` one does, so the adapter's start-up (about two seconds
for claude) is not part of it. The launch that opened the window sends the
held prompt once that session's conversation finishes its handshake
(`sendOpenings`), and the sweep that records the conversation sends one
still held, so it goes out even after a server or workspace restart; the
prompt is taken from the row once, by whichever is first. A server that went down mid-handshake finds
an agent that has answered `initialize` but whose conversation nothing names
(acpd says the agent is not fresh, and `initialize` is not repeated on a live
process). Its next connection adopts the session acpd's record shows the
earlier `session/new` opened, waiting for that reply if it is still to come,
and sends `session/new` itself only if none was sent, so the agent never
holds a second session idling beside the first. A server that went down
before its posture call (`session/set_mode`) was answered leaves the launch
unsettled (`launchUnsettled`): the record shows no answered mode change and
no prompt since the handshake. An effort reply does not settle it, since
acpd records a reply that lands after the server that asked has gone. The
next connection then makes the launch's effort and posture calls before the
conversation is ready, so a held prompt runs in the posture, and reports the
session's mode and effort only after them, so the row never follows the
adapter's defaults. Those calls read the row, which follows the user's own
changes, so they never undo one. For the same reason a handshake reports the
session's effort only once its own effort call has run. A create also
watches each session's window until its conversation is named: an adapter
can die before that (claude's fails at `session/new` on a bad login), and
one that does is reported as a failed create naming the adapter, as a `tui`
agent that dies at launch is, with the prompt beside it.

An adapter can also stay up and refuse instead: codex's answers
`session/new` with ACP's auth-required error (`ACP_AUTH_REQUIRED`) when
codex is not signed in, and would answer every re-dial the same. So a
handshake refused with that code is not re-dialed. The driver writes a line
saying the tool is not signed in to the window, which its log keeps, and
stops acpd. Its pane stays dead, and the session lists as exited, which
alerts the user. A sign-in writes codex's credential into the project's
codex home, an API key as much as a ChatGPT login (codex reads no key from
its environment), so Resume afterwards starts an agent that is signed in.
Whoever waits for the conversation is told why at once (`acpRefusal`): a
fresh create reports the refusal as its failure, and a send is refused
with it. The refusal is held in memory, so after a server restart a send
to that agent fails as one to any exited agent does. The opening prompt
stays on the session row for the resumed agent. pi's adapter also answers
with this code when an error from pi merely mentions a denied permission
or a missing configuration, so for pi the stop can name a sign-in that is
not the problem. Any other refused handshake is re-dialed like a dropped
stream.

Until its conversation is named, an ACP session's pane is drawn as the
agent starting (`SessionPane`). Once its agent exits, whether or not it
named a conversation, the bar under the pane offers acpd's log
(docs/workspace-steps.md "Logs") beside resume and close; a running agent
offers none, since its log only explains an exit. A resume returns to the
chat. The provisioning pane before it and the chat pane
after it look the same: the prompt, then a spinner captioned with the
create's progress, then "Starting <agent>…", then "connecting" until the
conversation's history arrives, and "working" until the agent echoes the
prompt, so the hand-over shows no gap. Only a session the tab drew
starting carries the prompt on this way (`wasDrawnStarting`), and only
until its chat sees the conversation start. Any other
chat pane, such as one opened on an existing conversation after a reload,
connects under a bare spinner, because the prompt would flash there until
the history replaced it. A `tui` create's provisioning pane is the same,
and its session's pane carries the prompt and spinner on while the session
lists as `opening` (docs/sessions.md), then shows the terminal, which the
agent is already working in.

The snapshot cuts prompts short, so these panes show the opening message
whole (`useOpening`): the text the tab sent, when it created the workspace,
since the webapp mints the session's id with the workspace's; or the text a
provisioning row carried uncut, since it keeps more than a session does;
otherwise fetched once by session id (`GET /workspace/prompt`, which reads
the provisioning row until the session is recorded). Until it arrives the
spinner says "connecting" and no message shows, rather than a cut one; a
fetch that fails leaves the spinner without the message.

The prompt is taken off the session row before it is sent, so a crash
between the two loses it rather than running the task twice. Only a send
that was never made and never shown failing (the conversation closed before
routing it) puts it back, for the next conversation; a refusal the agent
replies with shows in the chat pane, where the user retries. The sweep
records a new acp conversation only while its stream is connected: the live
set keeps naming an ended conversation until the window's next agent
attaches. A conversation skipped for a dropped stream is recorded once it
reattaches. A conversation whose session row has not recorded it yet (a
server restart right after `session/new`) is found again on a reattach from
the pane option `@yaac-acp-session`, which the connection sets to
`<pane pid>:<id>` when `session/new` answers; the pid check discards the
value once a new process replaces the agent. An adapter told its model over
the protocol gets its session row's model, read once `session/new` answers,
so a restart before the handshake loses nothing.

The connection finds its sessions' windows through a tmux control-mode
client of its own, as the `tui` driver does: tmux pushes a window add or
close, and a subscription on each session pane's `#{pane_dead}` pushes an
agent's exit and a resume that brings the pane back. Listing windows over that stream is the heartbeat. acpd binds
its socket a moment after it starts, so a dial that finds nothing is
retried every second, a bounded number of times, before it waits for the
heartbeat.

## Where status can mislead

Status is exact at turn boundaries, with three exceptions. A turn opencode
starts on its own is not seen at all (see "The agent can start turns
itself").

A **hung adapter** (process alive, prompt never answered) stays `running`
forever: nothing times out a `session/prompt`, and `session/cancel` is a
notification a wedged agent ignores. Use the pane's Stop button, then restart
the workspace.

A **torn record** can leave a reattached conversation `running`. Recovery
reads "last prompt unanswered" as a turn in flight, so if the reply's bytes
never reached the record nothing clears it (an agent exit is recorded and
clears it; a lost write is not). It shows as working with nothing streaming.
The pane can't release it: new messages queue behind the phantom turn (a
steering adapter hands them back, having no turn to add them to), and
Stop's `session/cancel` names a turn the adapter doesn't have, so nothing
ends it. Restart the workspace; a fresh acpd
starts idle.

## Commands, skills and models

A chat pane's composer completes what a TUI's prompt would. Typing `/` lists
the slash commands the session advertises (`available_commands_update`, a
`commands` event), and `/model ` lists the models it can switch to. The same
model list is searchable from the composer's settings pill, which shows the
running model and effort and also holds the effort levels and agent options;
the permission posture is a pill of its own beside it, so it stays in view.
Both lists are projected from the record, like the rest of the conversation,
so a pane that attaches late or after a server restart has them too.

Skills arrive as commands, spelled as each tool's TUI spells them: claude's as
plain `/name`, pi's as `/skill:name`, and codex's as `$name`, a mention codex
resolves inside the message. So the composer also opens on `$` and inserts a
`$` entry without a slash. opencode's adapter lists no skills.

Enter runs a command that takes no argument (it is sent as the message text,
which is how ACP invokes one) and completes one that does; Tab completes.
On a phone a picked command is only completed, so it waits for the send
button like any other message.
pi runs an extension's command without starting a run of the agent, and
pi-acp ends that prompt's turn only as yaac patches it
(`dockerfiles/agent-patches/pi-acp.js`).

The model list is the session's `model` config option, read from the
`session/new` or `session/load` reply, from any `session/set_config_option`
reply, and from `config_option_update` (each a `models` event). Every adapter
yaac runs advertises that option and accepts `session/set_config_option` for
it, so `/model` and the pill send that rather than a prompt. claude's own `/model` command
is replaced by the picker. A `models` block is read only when there is no
config option: codex sends both, and its block's ids carry a reasoning effort
(`gpt-6-astra[low]`) that the option's values do not. The new model reaches
the row through the same `onModel` path as a model the adapter reports itself
(see "State").

Each switch also shows in the conversation, as a "Switched to <model>"
divider (a `model-switch` event). The record projection emits one wherever
the reported model changes once the conversation is under way, after a
message or a `session/load`, so the model a fresh session is set to before
its opening prompt is not one. A restored history marks switches the same
way: each translator writes the model its tool's history shows, as a
switch's reply naming the model but listing none
(`AcpRecordWriter.model`), and a report without a list leaves the
composer's alone. pi, omp and opencode record each switch, codex the model of
each turn, and claude only the model of each reply, so where a restored
divider lands differs by tool (docs/acp-history-differences.md).

## Context usage

Beside Send, the composer shows how full the context window is, as a ring
and a percentage. It turns amber at 75% and red at 90%. Every adapter yaac
runs sends ACP's `usage_update` (`used` and `size` in tokens), which becomes
a `usage` event; the pane shows the latest one from the main conversation.
A subagent's report carries its `thread` and is not shown.

## Subagents and background tasks

A TUI lists the subagents and background shells its agent started, and lets
you open one to read it. A chat pane does the same: a strip over the
composer lists what is still running, grouped by category under a label
and count (Agents, Shells, Monitors, Workflows, each with its own icon and
tint, as claude's TUI footer counts "2 shells, 1 monitor"), the transcript
holds a card where each one started, and opening either switches the pane to that subagent's own
transcript or to the task's output. Esc or Back returns. Those views have no
composer, since an agent takes messages only on its main thread.

No protocol standard covers this yet, so each adapter is asked in its own
way, and the projection turns every answer into the same `subagent` and
`task` events:

| tool | subagents | background tasks | Stop |
|---|---|---|---|
| claude | from the Agent SDK's task messages | the same, output in a file | no |
| codex | AIR | AIR, output streamed onto the call | yes |
| opencode | its own child-session notifications | not reported (#297) | no |
| pi | none (pi has no subagents) | none (pi has no background shells) | no |

- **AIR is a client identity, not a feature switch.** claude's and codex's
  adapters report subagents and background tasks only to JetBrains' AIR
  client, and declaring `_meta.jetbrains.air` makes an adapter treat yaac as
  that client in everything it sends. claude then drops a read's text and
  changes how it renders most tool calls, so claude is never told this.
  codex is (`CODEX_CAPABILITIES_META`), and so sends plain ACP's fields and
  a command's output differently. Each adapter's opt-ins live in its profile
  (`capabilitiesMeta`).
- **claude** forwards the Agent SDK's own `task_started`, `task_updated`,
  `task_progress`, `task_notification` and `background_tasks_changed`
  messages once asked in the session's `_meta` (the same channel as its
  running/idle report). A subagent is keyed by the Agent call that spawned
  it, which is what its own updates name (`_meta.claudeCode.parentToolUseId`),
  so its card stands in for that call; its final report arrives in its
  `task_notification` and ends its view. A SendMessage that resumes a
  stopped subagent starts its task again under the SendMessage's id, but
  the subagent keeps the Agent call's key, since its updates still name
  that call; the SendMessage is listed in its `resumedBy`, and another card
  for the same subagent stands in for it. A fork (`subagent_type: "fork"`,
  in its `task_started` or, in a replay, its Agent call's input) starts
  from a copy of the parent's conversation rather than from its task
  alone, so it is labeled Fork, with an icon and count of its own, and its
  label's tooltip says so. That notification can be skipped,
  so a terminal `task_updated` ends a subagent too, and
  `background_tasks_changed`, which lists every live background task, ends
  a background task or subagent it no longer lists as stopped (cancelled,
  for a subagent) until a later report says how it ended. A foreground
  subagent is never in that list, so only one started or moved to the
  background is ended this way.
  A background command names its output file in its call's result. A
  Monitor tool watch reports itself as a backgrounded shell (`local_bash`),
  so it is named a monitor by the Monitor call that started it, which always
  arrives first. That call is shown as a shell call titled by the command
  it watches, since the adapter titles it just "Monitor", and a task's view
  opens its starting call so the command is in view. A Monitor of a
  WebSocket has no command, so its call keeps the "Monitor" title. A
  plugin's monitor has no such call and still shows as a shell. A monitor
  gets a card and a strip chip like any other task: it is
  work the agent chose to start, and a persistent one runs for the whole
  session. A task claude flags `ambient` (an artifact's live-update watch,
  whether or not the agent was asked for it, which the wire does not say)
  gets a card but no chip, as the SDK asks of activity indicators. claude
  stops a task only for an AIR client, so there is no Stop.
- **codex (AIR)** announces a subagent with `subagent_spawned`, sends its
  updates under the subagent's own session id, and ends it with
  `subagent_state_update`. A background shell arrives as `async_task_spawned`
  and `_state_update`, and `_session/async_task/stop` stops it. Its output is
  streamed onto the call that started it (`terminal_output_delta`, which
  yaac asks for; an AIR client that does not gets a command's output only
  once it ends).
- **opencode** sends `opencode/session/child_update` notifications: `status`
  ones move a subagent through its life, and `update` ones carry one of its
  own `session/update`s, projected as if sent under its id. It reports a
  background shell only as a finished call whose metadata says it is still
  running, with no end and no stop, so yaac shows it as an ordinary call.

The projection tags a subagent's events with a `thread`, and a pane shows
one thread at a time. A subagent or task a subagent started names it as its
`parent`, so its card is in that subagent's thread, where it was started.
claude asks about a subagent's call under the main session's id, so an ask
takes the thread of the call it is about. A subagent's permission asks also
show in the main thread, since an unanswered one blocks the whole turn.
When the agent process exits (`_acpd/exit`), every subagent and task still
running is settled as stopped: they died with it, and no later update would
say so.

Streamed terminal output is projected as `tool-output` deltas, apart from the
call: it is raw text, shown verbatim rather than as Markdown, and resending
the merged call for every chunk would make a replay grow with the square of
the output. A pane keeps the last 64 KB of a call's output.

A task's output is read one of two ways. With an output file (claude), the
pane asks for its end every two seconds while the task is open and running
(`task-output`), and the server runs `tail` in the workspace, only on a path
the record gave for that task that ends in `/tasks/<id>.output`. Without one
(codex), the pane shows what the starting call streamed.

Both are projected from the record like everything else, so a pane that
attaches late, and a stopped workspace's transcript, show them too. A
stopped transcript can open a subagent but not a task.

## Capabilities yaac declines

In an editor the agent is remote from the files, so the client serves `fs/*`
and `terminal/*` for it. In yaac the agent runs inside the workspace, on the
real checkout, with its own tools, so yaac declines those capabilities. Under
k8s the container boundary (gVisor, the egress proxy, the NetworkPolicy) is
what constrains the agent; under containerless there is no such boundary
(docs/containerless-driver.md).

`session/request_permission` is the one request yaac serves, and its answer
depends on the session's posture (docs/permission-modes.md). Under `bypass`
it is granted immediately. Under every other posture it is held open and
forwarded to the chat pane for the user to answer. The adapter is also told
the posture over `session/set_mode`, so it only asks about what that mode
leaves open.

While a request is held, the conversation reports `asking`, which outranks
every other status in the workspace's aggregate; otherwise a blocked agent
would look busiest exactly when it is stuck. Listings send it as `waiting`
with an `asking` flag (`ListedAgentStatus`), so every client alerts on it as
on any wait, a desktop app built before the flag existed included, and an
ask shares the workspace's waiting spell rather than starting its own: an
ask arriving while a sibling already waits does not alert again, and
answering it does not bring back a spell the user already saw. The sidebar
shows its own marker for the flag, read or not, until the ask is answered. A `tui` agent's dialogs cannot be told apart from
its idle prompt (claude's title shows the same glyph for both), so `tui`
conversations never report `asking`.

An ask survives the connection dropping. In the record an unanswered ask is a
request with no reply after it, which is how a reattaching connection and a
pane attaching mid-ask learn of it. Its id is the agent's own (no
per-connection prefix), so the new connection can answer an ask it never
received, and the agent resumes without a restart.

## Images

Users give an agent an image by pasting or dropping it, or by picking it in a
chat pane. Each mode delivers it in the form its agents accept.

**`tui`: a file path.** A terminal carries no images, and an agent's own
paste-image key reads the clipboard of the machine it runs on, which has no
display. Every TUI yaac runs accepts a pasted path to an image file (what a
terminal sends when a file is dropped on it). claude, codex and opencode
attach it immediately; pi keeps the path as text and reads the file during
the turn. So the terminal pane intercepts an image paste or drop, uploads it
(`POST /workspace/:id/attachments`), and pastes the path the server returns.

The server stores the file under the workspace's state dir
(`workspaceAttachmentsDir`), so it lasts for the workspace's current run and
is removed when it stops. The pasted path is the one the workspace sees
(`WorkspacePaths.attachmentsDir`): a read-only mount at
`/home/yaac/.yaac-attachments` in a pod, the host directory under
containerless. Files are named by content hash, so the same image pasted
twice is stored once and names never need quoting.

Off macOS, Ctrl+Shift+V is paste-as-plain-text in browsers, and its paste
event carries no image. For that chord the pane reads the clipboard itself
(`navigator.clipboard.read`, which asks permission the first time) and
attaches an image it finds, unless the clipboard also holds text.

**`acp`: an image block.** ACP carries images in `session/prompt`, and every
adapter yaac runs advertises `promptCapabilities.image`, so a chat message's
images go inline after its text. The server checks each image's magic bytes,
as the upload route does, and caps all of a message's images together at
5 MB (`MAX_ATTACHMENT_BYTES`). A message over the cap is refused whole, and
the composer warns before sending. acpd stores the images beside the record
(see "Where history lives"), so they show on replay and in a stopped
workspace's transcript. They are kept for good, which is why the browser
shrinks them first: the long edge to 1568 px (the most a model reads), and a
PNG still over 1 MB re-encoded as WebP or JPEG when smaller.

For large prompts, acpd writes whole lines only, so a multi-megabyte prompt
arriving in chunks is never split by agent output; a client that disconnects
mid-line gets its line ended with a newline, so the agent discards the
fragment. The opening-message scan, which labels the workspace, reads the
record up to that message, however much adapter output precedes it
(opencode writes its model lists first), but keeps only the first 64 KB of
each line and stops after 64 MB of record, since a conversation nobody
has prompted is rescanned on every reconcile pass. It still finds the text
of an opening message with images because the text is written before them.

In either pane, a paste that also carries plain text is treated as text,
since office apps put a picture of the copied selection beside the text. A
URL alone doesn't count as text, since Firefox's Copy Image puts one beside
the image.

**Tool results.** An agent's tools return images too: a Playwright
screenshot, a Read of a PNG. The pane draws them as thumbnails under the
call's row, shown whether or not the row is open, since a label like
`browser_take_screenshot` says nothing of what the image shows; they add
nothing to the text a find searches. Only PNG, JPEG, GIF and WebP are drawn,
as for every image in the pane, since a tool's output is the workspace's to
choose. claude and opencode send them as image entries in the call's
`content`; claude's copy in `rawOutput` is an array of Anthropic blocks,
which the projection does not read. pi puts only a result's text in
`content`, and codex nothing of an MCP call's result; both carry the whole
result in `rawOutput` as an MCP-style list (`rawOutput.content` for pi,
`rawOutput.result.content` for codex), so the projection takes images from
there too (`rawOutputImages`), but only for a call whose `content` holds no
image, so one sent in both places shows once. The tui replays of pi and
codex conversations show them the same way. Images no adapter sends as data
are not shown: codex's `view_image` names only the file, and claude turns an
image given by URL into text.

## Where things live

| Concern | Path |
|---|---|
| Driver interface + factory | `packages/server/src/runtime/agents/drivers.ts` |
| Per-tool adapter profiles | `packages/server/src/runtime/agents/acp-adapters.ts` |
| tmux driver | `packages/server/src/runtime/agents/tui-driver.ts` |
| ACP driver | `packages/server/src/runtime/agents/acp-driver.ts` |
| ACP protocol → `AcpEvent` | `packages/server/src/runtime/agents/acp-protocol.ts` |
| Record reader + tail | `packages/server/src/runtime/agents/acp-log.ts` |
| JSON-RPC peer | `packages/server/src/runtime/agents/acp-jsonrpc.ts` |
| Conversation state | `packages/server/src/runtime/agents/acp-client.ts` |
| Pane bridge (`/acp/attach`, and `/acp/observe` for `acp`) | `packages/server/src/runtime/agents/acp-bridge.ts` |
| A reader's follow of a `tui` conversation (`/acp/observe`) | `packages/server/src/domain/workspaces/history-tail.ts` |
| TUI transcript replay (one per tool) | `packages/server/src/runtime/agents/*-acp-replay.ts` |
| Agent supervisor | `daemons/acpd/`, a Go binary cross-compiled into the install (`pnpm build:daemons`): run from there on a containerless host, and from the server build's helpers folder in a pod |
| Record location | `acpLogDir()` in `packages/shared/src/project-paths.ts` |
| Wire types | `packages/shared/src/acp.ts` |
| Chat pane | `packages/frontend/src/components/WorkspaceChat.tsx`, `src/lib/acp.ts` |
| Pages of a conversation, jump to start and latest | `packages/frontend/src/lib/useTranscriptPages.ts` |
| Composer `/` and `$` completion | `packages/frontend/src/components/ComposerMenu.tsx` |
| Subagent and task views | `packages/frontend/src/components/AcpActivity.tsx` |
| Find | `packages/frontend/src/components/ConversationFind.tsx`, `TuiTranscriptSearch.tsx` |
| Pasted images | `packages/frontend/src/lib/attachments.ts`, `packages/server/src/domain/workspaces/attachments.ts`, `packages/shared/src/attachments.ts` |
