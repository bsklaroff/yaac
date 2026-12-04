# No-mama workspaces

A workspace created with `noMama` may not call `yaac-mama`, reaches only its
own repos with git, and under k8s writes nothing its siblings read but its
repos' branches and a volume it was given (see "What `noMama` leaves"). It is
for an agent that reads untrusted input (a PR comment, an issue, a webhook
payload, a web page), so a prompt injection there cannot reach the rest of
the project as its owner's delegate, or plant something a workspace that
can will run.

## Why

A workspace's `yaac-mama` call acts as a delegate of the project's owner,
scoped to the project (docs/multi-user.md "Authorization"). Its permission
mode is a ceiling on what it launches, but an agent reading untrusted input
is usually at `bypass` under k8s, so the ceiling holds back little. An
injected agent with `yaac-mama` can:

- **Persist.** Edit an init workflow (`workflow edit --init`), which runs in
  every new workspace of the project, the person's own included; plain init
  steps need no approval (docs/workflows.md "Approvals"). Make a routine
  that starts the injected prompt on a schedule, or queue workspaces that
  start after this one is stopped.
- **Spread.** `send` the injected text to a sibling mid-task. `create` a
  workspace with any of the project's repos (`--repo`) and so its
  credential, or with a project volume (`--volume`).
- **Read what is not its own.** `history`, `fetch` and `logs` read other
  workspaces' conversations, unpushed branches and step output; `list`
  shows every prompt.
- **Mislead.** Retitle workspaces, change the project icon, leave workflows
  awaiting approval, deploy an unpublished site.
- **Disrupt.** Stop or restart siblings, fill the queue, set a group's limit.

It is all or nothing. Even the read commands leak, and a partial allowlist
would need an argument per verb for why it is safe to hand to an attacker.

## What else a workspace reaches without `yaac-mama`

Refusing `yaac-mama` closes every server door a pod has, but two write
paths need no server call, and each lets an injected agent plant something
a sibling with `yaac-mama` then runs:

