# Project webhooks

## Goal

Let a program learn what a project's agents are doing without polling: when
a chat-mode agent finishes a turn, finishes a message, or hits an error, the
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
- **Three events, kept minimal**: `turn.ended`, `message`, `error`.
- **Payloads are thin**: ids and a short excerpt, never a whole transcript.
- **Every request is signed** with HMAC-SHA256 under a secret the server
  generates.
- **`https` only**, except `http` to a loopback address.
- **Private addresses are allowed.**
- **Delivery is best effort**: in memory, a few retries, lost on restart.

## Why a project

A project has exactly one owner, who alone starts workspaces in it, and
everything inside it is theirs (docs/multi-user.md "Users and owners"). A
webhook on the project therefore covers one person's workspaces and never
crosses users, so it raises no consent question on a shared server. It
covers every workspace in the project however it was started (in person,
by an agent through `yaac-mama`, by a token, by a routine or the queue), and
it works the same under every access mode and both drivers.

The alternatives, and why not:

- **On a token binding.** It ties push to holding a token, so someone who
  only wants notifications would have to make a token with real API access
  and never use it. A URL and secret change more often than a token, which
  has no update path. And an OIDC binding names a short-lived CI identity
  with nothing listening. A token-driven backend gets what it needs from a
  project webhook by filtering on `createdVia`.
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
  workspace's egress allowlist under `k8s`. This is the reason an agent
  cannot mint a token either.
- **An admin can see and delete any project's webhook**, as they can any
  token binding, so a departed user's feed can be cut off without them.
- **The owner sees where events go**: the URL and the last delivery's
  outcome. The secret is shown once.
- **Private addresses are allowed.** Under `containerless` the server can
  then be pointed at anything the host reaches, loopback and cloud metadata
  included; that substrate already gives a workspace the server's own reach
  (docs/multi-user.md "Trust model"), so this adds nothing a project owner
  could not already do. Under `k8s` the server pod's egress policy still
  keeps it off internal addresses unless the operator opens one
  (docs/server-in-cluster.md "The server's own egress").

## Events

| Event | Sent when | Adds |
|---|---|---|
| `turn.ended` | the ACP client emits `turn-end` | `stopReason` |
| `message` | an agent message is complete: its `agent` chunks are gathered until an event of another kind arrives or the turn ends | `excerpt`, its first 500 characters |
| `error` | the ACP client emits `error` (a failed handshake, the agent process exiting, a refused model, mode or effort switch) | `message` |

Every payload also carries `id` (unique per event, the same across retries),
`event`, `at`, `projectId`, `workspaceId`, the workspace's `title`,
`sessionId`, `conversationId` and `createdVia` (such as `token ci`), so a
backend can keep to the workspaces it started. Anything fuller is read back
through the API.

`tui` agents are left out because their only turn signal is the status
classifier reading a spinner in the terminal title, and their message text
would have to be parsed from each tool's transcript files. User prompts,
permission asks and workspace deaths are not events yet; each is a later
addition to the table.

## Delivery

```
POST <url>
Content-Type: application/json
X-Yaac-Event: turn.ended
X-Yaac-Delivery: <id>
X-Yaac-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
```

A receiver verifies the signature over the raw body and rejects a `t` far
from its own clock, which bounds replays.

- **The secret** is 32 random bytes, generated by the server when the
  webhook is set or rotated, stored sealed with the server's secret key like
  every other stored secret, and shown once.
- **One queue per project**, in memory and in order, holding at most 100
  events and dropping the oldest past that.
- **Each attempt** times out after 10 s. A network error, a 5xx or a 429 is
  retried, for three attempts in all, about 1 s and 5 s apart. Anything else
  ends the event. Redirects are never followed, so a receiver cannot bounce
  a signed request somewhere else.
- **Lost on restart.** Events still queued when the server stops are gone.
  A receiver that must not miss a turn reconciles through the API.
- **The last outcome** (time, and status or error) is kept in memory for the
  owner to see.

## How it fits together

- **Storage**: a `project_webhooks` table, one row per project, cascading
  with it: `url`, `sealedSecret`, `createdAt`. A Drizzle migration,
  `add_project_webhooks`.
- **`#domain/webhooks`**, a new sealed folder: set, rotate, remove and read,
  with their authorization (owner in person; an admin may read and delete),
  and the sender (payload, signature, queue, retries, last outcome).
- **The event tap.** `src/runtime` cannot import domain, so
  `#runtime/agents` exposes a single-listener hook, `onAcpEvent(fn)`, in the
  style of the status store's `onWaitingEnded`. The ACP client's existing
  `onEvent` tap calls it with the conversation's identity, and the
  composition root registers the sender there.
- **Routes**: `GET /project/:projectId/webhook` (URL and last outcome),
  `PUT` with `{ url?, rotateSecret? }` (answers the secret when it made
  one), `DELETE`. Each has a row in `test/api/route-matrix.ts`, the same
  under both drivers.
- **CLI**: `yaac project config webhook <project> [--url <url>]
  [--rotate-secret] [--unset]`. With no option it prints the URL and the
  last outcome; setting a URL the first time, or rotating, prints the secret
  once.
- **Webapp**: a Webhook section in the project's settings, with the same
  operations and the last delivery.

## Pull requests

1. **This plan.**
2. **Server**: the table and migration, `#domain/webhooks`, the
   `onAcpEvent` hook and its wiring, the routes and their matrix rows. Unit
   tests under `packages/server/test/domain/webhooks/`, faking `fetch` at
   the process boundary: the signature, retries, the queue bound, refused
   redirects and URLs, and a delegate refused. `write-routes.test.ts` for
   who may call each route.
3. **CLI**: the command, its unit matrix against the fake API, and an e2e
   journey in `test/e2e-containerless/` with a receiver on loopback that
   checks a signed `turn.ended` and `message` arrive from a fake ACP agent,
   then rotates and unsets.
4. **Webapp**: the settings section.

PR 2 moves this plan into `docs/webhooks.md` as the reference, with
pointers from docs/remote-hosting.md "Token access" (filtering on
`createdVia`) and docs/multi-user.md (who owns a webhook).
