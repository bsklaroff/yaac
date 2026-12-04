# Multi-user installs

Several teammates can share one always-on yaac install. Each has their own
projects, workspaces, tool and git credentials, preferences and
`Dockerfile.user`. Each can also see everything every other user has,
read-only, by picking that user in the sidebar's user switcher.

How the server identifies callers, and the access modes that decide who it
admits, are in docs/remote-hosting.md ("Access modes", "Security model").
This doc covers what happens once a request has a user.

## Trust model

The tailnet is the trust boundary. Users are teammates who trust each other
and the host admin, so per-user separation is organizational (own data, own
credentials, own workspaces), not a defense against a hostile teammate. The
defense against hostile code is the gVisor and egress sandbox around
workspace pods. Public sites' hostnames are shared the same way: one a
site lets go is any admin's to claim (docs/public-sites.md "Sites and
releases").

**Separation is a `k8s` property.** Under `k8s` a workspace holds sentinel
credentials and the egress proxy swaps in its owner's real ones, so a
user's agent never sees another user's tokens. Under `containerless`
(docs/containerless-driver.md) every workspace is a tmux server running as
the server's OS user, with real tokens in its checkout. Any workspace,
like any process on the host, can therefore read every user's data, and
can also **act as** any user: a request to the server's loopback port that
carries `Tailscale-User-Login` is taken as coming through serve, so a
forged login gets that user's writes and attaches. The ownership code
runs unchanged there and gives grouping, read-only views and attribution,
not protection; the webapp says that this substrate does not separate
users. Under `k8s` only the host can forge those headers, since workspace
pods cannot reach the server. Nor can a user steer the server's own dials,
such as cloning a project's remote, into the cluster's internal addresses
(docs/server-in-cluster.md "The server's own egress").

A token on the token listener widens who reaches the server beyond the
tailnet (docs/remote-hosting.md "Token access"). **Under `containerless` a
token is code execution on the host, from the network the listener's
address is on**: it can start a workspace, which runs as the server's OS
user with real credentials, and the binding's ceiling decides only whether
that agent asks before running a command. Every workspace there can also
read the key, the database and any token file. And **an agent able to push
to a GitHub ref an OIDC binding names can mint that identity**, with its
owner's git credential, gaining an agent's reach across all of its user's
projects at the binding's ceiling; bind a GitHub `environment` with
required reviewers rather than a branch.

## Users and owners

- **Users.** The `users` table has one row per tailnet login, written by
  `identify()` on first sight (`seeTailnetUser`, at most hourly after), plus
  the built-in user with the fixed id `BUILT_IN_USER_ID` (the nil uuid).
  A `local` install's caller is always the built-in user, which has no
  login until a switch to `tailnet` with `--admin` gives it one. `GET
  /whoami` answers the caller and the install's users with their roles; a
  `tailnet` install leaves a login-less built-in user out of the list.
- **One server, one principal per request.** Users partition the data, not
  the process. The request's `Principal` (with its `userId`) is passed down
  as an argument; the event union, the driver contract, `src/runtime` and
  `src/lib` know nothing about users. Observed facts never carry an owner.
  A process per user would need a facade at every call site and a
  back-channel for cross-user reads, would buy isolation the trust model
  does not ask for, and would rule out writes that several users make
  together.
- **Projects are private.** `projects.owner` names the one user who may
  change a project or start workspaces in it. Everything inside a project
  (workspaces, queued workspaces, drafts, groups, agent sessions, env vars
  and secrets, workflows, its config, which repos it links) belongs to the
  project's owner and carries no owner of its own.
- **Repos are private too.** `repos.owner` names the one user who may
  change a repo (its credential, its default branch, sharing, delete), and
  a project links only repos its owner may use (docs/project-repos.md). Two
  users adding the same GitHub URL get two unrelated repos, each with its
  own main clone and git credential: a main clone holds what its owner's
  credential fetched, so a second user reading it would read a private
  repo without ever proving access. The one exception is a repo the server
  hosts, which its owner can share: the other user links the same repo, and
  so the same main clone, into projects of their own rather than becoming a
  second owner (docs/hosted-projects.md "Sharing").
