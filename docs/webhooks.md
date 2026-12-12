# Project webhooks

A project's webhook lets a program learn what the project's agents are
doing without polling: when a chat-mode (`acp`) agent finishes a turn or
hits an error, or a workspace stops, the server POSTs a signed JSON event
to a URL the project's owner set. The caller in mind is a backend that
starts workspaces through a token (docs/remote-hosting.md "Token access")
and acts when their turns end, but a webhook does not depend on tokens.

In short: one webhook per project, set only by the project's owner in
person; three events, `turn.ended` (carrying the agent's reply), `error`
and `workspace.stopped`; every request signed with HMAC-SHA256; `https`
only, except `http` to loopback; delivery in memory and best effort.

## Why a project

A project has exactly one owner, who alone starts workspaces in it, and
everything inside it is theirs (docs/multi-user.md "Users and owners"). A
webhook on the project therefore covers one person's workspaces and never
crosses users, so it raises no consent question on a shared server. It
covers every workspace in the project however it was started (in person,
by an agent through `yaac-mama`, by a token, by a routine or the queue),
under every access mode and both drivers.

It is not on a token binding: that would tie notifications to holding a
token with real API access, a URL and secret change more often than a
token, and an OIDC binding names a short-lived CI identity with nothing
listening. A per-user setting covering all of someone's projects would be
a project webhook on each. An install-wide feed would send teammates'
activity to a URL they did not choose.

## Trust

A webhook reveals no more than a token already can, since a token reads
what any user reads. What it adds is that the server dials a URL someone
chose, which sets these rules:

- **A person sets it, never a delegate.** An agent that could set one could
  have the server post its own replies to any public URL, around its
  workspace's egress allowlist under `k8s`. Set and rotate take
  `authorizeProject(actor, id, 'owner')`, which refuses every delegate, as
  the token binding routes are a person's.
- **The receiver sees each turn's reply verbatim** ("The reply"): whatever
  the agent chose to show, which can be file contents, diffs, logs, or a
  credential it printed (a live one under `containerless`, where the
  workspace holds real credentials). So does anything the receiver logs or
  relays it to. The owner can read all of it already; pointing the webhook
  at a receiver is choosing to send it there.
- **An admin can see and delete any project's webhook**, as they can any
  token binding, so a departed user's feed can be cut off without them.
- **The owner sees where events go**: the URL and the last delivery's
  outcome. The secret is shown once.
- **Private addresses are allowed, and give no one new reach.** Under
  `containerless` the server can be pointed at anything the host reaches,
  but that substrate already gives a workspace the server's own reach
  (docs/multi-user.md "Trust model"). Under `k8s` the server pod's egress
  policy (docs/server-in-cluster.md "The server's own egress") drops
  private, node and metadata addresses. The in-cluster peers it does open
  (the proxy's control port, netd's stream port, mountd, the disk probes,
  the main registry and the apiserver) each authenticate the caller, answer
  reads only, or serve TLS the server does not trust, and a git remote URL
  can already dial every one of them. Loopback under `k8s` is the server
  pod itself: its main port takes a loopback request as the built-in user
  only in `local` mode, where that user is the owner, and its mama port
  wants the proxy's token. The sender sets every header itself, so a URL
  cannot forge an identity.

## Events

| Event | Sent when | Adds |
|---|---|---|
| `turn.ended` | the conversation emits `turn-end` | `stopReason`; `messageIds` and `turnId`, which pair the turn with the messages sent ("Pairing replies"); and `reply`: the turn's final agent message, with `truncated: true` when it was cut ("The reply") |
| `workspace.stopped` | a workspace's stop is recorded: the first stop of each life, whoever stopped it | `stoppedAt` (epoch ms), and `deathReason` and `deathDetail` when the server, not a person, stopped it ("Stops") |
| `error` | the conversation emits `error`, for example a failed handshake, the agent process exiting, a prompt that could not be delivered or was refused, or a refused model, mode or effort switch | `message`, its first 500 characters |

An `error` that ends a turn follows that turn's `turn.ended`: a refused
prompt sends `turn.ended` with `stopReason: "end_turn"` and then the
`error`, and an agent exiting sends `turn.ended` (`cancelled`) and then
the `error`. A receiver that acts on a finished turn should wait briefly
for an `error` with the same `conversationId`.

Every payload (`WebhookEvent` in `@yaac/shared/types`) also carries `id`
(unique per event, the same across retries), `event`, `at` (epoch ms),
`projectId`, `workspaceId`, the workspace's `title` as the webapp shows it,
and `queuedId` and `routineId` (when it launched from the queue). A
`turn.ended` or `error` adds `sessionId` and, once the handshake has given
one, `conversationId` (an `error` from a failed handshake has none). A
`workspace.stopped` has neither, nor a turn's `turnId` and `messageIds`.
The rest of the conversation, and the whole of a cut reply, is read back
through the API.

`reply` and an `error`'s `message` differ: the first is the agent's own
text, up to 64 KiB and flagged when cut; the second is the server's error
text, cut to 500 characters without a flag.

A backend keeps to the workspaces it started by the `workspaceId`s its own
create calls returned. The workspace's `createdVia` label is not a filter:
it is set only on a delegate's direct start, so a workspace a token queued
or a routine fired has none, a sibling a token's agent spawned names that
workspace, and a label can name a deleted binding.

A workspace that was queued, or that a routine fired on its schedule, is
recognised by the queue entry it launched from. Queuing answers the entry's
id, and from the moment the entry claims its launch, before the workspace's
agent starts, the workspace's list entries carry it as `queuedId`, and the
entry's routine as `routineId` (docs/queued-workspaces.md "Launching"). A
payload carries the same two fields, looked up when the event is built, so
a backend that queued work or owns a routine matches its events without a
second call.

`tui` agents send no turn events: their only turn signal is the status
classifier reading a spinner in the terminal title, and their message text
would have to be parsed from each tool's transcript files. Their stops are
sent like any other, under both drivers.

### Stops

`workspace.stopped` is for a receiver that keeps a workspace's transcript
before the project's auto-delete (docs/workspace-storage.md "Retention")
removes it. It is sent once the stop's teardown is over: the runtime is
destroyed, so the agent writes nothing more. A stopped workspace's history
stays readable through the API until it is deleted, at least a day later.

The event carries no `conversationId`. A receiver lists
`GET /api/workspace/:workspaceId/conversations`, then pages
`GET /api/workspace/:workspaceId/conversations/:conversationId/transcript`
for each (`.../history` serves the raw files). A token can read both
(docs/remote-hosting.md "Token access").

A workspace can be restarted and stopped again, and each life's stop sends
its own event, so a receiver keys on `workspaceId` and `stoppedAt`.
`deathReason` and `deathDetail` are set when the server stopped the
workspace (the reaper, the disk guard); they are the cause known at stop
time, so a later relabel to `node-lost` in the API is not sent again.
`deathDetail` is cut to 500 characters.

The event is sent from `applyWorkspaceEvent`, the one door every stop goes
through, only when it records the stop: a repeat report of a stop the life
already has sends nothing. A stop sends in these cases too:

- a stop found when the server starts, sent late, with `stoppedAt` the
  time the server noticed it, not the time of death;
- a restart of a running workspace, for the life it ends;
- a site release's workspace, which has no transcript, and a workspace
  that never started.

Like every event it can be lost: the queue holds 100 events per project,
shared with turn events, so a mass stop of more than 100 workspaces drops
the oldest without a trace, and a webhook change drops what is queued. A
server restart loses what is queued and any stop still waiting on its
teardown, which a k8s job delete can take minutes to finish; the resumed
teardown sends nothing for a stop already recorded. A project delete
normally sends nothing: its workspaces' teardowns outlast the delete, which
removes the webhook with the project. A receiver that must not miss a stop
reconciles with `GET /api/workspace/list-stopped?project=…`.

### Pairing replies

A receiver that relays a conversation (its own users' messages in, the
agent's replies out) needs to know which reply answers which message.
Arrival order does not tell it: a message sent mid-turn is steered into
the running turn, so two messages get one reply, and claude starts runs by
itself when a background task finishes, so a reply can answer no message.
So yaac reports the ids it has, and keeps no pairing state of its own.

- **Each message has an id.** Every message an `acp` agent is sent gets a
  `messageId` as it is accepted, whoever sent it: `POST
  /workspace/:id/send` answers it (and `yaac workspace send` and
  `yaac-mama send` print it), and a pane's messages and the opening message
  get one too. It travels to the agent in the request's `_meta`, so it is in
  acpd's record, and the transcript's `user` events carry it
  (docs/agent-modes.md "How content reaches a pane"). A `tui` agent's
  message has none.
- **`messageIds`** lists, in the order sent, the message that opened the
  turn and every message the agent took into it as a steer. It is empty for
  a run nobody prompted. A message steered into a run that then ends
  appears in that run's turn, and a steer the agent does not take is sent
  again as the next turn's prompt, under the same id.
- **`turnId`** names the turn. For a turn a message opened (a prompt, or a
  steer the agent started a new turn for) it is that message's id. For a
  run claude started by itself it is `run:` and the `runId` claude's
  adapter puts on the run's closing `usage_update` (`_meta._claude/origin`,
  kind `task-notification`), the first such run if the turn holds several.
  The agent chooses a `runId`, and the prefix keeps one from ever equalling
  a message's id, which has none. A `runId` names one run of a background
  task, and a task that wakes claude many times in one run (a persistent
  Monitor) names every such turn alike, so `turnId` names a turn but is not
  unique. Pair replies with messages by `messageIds`, which only ever hold
  ids the server minted. A
  task notification can also wake claude inside a prompted turn, while it
  holds the prompt open; that turn is still named for its prompt. A prompt
  sent while claude runs by itself joins that turn and names it.
- **`turnId` is absent** when the turn has neither: a run another agent
  started by itself (codex, pi and omp report one, but name no run), and a
  turn already running when the server attached to the conversation, after
  a server restart or a dropped connection, whose opening the server never
  saw (its `messageIds` are then empty or partial too). The turns route,
  which reads the whole record, names such a turn ("Reconciling").

The driver derives both in the same pass that follows the reply
(`TurnTracker` in `#runtime/agents`), from the requests it sends and their
replies and the agent's own running and idle reports, which are the lines
acpd's record holds. Where a turn ends is the conversation's call, and it
can see fewer ends than the lines show: it ends a prompt's turn only once
the read holding the reply has been handled, so a run claude starts later
in that same read joins the turn. The tracker then merges what it saw into
the one turn the conversation ended: every message id, the first id that
names one of them, and the last reply.

### The tap

`src/runtime` cannot import domain, so `#runtime/agents` exposes
`onAcpConversationEvent`, a single listener the composition root
(`src/main/convergence.ts`) points at `sendWebhookEvent` in
`#domain/webhooks`. The ACP driver fires it with each conversation's
`turn-end` and `error` events (the notices included) and the identity it
holds: `projectId`, `workspaceId`, `sessionId`, `conversationId` once the
handshake has named the conversation, and what it followed of a turn: its
ids and its reply. The sender looks the project's webhook up per event, so
the only cost to a conversation whose project has none is following its
turns.

### The reply

The reply is the turn's final agent message: the main thread's (no
`thread`) last run of `agent` chunks after its last other content event
(`user`, `thought`, `tool`, `plan`) or the start of a run the agent began
by itself (`agent-turn`). Subagents' chunks and bookkeeping kinds
(`usage`, `tool-output`, `commands` and the like) are skipped.

The ACP driver follows it live (`TurnTracker` in `#runtime/agents`) from
every line its connection sends and receives, and fixes it at the reply
that ends a prompt's turn. It reads each message on its own and keeps only
the message so far, the requests awaiting replies and whether the agent is
running, so it costs every connection little. Reading the record instead
would race the turn's end: the next queued prompt goes out within
microtasks of it, and where the record is read over NFS its final chunks
may not be visible yet. Reading only the stream also needs no read of the
record per turn. A turn that ends with no agent text (a cancel, a refusal,
a tool call last) sends no `reply`, and a connection that attached mid-
message has only what it saw of it.

It is sent whole, so a receiver rarely needs to call back into the API,
up to 64 KiB of its JSON-escaped UTF-8 (`TURN_REPLY_BYTES` in
`#domain/webhooks`). Counting the escaped form matters: a quote or newline
takes two bytes there and other control characters six, so a cap on raw
text would not bound the body. The whole body stays under 68 KB, below
common receiver limits such as express's default 100 KB. A longer reply is
cut on a code point boundary and the payload adds `truncated: true`; the
field is absent otherwise. A receiver that needs the rest reads the
conversation's last page from
`GET /api/workspace/:workspaceId/conversations/:conversationId/transcript`.
The driver keeps at most 64 Ki UTF-16 code units of a reply
(`MAX_REPLY_UNITS`), so a long one costs each connection a bounded amount
of memory, and reports its own cut, so a reply it cut is flagged even when
trimming brings it back under the cap.

The reply is the agent's text, and an agent can be steered by what it
reads. A receiver treats it as untrusted input, never as instructions.

## Delivery

```
POST <url>
Content-Type: application/json
X-Yaac-Event: turn.ended
X-Yaac-Delivery: <id>
X-Yaac-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
```

A receiver verifies the signature over the raw body and rejects a `t` more
than five minutes from its own clock, which bounds replays. In Python:

```python
hmac.compare_digest(v1, hmac.new(secret.encode(), f"{t}.{body}".encode(), "sha256").hexdigest())
```

Each attempt signs with a fresh `t`; `X-Yaac-Delivery` stays the same, so
a receiver can drop a repeat.

- **The secret** is 32 random bytes, generated by the server when the
  webhook is first set or rotated, stored sealed with the server's secret
  key like every other stored secret, and shown once, as 64 hex
  characters. A receiver keys the HMAC with that 64-character string
  itself, its ASCII bytes, and does not hex-decode it.
- **One queue per project**, in memory and in order, holding at most 100
  events behind the one being sent and dropping the oldest past that.
- **Each attempt** times out after 10 s. A network error, a 5xx or a 429 is
  retried, for three attempts in all, about 1 s and 5 s apart. Anything else
  ends the event. Redirects are never followed, so a receiver cannot bounce
  a signed request somewhere else.
- **Deleting, changing the URL or rotating drops the queue** and abandons
  the attempt or retry in flight (`onWebhookChanged`, wired to
  `dropWebhookQueue`). An admin cutting a feed off expects nothing more to
  go out, and an event signed under the old secret would fail to verify.
- **Lost on restart, and on a dropped connection.** Events still queued when
  the server stops are gone. A turn that ends while the server is
  disconnected from acpd or restarting sends no `turn.ended`: closing a
  conversation emits nothing, and reattaching finds the turn idle without
  an edge. A receiver that must not miss a turn reconciles through the
  turns route ("Reconciling").
- **The last outcome** (time, and status or error) of the latest attempt
  is kept in memory and answered as `lastDelivery` by
  `GET /project/:projectId/webhook`. A change of target clears it.

### Reconciling

The webhook is the fast path; `GET
/workspace/:id/conversations/:conversationId/turns` is how a receiver
catches up on turns whose `turn.ended` it never got. It answers `{ life,
turns, more? }`: the finished turns of the conversation's current agent
life, oldest first, each with the fields `turn.ended` carries (`turnId`,
`messageIds`, `stopReason`, `reply`, `truncated`), `seq`, its place in the
life counting from 1, and `at`, the time acpd's record dates the turn's
end to (within a second; absent from a record with no time marks). At most
100 come at once (`TURNS_PAGE`), with `more: true` when there are others.

The cursor is a turn's place in its life: `?life=<life>&after=<seq>` lists
the turns after that one, and the two go together. acpd only appends to a
life's record, so a `seq` never moves. `turnId` is no cursor: a background
task's turns share one, and some turns have none. A cursor for a life that
is not the current one lists the current life from its first turn, and the
answer's `life` says so. Earlier lives are rebuilt from each tool's own
history, which keeps no ids, so only the current life is answered. acpd
starts a fresh record, under a new `life`, whenever the agent restarts.

The route reads acpd's record of the life (docs/agent-modes.md "How
content reaches a pane") through the same `TurnTracker` the driver follows
live, with replies capped alike. The two still differ at the edges, so a
receiver pairs a route turn with a webhook it already has by
`messageIds`, never by `turnId` or by comparing replies:

- **The record orders the two directions differently.** The driver sees a
  line the server sends as it writes it; acpd records it as it reads it.
  Agent output sent in between comes after the line live and before it in
  the record. So where a turn's boundary crosses such a line the record can
  split a turn the webhook reported as one, or keep a reply the webhook did
  not have (a message steered into a run that was just ending clears that
  run's message live, but not in the record).
- **The webhook merges what one read holds.** The conversation ends a
  prompt's turn only once the read holding the reply has been handled, so a
  run claude starts later in that read joins the prompt's `turn.ended`,
  which then carries that run's reply ("Pairing replies"). The record
  lists the prompt's turn and the run's turn apart.
- **The webhook can miss a turn's opening.** A turn already running when
  the server attached has empty or partial ids on the webhook ("Pairing
  replies"); the route, reading the whole record, names it.

So a route turn carrying a message id the receiver has not seen in a
webhook is a turn it missed. A route turn with no message ids (a run the
agent started by itself) cannot be paired: from the webhooks alone a
receiver cannot tell whether it got that turn on its own, merged into a
prompted turn, or not at all, so relaying it may repeat a reply a webhook
already delivered.

A `tui` conversation has no record of its turns, and a record past the
1 GiB a reader scans is never read; the route refuses the first with
`NOT_SUPPORTED` (501) and the second with `TOO_LARGE` rather than
answering an empty list, which would read as no turn having finished. It
answers under both drivers alike, since both keep the record on a host
path, and like the transcript route it is open to anyone who may read the
workspace. Each request scans the record from its start, at about the cost
of reading a transcript page.

### URL rules

- **`https`**, to any address. **`http`** only to a literal loopback address
  (`127.0.0.0/8`, `::1`) or `localhost`.
- **No userinfo** (`user:pass@`): the URL is shown to admins and appears in
  delivery errors.
- **Checked on the address dialed, at every attempt.** A name resolved
  when the URL is set can resolve elsewhere later, and `fetch` resolves
  names itself, so a check before calling it proves nothing. For an `http`
  URL the sender resolves the host itself, refuses it if any address it
  resolves to is outside loopback, and dials each checked address in turn
  until one connects, as `fetch` falls back across address families. The
  receiver sees the address as the request's `Host`. It does not hand
  `fetch` a dispatcher with its own `lookup`: Node's bundled undici
  rejects one from another undici major.

### Reaching a private receiver

- **Under `k8s`** a dial to a private address is dropped until the operator
  opens it in the cluster's own policy (docs/workspace-egress.md "Opening an
  internal destination").
- **Certificates** are checked against Node's default CA bundle. A private
  receiver needs a publicly trusted certificate (an ACME DNS challenge
  issues one for a private host) or a loopback tunnel.

## Where it lives

- **Storage**: the `project_webhooks` table, one row per project, cascading
  with it: `url`, `sealedSecret`, `createdAt`.
- **`#domain/webhooks`**: `settings.ts` sets, rotates, removes and reads a
  webhook with its authorization and URL rules; `delivery.ts` is the
  sender (payload, signature, queue, retries, last outcome), `turns.ts`
  answers the turns route, and `limits.ts` holds the bounds of both.
- **Routes**: `GET /project/:projectId/webhook` (URL and last outcome),
  `PUT` with `{ url?, rotateSecret? }` (answers the secret when it made
  one), `DELETE`; `GET /workspace/:id/conversations/:conversationId/turns`
  (`turns.ts`, "Reconciling").
- **CLI**: `yaac config webhook <project> [url] [--rotate-secret]
  [--unset]` shows, sets, rotates and removes it, printing a new secret
  once; `yaac config show` lists the URL.
