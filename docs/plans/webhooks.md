# Project webhooks

## Goal

Let a program learn what a project's agents are doing without polling: when
a chat-mode agent finishes a turn or hits an error, the
server POSTs a signed JSON event to a URL the project's owner configured.
The main caller in mind is a backend that starts workspaces through a token
on the token listener (docs/remote-hosting.md "Token access") and wants to
act when their turns end, but nothing about a webhook depends on tokens.

Decisions (confirmed with the user):

- **A webhook belongs to a project**, not to a token binding, a user or the
  install. One per project.
- **Only the project's owner, in person, configures it.** No delegate does:
  not a workspace's `yaac-mama`, not a token.
- **ACP only.** `tui` agents send nothing.
- **Two events, kept minimal**: `turn.ended`, carrying an excerpt of the
  turn's final message, and `error`.
- **Payloads are thin**: ids and a short excerpt, never a whole transcript.
- **Every request is signed** with HMAC-SHA256 under a secret the server
  generates.
- **`https` only**, except `http` to loopback.
- **Private addresses are allowed.**
- **Delivery is best effort**: in memory, a few retries, lost on restart.

## Why a project

A project has exactly one owner, who alone starts workspaces in it, and
everything inside it is theirs (docs/multi-user.md "Users and owners"). A
webhook on the project therefore covers one person's workspaces and never
crosses users, so it raises no consent question on a shared server. It
covers every workspace in the project however it was started (in person,
by an agent through `yaac-mama`, by a token, by a routine or the queue), and
it works the same under every access mode and both drivers. What a
receiver on a private network needs in addition is under "Reaching a
private receiver".

The alternatives, and why not:

- **On a token binding.** It ties push to holding a token, so someone who
  only wants notifications would have to make a token with real API access
  and never use it. A URL and secret change more often than a token, which
  has no update path. And an OIDC binding names a short-lived CI identity
  with nothing listening. A token-driven backend keeps to its own
  workspaces by the `workspaceId`s its create calls returned ("Events").
- **On a user**, covering all their projects. Equivalent to a project
  webhook on each, so it can come later as an "all my projects" setting.
- **Install-wide, set by an admin.** Reads would allow it, since every user
  reads everything, but it sends teammates' activity to a URL they did not
  choose, against the expectation that projects are private. Left out until
  someone needs an org-wide feed.

## Trust

A webhook can reveal no more than a token already can: a token reads what
any user reads, from off the tailnet. What a webhook adds is that the server
dials a URL someone chose, which sets these rules:

- **A person sets it, never a delegate.** An agent that could set one could
  have the server post its conversation to any public URL, around its
  workspace's egress allowlist under `k8s`. Set and rotate take
  `authorizeProject(actor, id, 'owner')`, which refuses every delegate, as
  the token binding routes are a person's.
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
| `turn.ended` | the conversation emits `turn-end` | `stopReason`, and `excerpt`: the first 500 characters of the turn's final agent message ("The excerpt") |
| `error` | the conversation emits `error`, for example a failed handshake, the agent process exiting, a prompt that could not be delivered or was refused, or a refused model, mode or effort switch | `message` |

Every payload also carries `id` (unique per event, the same across retries),
`event`, `at`, `projectId`, `workspaceId`, the workspace's `title`,
`queuedId` and `routineId` (when it launched from the queue) and
`sessionId`, and, once the handshake has given one, `conversationId` (an
`error` from a failed handshake has none). Anything fuller is read back
through the API.

A backend keeps to the workspaces it started by the `workspaceId`s its own
create calls returned. The workspace's `createdVia` label is not a filter:
it is set only on a delegate's direct start, so a workspace a token queued
or a routine fired has none, a sibling a token's agent spawned names that
workspace, and a label can name a deleted binding.

A workspace that was queued, or that a routine fired on its schedule, is
recognised by the queue entry it launched from. Queuing answers the entry's
id, and from the moment the entry claims its launch, before the workspace's
agent starts, the workspace's list entries (running and stopped) carry it
as `queuedId`, and the entry's routine as `routineId`
(docs/queued-workspaces.md "Launching"). A payload carries the same two
fields, looked up when the event is built, so a backend that queued work
or owns a routine matches its events without a second call.

`tui` agents are left out because their only turn signal is the status
classifier reading a spinner in the terminal title, and their message text
would have to be parsed from each tool's transcript files. Each message as
it completes, user prompts, permission asks and workspace deaths are not
events yet; each is a later addition to the table.

### The excerpt

The conversation's live socket carries only turn boundaries, errors and
notices (`AcpConversation.emit`); its content is in acpd's record. So when
`turn-end` arrives, the sender reads the record's last page once and takes
the turn's final agent message: the main thread's (no `thread`) last run
of `agent` chunks after its last other content event (`user`, `thought`,
`tool`, `plan`). Subagents' chunks and bookkeeping kinds (`usage`,
`tool-output`, `commands` and the like) are skipped.

acpd writes each line to the record before relaying it, so the turn's
chunks are there by the time `turn-end` is. A turn that ends with no agent
text (a cancel, a refusal, a tool call last), or a record past
`MAX_ACP_SCAN_BYTES`, sends no `excerpt`. Nothing follows the record
between turns, so a webhook costs nothing while its agents are idle.

## Delivery

```
POST <url>
Content-Type: application/json
X-Yaac-Event: turn.ended
X-Yaac-Delivery: <id>
X-Yaac-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
```

A receiver verifies the signature over the raw body and rejects a `t` more
than five minutes from its own clock, which bounds replays. Each attempt
signs with a fresh `t`; `X-Yaac-Delivery` stays the same, so a receiver can
drop a repeat.