- **User-scoped rows** carry an `owner`: `preferences` (git identity, time
  zone), `shortcut_overrides`, `git_credentials` (names unique per owner)
  and `tool_credentials`. Their stores take the owner's id as an argument
  and do no authorization: routes pass the caller's id, and code acting for
  a project passes `projects.owner`.
- **Token bindings** (`token_bindings`, docs/remote-hosting.md "Token
  access") belong to the user they act as, who alone makes them, in person;
  labels are unique per owner. An admin may list and delete anyone's, so a
  leaked token can be cut off without its owner, but makes none for
  another user; to anyone else another user's binding is not found. A
  binding cascades with its owner's row.
- **Webhooks** (`project_webhooks`, docs/webhooks.md) belong to their
  project, and so to its owner, who alone sets or rotates one, in person.
  An admin may read and delete any project's, so a departed user's feed can
  be cut off without them.

## Roles

Every user is an **admin** or a **member** (`users.role`). Admins alone
publish sites, and deploy or start published ones (docs/public-sites.md
"Publishing"), set the install's image build concurrency, and set roles;
members have every other access a user has, building and deploying
unpublished sites included. "Owner" is a project's
owner and nothing else.

- **Admins are peers.** Any admin may promote or demote anyone, themself
  included, through `PUT /users/:userId/role`, Settings → Users or `yaac
  user role`. The last admin cannot be demoted (`CONFLICT`).
- **In a `tailnet` install every admin has a login.** A login-less user is
  not listed and cannot be given a role, so "no admin" is a plain count.
  A `local` install's one user, the built-in user, is its admin.
- **Admins come from the host.** Whoever runs the server already controls
  everything, so `yaac server start|restart` and `yaac cluster install`
  take a repeatable `--admin <login>` (docs/remote-hosting.md "Access
  modes"):

  | Start | no `--admin` | one | several |
  |---|---|---|---|
  | fresh `tailnet` | refused | sets the admins | sets the admins |
  | `local` → `tailnet` | refused | takes over the local data and is the admin | refused |
  | `tailnet` with no admin (from before roles) | refused | sets the admins | sets the admins |
  | `tailnet` with an admin | no change | replaces the admins | replaces the admins |
  | `local` | no change | refused | refused |

  A start with no admin takes them from `YAAC_ACCESS_ADMINS` in
  `settleAccessMode`, in one transaction with the mode, giving each new
  login a row its first visit finds. Afterwards the list `--admin` gives
  replaces the admins through the admin socket. When that revokes anyone
  the CLI says who and asks, or without a terminal refuses unless
  `--yes`; the write names the admins it was confirmed against and is
  refused if they changed meanwhile. `yaac cluster install` asks the
  running server's socket before it touches the server, so a refusal
  leaves the old server running; with no server pod, or one whose socket
  is missing (from before roles), refuses (`local`) or does not answer in
  time, it asks the new server after the rollout instead. A confirmed answer is not asked again unless
  the admins changed in between. The CLI then lists the admins,
  marking any who have not signed in, which shows a mistyped login. This
  is also the way back for an install whose admins have all left.
- **The admin socket** is `admin.sock` in the install's tmp dir
  (`installTmpDir`, short enough for the socket path limit). That name is
  predictable, so another OS user could create the dir first and plant a
  socket that sees and answers `--admin`. Both sides therefore call
  `ensureInstallTmpDir`, which keeps the dir 0700 and refuses one another
  user made (docs/git-credentials.md): the server's start is refused with
  the reason, and the CLI's `--admin` fails. The socket answers only
  `GET` and `PUT /admins`, and refusing a `local` install, whose one user
  is its admin. The HTTP API cannot carry this, since a `tailnet` server
  admits only callers through `tailscale serve`. Opening the socket takes
  the server's OS user, or `kubectl exec` into its pod (where install runs
  `curl --unix-socket`), so it checks no caller. Under `k8s` both already
  grant everything. Under `containerless` the server's OS user is also
  every workspace's, a member's included, so any workspace can open the
  socket and choose the admins, just as it can forge a tailnet login (see
  "Trust model").
- **The bootstrap value is not kept.** A host server gets
  `YAAC_ACCESS_ADMINS` only in the environment of the process `yaac
  server start` spawns. The cluster's pod spec always names the optional
  `yaac-server-bootstrap` ConfigMap for it, which install creates for a
  run with `--admin` and deletes at the end of every run, so neither step
  rolls the pod.
- `requireAdmin(actor)` in `#domain/access` reads the role on every
  check, so a demotion holds from the next request. The server passes; a
  delegate never does (it asks `isPerson`), so an admin's agent does not
  act with the role.
- A login `--admin` named that never signed in owns nothing, so revoking
  it deletes its row rather than keeping a member, unless a project was
  shared to it.
- Under `containerless` roles organize rather than protect, as ownership
  does (see "Trust model").

## Authorization

The sealed `#domain/access` folder owns the check. A verb's caller is an
`Actor`, which is one of three things:

- **A person**: a request's `local` or `tailnet` principal.
- **A delegate**: something acting for a user within limits that is not
  that person (`Delegate` in `@yaac/shared/types`). A workspace's
  `yaac-mama` call is one: `callingWorkspace` resolves it to a delegate of
  the calling workspace's project owner, scoped to that project, with the
  calling session's posture as its **ceiling** (docs/permission-modes.md).
  A workspace it starts therefore belongs to that owner and uses their
  credentials. Its launches in flight are capped per delegate
  (`withLaunchSlot`), not per user. A **token** on the token listener is
  the other kind (docs/remote-hosting.md "Token access"): `resolveBearer`
  resolves it to a delegate of the binding's owner with **no project**, so
  it reads what any user reads and reaches the `delegate` verbs in every
  project its user owns, with the binding's ceiling. The request log
  prints `<login> via token <label>`, and a workspace it creates records
  that label (`workspaces.created_via`), which outlives the binding.
- **The server**: `systemPrincipal`, for a gated verb the server calls with
  no request behind it (a queued workspace's launch, whose queuer was
  authorized when queuing).

A delegate is a kind of its own rather than a flag on a person, so code
that forgets to ask treats it as not a person. The verbs read its limits
from it: the level below, its project, its ceiling (`requireWithinCeiling`,
and `resolveCreate` for a posture it names none of), and its launch slots.

There are four access levels:

- **`reader`**: any user, any resource. Workspace lists and details,
  transcripts, diffs, project pages, the file explorer's
  reads of a teammate's working tree (`/changes`, `/dir`, `/file`,
  `/file-at`), and `/acp/observe`, which follows a running conversation
  (see "Following a teammate's conversation"); its only answers are reads
  of what the conversation names, a background task's output and a
  subagent's transcript. Marking a waiting workspace or a death read is
  open to readers too, since it records only that the caller saw it (see
  "Snapshot and webapp"). `/file-at` runs `git cat-file` in the running workspace,
  but only for a full hex object id and a confined path, under the
  owner's own git config, so a reader gains no execution and, under
  `k8s`, nothing secret the workspace's files do not already show.
  `/feedback` is open to every user too. Every report is signed with the
  one install key, so an endpoint that limits per key (docs/feedback.md)
  throttles every user of the install together when one of them floods it.