- **The project's shared mounts.** Under k8s every pod of a project mounts
  its tool homes read-write (docs/workspace-storage.md "Sandbox-writable
  dirs"): hooks in `settings.json`, MCP servers, user skills, `CLAUDE.md`.
  Auto-memory and `cacheVolumes` are shared too. `noMama` cuts these (see
  "Private tool homes").
- **Git to the project's other repos.** The proxy's https grants, the
  `GH_TOKEN` placeholder swap and hosted git (`serveHostedRepo`) are all
  scoped to the project, not the workspace, so any linked repo's
  credential is a path away. `noMama` scopes them to the workspace's own
  repos (see "Git reach").

What `noMama` leaves, and what bounds each:

- **Pushes to its own repos that run elsewhere.** A fast-forward of the
  default branch passes `guardDefaultBranch`, and every new workspace starts
  from it. A push to a branch approved for run secrets runs at the next
  routine tick or follow deploy (docs/workflows.md "Approvals"). A push to a
  ref an OIDC binding names mints that identity (docs/multi-user.md "Trust
  model"). These are bounded by making the repo read-only, by branch
  protection, by approving no branch the project's agents can push, and by
  binding an OIDC identity to a GitHub `environment` rather than a branch.
- **A project volume it was given.** A volume (docs/workspace-volumes.md)
  is the project's, later workspaces mount it, and a restart reattaches the
  one a workspace last held. Attaching one to a no-mama workspace is an
  explicit choice, by a person or by a delegate that could write the volume
  itself; it is bounded by not giving one, or giving one kept for untrusted
  work.
- **Its egress allowlist**, bounded by the project's egress rules.
- **Its compute while it runs**: its pod's resource limits, and how many
  run at once only where its group has a workspace limit. Its deadline is
  housekeeping, not a bound (see "Timeouts").
- **A yaac token, if someone puts one in the workspace's environment.** The
  token listener is reachable through the proxy; nothing stops a token
  someone hands the workspace.

## Design

**One flag, set at creation, for the workspace's whole life.** `noMama` is a
column on `workspaces`, as `siteId` is, carried by the `workspace-created`
event. Nothing a restart writes touches it: a resume emits
`workspace-life-started`, never `workspace-created`. `prepareRerun` copies
it, for `rerun` and `rerun --interactive` alike, since a rerun of an
untrusted run is just as untrusted. A create rolled back into a draft
(stopped mid-create, or `draftOnFailure`) keeps it, so a retry from the
draft does not drop it. It never changes after creation: a workspace that
needs `yaac-mama` is a new workspace.

**The server refuses `yaac-mama` in `callingWorkspace`.** It already
refuses a site's release; it refuses a `noMama` row the same way, with
`FORBIDDEN` naming the reason. Both drivers' transports end there, and
`callerOf` is left alone, so git to a hosted project's remote, which
shares the mama listener, keeps working. The check is on the workspace, not
the session, so an agent another workspace opens in it (`create
--workspace`) is refused too.

**Under k8s the egress proxy refuses it too**, so a no-mama pod never opens
a connection into the server process with a command, as a release never
does (docs/public-sites.md "Cut off from the server"). The workspace's
egress registration gets `noMama`, and `relayMamaRequest` answers 403 to
`MAMA_PATH` for it. Unlike a release's, the refusal leaves
`HOSTED_GIT_PATH` relayed, since the workspace has a checkout to push.
Either check is enough alone.

**Git reach is the workspace's own repos and their upstreams, read-only.**
A no-mama workspace's egress registration names its repos, and the proxy's
`httpsGrants` and `ghTokenSwap` serve only those and, for a fork, its
upstream with the read-only grant it has today (docs/repo-forks.md "What a
workspace can reach"), so a fork can still catch up. So a request under another linked repo's
path leaves without a credential and a placeholder for another repo is not
swapped. `serveHostedRepo` checks the calling workspace's repos (and their
`forkOf` upstreams) rather than the project's for a no-mama row. Under containerless the workspace's
gitconfig already carries only its own repos' credentials, and the hosted
check covers hosted remotes.

**Private tool homes (k8s).** A no-mama pod mounts none of the project's
shared writable state: its tool homes are a per-workspace copy, seeded at
create from the shared homes' configuration (settings, credential
sentinels, skills, `CLAUDE.md`; not caches or other workspaces' state) and
deleted with the workspace. It gets no shared auto-memory and no
`cacheVolumes`. This is the mirror of a release's mount filter
(`releaseMountPaths` in `createWorkspace`), which keeps a release from
*reading* what agents could plant; this keeps a no-mama workspace from
*writing* what siblings read. Because its pod spec differs from a spare's, a
no-mama create never claims a spare pod
(docs/generic-workspace-pods.md "A claim"), and starts as slowly as a
create without one. Under containerless the agent runs in the user's real
`$HOME`, so there is nothing to make private.

**It carries through everything that launches later.** A field in
`queuedWorkspaceSettingsSchema` and `routineSettingsSchema`, stored on
`queued_workspaces` and `routines` and copied into `prepareStart` at launch
as `nonInteractive` is, and in `draftWorkspaceSettingsSchema` (which has no
`nonInteractive`), stored on `draft_workspaces`. A routine whose runs read
untrusted input therefore starts every run cut off. A delegate may set it
on an entry or routine but not clear it: `updateQueuedWorkspace` and
`updateRoutine` refuse a delegate's patch that sets it false on a row where
it is true, with `isPerson` exempt. That is a new comparison against the
stored row, beside the ceiling check rather than part of it. A delegate can
still delete the entry and make one without the flag, as it can make any
normal workspace, so the rule guards against careless edits; it is not a
boundary between workspaces.

**Every create surface takes it**: the `/workspace/create` and queue
routes, routine routes, `yaac workspace create`/`queue` and `yaac routine`
(`--no-mama`), `yaac-mama create`/`queue`/`routine` (an agent may start a
no-mama sibling; it is the natural fan-out for reviewing untrusted PRs),
and the webapp's new-workspace pane, as a toggle beside the permission
mode, loaded back when the pane reopens a draft, queued entry or routine.
Token delegates use the same routes, which covers an integration starting a
workspace per incoming message. Listings show the flag (a `no-mama` tag in
`yaac-mama list`, the CLI list and the sidebar).

**The binary and skills stay installed, and the agent learns at its first
call.** yaac adds nothing about `yaac-mama` to an agent's prompt: what an
agent knows of it comes from the builtin skills its tool lists (`yaac-mama`,
`push-pr`, `review-pr`, `spawn-pr-reviewers`, `sync-upstream`,
`yaac-watch-prs`) and from whatever the project's own `CLAUDE.md` or
`AGENTS.md` says. Hiding the skills would not remove the project's text,
and under k8s they come from the helpers every pod of a server build
mounts. So the workspace's environment gets `YAAC_NO_MAMA=1`, derived from
the row in every life (`createWorkspace` rebuilds the environment each
time), the `yaac-mama` script answers without making a request that this
workspace was created without it, and the skills that use it say up front
that it fails there. The prompt the person wrote is delivered unchanged.

**What it costs the agent.** Every command goes, including `as-repo`,
`set-base`, and stopping itself. Self-stop could be allowed, but all or
nothing keeps one rule with no per-verb exceptions.

## Timeouts

The deadline is housekeeping, not part of the boundary: a no-mama
workspace cannot wind itself down, so a delegate's create or queue of one
without `--timeout` gets a default of one hour. A routine's runs keep
their own default, stopping at the next tick. A person's create is not
defaulted.

Any delegate of the project may still extend or clear its deadline once
`/workspace/timeout` is delegate-level (docs/routines.md "Timeouts"), and a
delegate's restart without `--timeout` gives it the same length again. That
is accepted because nothing in this plan relies on the deadline to bound
what the workspace reaches, and `noMama` limits what the workspace does,
not what others do to it. A deadline no agent can move is a separate
feature (a person-set lock), not part of this.

## Drivers

Under k8s this is a boundary: a pod reaches the server only through the
egress proxy's relay and holds no other credential for it, its git reaches
only its own repos, and it writes nothing shared but those repos' branches
and a volume it was given (see "What `noMama` leaves").

Under containerless it is not. The agent runs as the user and can run the
`yaac` CLI as them in person, as for every delegate check there
(docs/multi-user.md "Trust model"), and its tool homes are the user's own.
The flag is still accepted there, so the interface is the same on both
drivers; containerless is already understood to isolate less. The token is
still minted, since the workspace's git to a hosted remote uses it, and the
docs say the flag is not a boundary there.

## What it does not do

**It limits what the workspace does, not what others do to it.** Other
agents of the project and token delegates can still stop, restart and
message it, or change its deadline.

**Its output is untrusted input to whatever reads it.** A parent that
started it reads its `history`, `logs`, `fetch`ed branches and generated
title, and a project webhook's `turn.ended` carries an `excerpt` of its
last message (docs/webhooks.md). All of that is text the injection could
shape, landing somewhere that has `yaac-mama`. `WebhookEvent` carries
`noMama`, so a receiver can tell which excerpts came from a no-mama
workspace.

## Phases

1. The flag and its carry-through, both refusals, git scoped to the
   workspace's repos, the timeout default, and the webhook field.
2. Private tool homes. Until it ships, the docs say plainly that under k8s
   a no-mama workspace can still plant hooks, skills or memory its siblings
   load, so the flag is not yet a boundary on either driver.