- **The secret** is 32 random bytes, generated by the server when the
  webhook is set or rotated, stored sealed with the server's secret key like
  every other stored secret, and shown once, as 64 hex characters. A
  receiver keys the HMAC with that 64-character string itself, its ASCII
  bytes, and does not hex-decode it. `docs/webhooks.md` gives a one-line
  check, such as Python's `hmac.new(secret.encode(), f"{t}.{body}".encode(),
  "sha256").hexdigest()`.
- **One queue per project**, in memory and in order, holding at most 100
  events and dropping the oldest past that.
- **Each attempt** times out after 10 s. A network error, a 5xx or a 429 is
  retried, for three attempts in all, about 1 s and 5 s apart. Anything else
  ends the event. Redirects are never followed, so a receiver cannot bounce
  a signed request somewhere else.
- **Deleting, changing the URL or rotating drops the queue** and abandons a
  retry in flight. An admin cutting a feed off expects nothing more to go
  out, and an event signed under the old secret would fail to verify.
- **Lost on restart, and on a dropped connection.** Events still queued when
  the server stops are gone. A turn that ends while the server is
  disconnected from acpd or restarting sends no `turn.ended`: closing a
  conversation emits nothing, and reattaching finds the turn idle without
  an edge. A receiver that must not miss a turn reconciles through the API.
- **The last outcome** (time, and status or error) is kept in memory for the
  owner to see.

### URL rules

- **`https`**, to any address. **`http`** only to a literal loopback address
  (`127.0.0.0/8`, `::1`) or `localhost`.
- **No userinfo** (`user:pass@`): the URL is shown to admins and appears in
  delivery errors.
- **Checked on the address dialed, at every attempt.** A name resolved when
  the URL is set can resolve elsewhere later, and `fetch` resolves names
  itself, so a check before calling it proves nothing. An `http` URL is
  sent through a dispatcher whose `lookup` resolves the host, refuses any
  address outside loopback, and connects to the address it checked.

### Reaching a private receiver

- **Under `k8s`** a dial to a private address is dropped until the operator
  opens it in the cluster's own policy (docs/workspace-egress.md "Opening an
  internal destination").
- **Certificates** are checked against Node's default CA bundle. A private
  receiver needs a publicly trusted certificate (an ACME DNS challenge
  issues one for a private host) or a loopback tunnel. Trusting a CA per
  webhook is a later addition.

## How it fits together

- **Storage**: a `project_webhooks` table, one row per project, cascading
  with it: `url`, `sealedSecret`, `createdAt`. A Drizzle migration,
  `add_project_webhooks`.
- **`#domain/webhooks`**, a new sealed folder: set, rotate, remove and read,
  with their authorization (owner in person; an admin may read and delete),
  and the sender (payload, signature, queue, retries, last outcome). It
  joins `title` from the workspace row, which the runtime cannot read.
- **The conversation tap.** `src/runtime` cannot import domain, so
  `#runtime/agents` exposes a hook registered from above, a single listener
  in the house style (`onWaitingEnded`), fired as an ACP conversation
  connects and closes. It hands over the identity the construction site in
  `acp-driver.ts` holds (`projectId`, `workspaceId`, `sessionId`, then
  `conversationId` once `onSessionId` fires) and its record, and passes on
  its `emit` (filtered to `turn-end` and `error`; the notices go through it
  too). The composition root registers the sender, which acts on a
  conversation's events only while its project has a webhook.
- **Routes**: `GET /project/:projectId/webhook` (URL and last outcome),
  `PUT` with `{ url?, rotateSecret? }` (answers the secret when it made
  one), `DELETE`. Each has a row in `test/api/route-matrix.ts`, the same
  under both drivers, with `access: 'owner'`; the admin path is in
  `write-routes.test.ts`.
- **CLI**: `yaac config webhook <project> [url] [--rotate-secret]
  [--unset]`, beside the other project settings. With no argument it prints
  the URL and the last outcome; setting a URL the first time, or rotating,
  prints the secret once. `yaac config show` lists it, and docs/cli.md gets
  the entry.
- **Webapp**: a Webhook section in the project's settings, with the same
  operations and the last delivery.

## Pull requests

1. **This plan.**
2. **A, server settings and routes**: the table and migration,
   `#domain/webhooks` with set, rotate, remove and read and their
   authorization and URL rules, the routes and their matrix rows, and the
   admin and delegate cases in `write-routes.test.ts`. The domain exposes
   `onWebhookChanged`, fired on a remove, a URL change or a rotate, for B
   to drop a project's queue on; `GET` answers `lastDelivery: null` until
   B keeps one. Once A's routes exist, B, C and D proceed in parallel.
3. **B, server delivery**: the conversation tap and its wiring, the
   sender (excerpt, payload, signature, queue, retries, last outcome).
   Unit tests under `packages/server/test/domain/webhooks/`, faking `fetch`
   at the process boundary: the signature, retries, the queue bound and its
   drop on change, refused redirects, a loopback name resolving elsewhere,
   and the excerpt across interleaved events and threads. B moves this plan
   into `docs/webhooks.md` as the reference, with pointers from
   docs/remote-hosting.md "Token access" (keeping to the workspaces a
   backend created) and docs/multi-user.md (who owns a webhook).
4. **C, CLI**: `yaac config webhook`, its unit matrix against the fake
   API, and an e2e journey in `test/e2e-containerless/` with a receiver on
   loopback that checks a signed `turn.ended` with its excerpt arrives,
   then rotates and unsets. The fake ACP adapter (`fakeAcpAdapter` in
   `test/support/containerless-rig.ts`) is extended to stream a reply as
   `agent_message_chunk`s, which it does not today. Its delivery check
   needs B.
5. **D, webapp**: the settings section.