- **`delegate`**: the resource's owner, or a delegate of theirs in its own
  project. The verbs an agent reaches: a workspace's create, stop,
  restart and rerun, and a running one's deadline (`/workspace/timeout`,
  its own included, so under `k8s` too an agent can extend or clear its
  own deadline and a token can move any in its user's projects: a deadline
  is a budget, not a boundary against the project's agents); opening and closing sessions; adding steps; its title
  and base branch; messaging it (`/workspace/:id/send`), and its own repo's
  `GH_TOKEN` for the workspace itself; its step logs; which tools the
  project's owner is signed in to (`/project/:projectId/models`), a
  user's sign-ins being their own; the queue, routines,
  groups (create, move, set-limit) and workflows; the project icon; and an
  unpublished site's create, edit, deploy, start, stop and delete.
- **`owner`**: the resource's owner in person. Every other write, and the reads that
  grant execution or reach: `/pty/attach`, `/acp/attach` (whose frames
  prompt, cancel and answer permission asks) and `/forward/attach` (a
  tunnel into the workspace's listeners, and so into a nested yaac's full
  API). The attaches are classed by what they grant, not by their method.
  A workspace's terminal logs (`/workspace/:id/logs…`), which hold
  whatever its shells printed, credentials included (docs/workspace-steps.md
  "Logs"), are `delegate`: its agents read them already.
  A push to a hosted repo's remote is a write, so it is the owner's or a
  user's it is shared with; a clone or fetch of it is a read
  (docs/hosted-projects.md).
