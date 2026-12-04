# No-mama workspaces

A workspace created with `noMama` may not call `yaac-mama`: every command it
sends is refused. It is for an agent that reads untrusted input (a PR
comment, an issue, a webhook payload, a web page), so a prompt injection is
held to that workspace's own blast radius instead of reaching the rest of
the project as its owner's delegate.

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
  credential, or with a project volume (`--volume`). Start a privileged run
  (`create --workflow`) on an approved branch it has pushed to.
- **Read what is not its own.** `history`, `fetch` and `logs` read other
  workspaces' conversations, unpushed branches and step output; `list`
  shows every prompt.
- **Mislead.** Retitle workspaces, change the project icon, leave workflows
  awaiting approval, deploy an unpublished site.
- **Disrupt.** Stop or restart siblings, fill the queue, set a group's limit.

Without `yaac-mama` what remains is the workspace's own checkout, its repos'
credentials, its egress allowlist and its compute until its deadline, which
the read-only repo setting, egress rules and a timeout already bound.

It is all or nothing. Even the read commands leak, and a partial allowlist
would need an argument per verb for why it is safe to hand to an attacker.

## Design

**One flag, set at creation, for the workspace's whole life.** `noMama` is a
column on `workspaces`, as `siteId` is, carried by the `workspace-created`
event. A restart keeps it (`prepareRestart` changes no row column), and so
does a rerun (`prepareRerun` copies it, since a rerun of an untrusted run is
just as untrusted). It never changes after creation: a workspace that needs
`yaac-mama` is a new workspace.

**The server refuses it in `callingWorkspace`.** It already refuses a
site's release; it refuses a `noMama` row the same way, with `FORBIDDEN`
naming the reason. Both drivers' transports end there, and `callerOf` is
left alone, so git to a hosted project's remote, which shares the mama
listener, keeps working. Spare pods need nothing: the flag is on the row a
claim writes.

**Under k8s the egress proxy refuses it too**, so a no-mama pod never opens
a connection into the server process with a command, as a release never
does (docs/public-sites.md "Cut off from the server"). The workspace's
egress registration gets `noMama`, and `relayMamaRequest` answers 403 to
`MAMA_PATH` for it. Unlike a release's, the refusal leaves
`HOSTED_GIT_PATH` relayed, since the workspace has a checkout to push.
Either check is enough alone.

**It carries through everything that launches later.** A field beside
`nonInteractive` in `queuedWorkspaceSettingsSchema`, `routineSettingsSchema`
and the draft settings, stored on `queued_workspaces`, `routines` and
`draft_workspaces`, copied into `prepareStart` at launch as `nonInteractive`
is. A routine whose runs read untrusted input therefore starts every run
cut off. A delegate may set it on an entry or routine but not clear it,
held as the permission-mode ceiling is: clearing it is a person's edit.

**Every create surface takes it**: the `/workspace/create` and queue
routes, routine routes, `yaac workspace create`/`queue` and `yaac routine`
(`--no-mama`), `yaac-mama create`/`queue`/`routine` (an agent may start a
no-mama sibling; it is the natural fan-out for reviewing untrusted PRs),
and the webapp's new-workspace pane, as a toggle beside the permission
mode. Token delegates use the same routes, which covers an integration
starting a workspace per incoming message. Listings show the flag (a
`no-mama` tag in `yaac-mama list`, the CLI list and the sidebar).

**The binary and skills stay installed, and the agent learns at its first
call.** yaac adds nothing about `yaac-mama` to an agent's prompt: what an
agent knows of it comes from the builtin skills its tool lists (`yaac-mama`,
`push-pr`, `review-pr`, `spawn-pr-reviewers`, `sync-upstream`,
`yaac-watch-prs`) and from whatever the project's own `CLAUDE.md` or
`AGENTS.md` says. Hiding the skills would not remove the project's text,
and per workspace it is not possible anyway: under k8s they come from the
helpers every pod of a server build mounts, spares included, and under
containerless they are linked per project (`reconcileSharedSkillRoots`).
So the workspace's environment gets `YAAC_NO_MAMA=1`, the `yaac-mama`
script answers without making a request that this workspace was created
without it, and the skills that use it say up front that it fails there.
The prompt the person wrote is delivered unchanged.

**What it costs the agent.** Every command goes, including `as-repo` (the
only way to another repo's `GH_TOKEN` in a multi-repo workspace),
`set-base`, and stopping itself. Self-stop could be allowed, but all or
nothing keeps one rule with no per-verb exceptions. A no-mama workspace
should usually have a timeout, since it cannot wind itself down; the create
surfaces suggest one rather than require it.

## Drivers

Under k8s this is a boundary: a pod reaches the server only through the
egress proxy's relay, and it holds no other credential for it.

Under containerless it is not. The agent runs as the user and can run the
`yaac` CLI as them in person, as for every delegate check there
(docs/multi-user.md "Trust model"). The flag is still accepted there, so
the interface is the same on both drivers; containerless is already
understood to isolate less. The token is still minted, since the
workspace's git to a hosted remote uses it. The flag still stops an agent
that only follows the obvious path, and the docs say it is not a boundary
there.

## What it does not do

It limits what the workspace does, not what others do to it. Other agents
of the project and token delegates can still stop, restart, message it, or
change its deadline. A deadline no agent can move is a separate feature (a
person-set lock on it), not part of this.