- **`admin`**: an admin of the install in person (see "Roles"), who must
  also own what the route names, if anything: setting roles, and publishing a site.
  Building a site (create, edit, deploy, start) is `delegate`, though
  deploying or starting a published one takes an admin in person too;
  stopping and deleting one stay at `delegate`, and unpublishing at
  `owner`, each open to any admin too.

A few `delegate` verbs turn into a person's on the state they find
(`requirePerson` in `#domain/access`): approving a privileged launch
(docs/workflows.md "Approvals"), which a person's action does and a
delegate's never does, and changing, stopping, starting or deleting a
published site, or cancelling its deploy. They change what reaches a run
secret or the internet, which is what an agent writing a workflow or a
site must leave to a person. A refusal names the delegate (`workspace
1a2b3c4d`). That holds under `k8s`, where an agent
reaches the server only through `yaac-mama`; under `containerless` an
agent's shell reaches the API over loopback as the user, so these verbs
organize there rather than protect (see "Trust model").

`authorizeProject(actor, projectId, level)` is the check verbs make: every
workspace-scoped verb resolves its workspace's project and asks it, at
`owner` unless it passes `delegate`, so a verb written later refuses
delegates without saying anything. A
project that does not exist is `NOT_FOUND`, never open. A refusal is
`FORBIDDEN` (403). A project held by a verb that writes must not race,
such as a move to another git host (`withProjectsHeld`), refuses every
write as `CONFLICT` (409), the server's own included.

- Domain verbs authorize before their first side effect, and their
  internal sub-steps pass the actor along rather than checking again.
  Create and queue are checked by `claimDraft`, before any provisioning row
  or group exists. A verb that needs a running workspace passes `owner` to
  `resolveWorkspaceContainer`, which checks the workspace's row before
  asking the runtime, so a non-owner gets 403 whether or not it runs.
- Routes that write rows directly through `#db` (titles, groups, group
  moves) call `authorizeProject` before the write, at `delegate` where an
  agent reaches them, and a provisioning entry is dismissed or stopped
  only by its project's owner.
- A project's images, their files and builds are its owner's, in person
  (`#domain/images` authorizes each verb at `owner`, so an agent reaches
  none of them); a user image is its user's alone, read through
  `personId`, so no delegate reads or edits it.
- An `owner` attach is checked against the workspace's row before the
  upgrade (a real 403) and again against the unit it resolves to when the
  socket opens, so an id with no row yet is not let through.
  `/acp/observe` checks only that the workspace exists and runs.
- Routes that act only on the caller's own data need no check, and a
  second user gets their own answer rather than a 403: `/auth/*` and the
  `/agent/sign-in` socket, `/config/*`, `/shortcuts/*`, the projects one
  adds or orders, the seen marks and `/feedback`. They read the caller's
  user id through `personId`, which refuses a delegate: it has no account
  of its own, and neither reads nor changes its user's sign-ins,
  credentials, settings or shortcuts. What an agent needs of them is asked
  about a project instead (its owner's models and time zone). An eslint
  rule on the server's `src` bans reading `userId` off a principal or an
  actor, so `personId`, and the owner comparison in `authorizeProject`,
  are the only reads. A git credential is
  its owner's alone: renaming, replacing or deleting another user's reads
  as missing, and a repo is assigned (or cloned with) only its owner's
  credential (`resolveCredentialForRemote`).
- `/project/add` and `/project/register` create a project the caller then
  owns.
- No route builds the images yaac ships (base, tools, proxy, netd):
  `yaac cluster install` builds them on the host. That and the rest of
  install administration (upgrades, restarts, server env, `--admin`)
  happens through host or cluster access, outside the API.

**Delegates on the API.** `delegateApp(resolve)` serves the API's HTTP
routes to a delegate alone: `resolve` turns a request into a delegate or
nothing, and nothing is a 401 with `WWW-Authenticate: Bearer`. No route
behind it is public, and it runs none of the browser guards. Reads carry
no check of their own, so the gate holds a delegate scoped to one project
to it (`refuseScopedRead`): a request naming another project in its path
or its `project` query is refused, and so is a read naming none, but `GET
/whoami`. A workspace in its path is looked for in its own project alone,
so one it cannot find there is not found, whether or not another project
has it, and it learns nothing of the others. `yaac-mama`'s commands are requests to these
routes, made in the server process as the calling workspace's delegate
(`#api/mama`), so a capability an agent has is a route at `delegate`.

Every route's row in `test/api/route-matrix.ts` states its `access`
(`public`, `reader`, `delegate`, `owner` or `admin`). The matrix drives
every `delegate`, `owner` and `admin` row that is not marked
`callerScoped` as a second tailnet user, a member, against a server
holding the built-in user's project, workspace, queued workspace, draft,
provisioning entry and build, and expects 403 (or the substrate's 501);
every `reader` row must admit that user. Through `delegateApp` it drives
every row as a delegate of that owner: `owner`, `admin` and caller-scoped
rows refuse it, and the rest admit it; and as a delegate scoped to another
project, which every `reader` and `delegate` row refuses. The attaches are
registered in `server-run`, outside `buildApp`, so
`test/api/identity-flow.test.ts` drives them as a non-owner.

## Credentials

- **Tool sign-ins** are `tool_credentials` rows, encrypted, one per user
  and tool. `/auth/*` acts on the caller's own: `/auth/list` lists only
  theirs and `/auth/clear` with `service: all` clears only theirs.
- **Tool sign-in flows** (docs/tool-sign-in.md) carry their owner and
  answer 404 to anyone else, so no user can finish or read another's. The
  desktop app's auth daemon holds one socket per user in `authAgentHub`, a
  connection replaces only its own user's socket, and a daemon's reports
  reach only its user's flows. The daemon seeds the connecting user's git
  identity.
- **Plan usage** is looked up per user: the snapshot's `planUsage` and
  `codexPlanUsage` map a user id to that user's readout (a user with no
  sign-in is absent), and the webapp's badge shows the caller's own entry,
  hiding while they view a teammate.
- **Creates and spawns** resolve their tool from the project owner's
  sign-ins and are refused without one, and refused until the owner has a
  git identity.
- **Git credentials** (docs/git-credentials.md) belong to their owner and
  are assigned only to that owner's repos. Host-side fetches on a repo's
  main clone use its owner's credential.

### Under `k8s`: the egress proxy

The proxy's credentials Secret is a map from owner key to bundle, and each
workspace's registration names its owner (docs/workspace-egress.md
"Owners"). The server pushes one bundle per user, holding that user's tool
sign-ins and the git credentials and ssh keys of their projects. Sentinel
swaps, the OAuth refresh hold and write-back, the GitHub token pool and the
ssh agent's identities all resolve through the workspace's owner, so a
refresh in one user's workspace updates only that user's bundle; the
server adopts each key's captures into its user's store.

The owner key is opaque to the driver. `credentialOwnerKey` in
`#domain/auth` makes it the user's id, except for the built-in user, whose
key is `install`. Running workspaces' registrations name that key, so
changing it would strand them until they are recreated.

The project image repo, the build cache and the user-layer repo are keyed
by project, hence by owner. Registry repositories stay one per project and
layer, since builder-pod write grants are scoped per repository
(docs/image-builds.md "The gate").

### Under `containerless`

`#domain/auth`'s credential sync seeds each project's tool home from its
owner's store and harvests refreshes back into it. Every workspace can
still read every other tool home on the host.

## Image builds

A user's `Dockerfile.user` is the one image in their user scope
(docs/image-builds.md); `/image/user` acts on the caller's own, and only
they may read or change it. A project's `yaac-user-<projectId>` layer is
built from its owner's. A project's images and builds are its owner's to
read, change, build and cancel. The driver is handed the chain's sources
rather than looking them up. A prewarmed spare belongs to no project or
owner and holds nothing of anyone's until its claim, so projects of
different owners on one image share its pool
(docs/generic-workspace-pods.md).

## Snapshot and webapp

The snapshot is not filtered by audience: it carries every user's rows.
Rows carry no owner of their own, since each belongs to its project's
owner; the owner fields are `ProjectSummary.owner` and
`ProjectAddEntry.owner`, for a project still being added, which has no
project yet. So every user receives every other user's adds in flight or
failed: the remote URL, even of one that never becomes a project, and a
failed clone's error. No credential is in either: a remote URL can carry
no userinfo, and a token or key reaches git only through its environment.
The webapp
(`packages/frontend/src/lib/viewer.ts`) cuts it to one user at a time with
`ownedBy(snapshot, userId)`;
install-wide fields (image builds, plan usage, driver) pass through.

- **The user switcher** (sidebar, `tailnet` installs) picks the viewed
  user, which is client state (`viewedUserId`, null for the caller), not a
  URL parameter. Picking a user reopens the project of theirs last open on
  that device (else their first), and each project reopens the workspace
  last open in it. A project or workspace link owned by someone else
  switches the view to its owner. Each user's row shows how many
  workspaces they have live (including ones being created or restarted)
  across all their projects, or `idle`; the count is install-wide, like
  the snapshot it reads.
- **A teammate's view is read-only.** Controls that write are hidden or
  disabled, and nothing that grants control attaches: a teammate's
  workspace, running or stopped, opens in the read-only pane (the same one
  the caller's own stopped workspaces open in), and a running one's
  conversation is followed live over `/acp/observe`. Its markers are the
  sidebar's (`StatusMark`, from the snapshot's per-conversation status),
  and an ask says it waits on the teammate by name. Views that write as a
  side effect (remembering create choices) skip the write. The server
  refuses all of these anyway.
- **Settings.** A teammate's project pages show read-only, env var names
  with secret values masked. Personal settings (credentials, git identity,
  shortcuts, `Dockerfile.user`) always show the caller's own.
- **Unread dots are the viewer's.** A session's row lists the users who
  have viewed its current waiting spell (`waitingSeenBy`, emptied when it
  goes back to work), and a workspace's current life those who viewed its
  death (`deathSeenBy`, empty again in its next life). The snapshot carries those lists, and for a project or group its
  deaths with how many each user has seen (`deaths`, `deathsSeenBy`), so
  the sidebar's dots and the rail's count say whether the caller has seen
  them, on a teammate's workspaces as on their own. Opening one, or "Mark
  all as read", marks it for the caller only.
- The waiting chime counts only the caller's workspaces.
- **The CLI** cuts the same way: project names and the project, workspace
  and group listings mean the caller's own projects, or those of the user
  `--user` names (docs/cli.md "Whose projects").

## Following a teammate's conversation

`/acp/observe?id=&session=` sends a reader the frames a chat pane gets
(`hello` with the last page, then events) for either mode, so the read-only
pane has one code path. It follows only the selected conversation, and shows
the transcript route's last page until the stream's first one arrives.

- **`acp`.** The pane bridge (`attachAcp`) with `control: false`: every
  frame that would act on the conversation (a prompt, cancel, permission
  answer, queue, model, posture, effort or task stop) is dropped, and only
  the two reads are answered.
- **`tui`.** There is no record, only the tool's own history, so one
  `HistoryTail` per conversation (`#domain/workspaces`) follows it for all
  of its readers. It stats the history's files every 250 ms, translates them
  when they change (`followHistory`, which for claude reads only what was
  appended), and sends each reader the events added since; a translation
  that changed what was sent (a `/rewind`) greets them again. A subagent's
  transcript is followed the same way: each reader follows the last one it
  opened, and each one followed is translated once per change and sent to
  all its readers. The next pass waits at least four times as long as the
  last took, so a huge history is followed less often rather than costing
  more of the server. A conversation nobody follows costs nothing, a
  waiting one a few stats a second, and readers past the first only the
  frames sent to them, so readers are not capped. The tail holds what it
  translated only while someone follows. Its `hello` carries `history`:
  the history records no turns, so the pane takes the agent's state from
  the snapshot.
- **What a reader is not sent.** The messages the owner queued for the end
  of a turn, which the owner may still withdraw: a reader's `hello` carries
  none and no `queue` frames follow.

The tools write history a message at a time, so a `tui` conversation's
reader sees each reply, tool call and result once written, not its text
streaming in. opencode under `k8s` is the exception: the server sees it only
through the checkpoint's export, every few minutes (issue #465).

## Not covered

- Tagged tailnet devices as callers (resolving them with `whois`).
- A live read-only view of a teammate's terminal, presence, handoff and
  comments.
- Team projects, with an owner naming a team and roles within it.
