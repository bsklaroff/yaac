# Agent steps

## Goal

Let one workflow graph mix scripts and agents: script A gathers input,
agent B works on it and hands back structured output, script C acts on that
output. This is the GitHub Actions shape with an LLM step, run unattended.
The first case is post-deploy review, started per deployment by whatever
notices the deployment (a person, a routine, a polling script) with
`yaac-mama create --non-interactive --workflow post-deploy --commit <sha>
--input deployment=<id>`:

```json
{
  "gather": { "run": "scripts/collect-deploy.sh" },
  "review": {
    "agent": { "tool": "claude", "permissionMode": "auto",
               "prompt": "Review the deployment described in the gather step's output. ...",
               "outputSchema": "scripts/review.schema.json" },
    "needs": ["gather"],
    "timeout": "30m"
  },
  "report": { "run": "scripts/post-review.sh", "needs": ["review"] }
}
```

## What exists

- A workflow is a step graph of shell commands (docs/workspace-steps.md).
  An agent is a session beside the steps, and no step starts one.
- A non-interactive workspace runs its graph alone, opens no session
  (`assertInteractive` refuses one), and stops once every step that is not a
  service has settled.
- A step has no timeout of its own; only the workspace has one.
- Steps pass data only through the checkout's files.
- A non-interactive create takes no prompt, so a launcher can choose the
  commit but cannot tell the graph anything else, such as which deployment
  to review.
- A named workflow's commands are never checked against a ceiling, and a
  queued entry or routine run launches as the server
  (docs/workspace-steps.md "Permissions").
- A sandboxed launch with run secrets mounts no tool home, skills or ACP
  record dir, so nothing another agent wrote runs beside the real values
  (`releaseMountPaths` in `create.ts`). A launch without them mounts what
  any workspace does.

## Scope: no run secrets

**A workflow that names run secrets may not contain an agent step**, and
saving one is refused. Secret names are part of a workflow's content, so
this holds for every way the workflow is launched.

An agent step therefore runs with what any agent of the project has: the
project's tool home, and, under k8s, project secrets as sentinels the proxy
swaps. Its prompt, inputs and transcript carry nothing an agent of the
project could not already reach. A step that needs a run secret to act on
the agent's result (posting a review with a signing key) goes in a separate
workflow, launched by a person or by an unattended launcher a person
approved, never by the agent itself (see "Later").

## Design

### Launch inputs

A non-interactive create (`yaac workspace create`, `yaac-mama create`, a
queued entry) takes `--input <key>=<value>`, repeatable, bounded in total
like a prompt. Every step reads them as one JSON object from the file
`$YAAC_INPUTS`. A rerun copies them. Routines and sites take none.

A launch whose workflow names run secrets refuses inputs, so they never
reach approved code beside real values. Elsewhere, inputs reach an agent no
more powerful than the launcher (see "Posture"), so they give a delegate
nothing a prompt of its own does not.

Inputs often carry outside text (a deployment's description, a Slack
message). A script must never interpolate them into a shell command, and an
agent reading them is open to injection. The reference doc says both.

### Outputs, for every step

A step may write JSON to the file `$YAAC_STEP_OUTPUT`. When it settles, the
server copies the file into a server-written outputs dir mounted read-only
at pod start, as the attachments dir is (`CONTAINER_ATTACHMENTS_DIR`), and
later steps read every output they `need`, directly or transitively, as
one JSON object from `$YAAC_STEP_INPUTS`, keyed by full step name
(`post-deploy.review`). A step that wrote nothing has no key. An output that
is not valid JSON fails its step. Under containerless every step runs as
the user the server runs as, so no dir is out of the steps' reach and a
later step can still rewrite an earlier output.

### The agent step

- **Spec.** `agent` in place of `run`, with required `tool`,
  `permissionMode` and `prompt`, and optional `model`, `effort` and
  `outputSchema` (a JSON Schema file in the repo, pinned by the commit like
  any script). An omitted model or effort takes the tool's fixed default,
  never the launcher's or the project's, so the workflow's content alone
  decides what runs. There is no `mode` key: the strict parser refuses one,
  and the step runs in `acp` mode (docs/agent-modes.md), so the server sees
  its turns, asks and exit.
- **`timeout`, a new step field,** required on an agent step and allowed on
  any. It fails the step when it fires. The workspace's timeout still stops
  the whole workspace, failing whatever is running.
- **Non-interactive launches only.** Refused, at launch, by an interactive
  create, `step add --workflow` (and `yaac-mama create --workspace …
  --workflow`), `rerun --interactive` and a site's deploy. Refused too when
  a workflow with one is marked `init`, and when a workflow marked `init` is
  edited to contain one, as an edit adding one beside run secrets is. A site's release could not call `step done`
  anyway, since a release may not call yaac.
- **Its session.** Once its `needs` settle, the server opens the step's
  session and records it against the step and the life. `assertInteractive`
  lets that one session open and keeps refusing every other session,
  terminal and attach. The session is read-only throughout.
- **Finishing.** `yaac-mama step done [--output <file>]` settles the step as
  succeeded. `yaac-mama step fail "<reason>"` fails it. The end of a turn
  does not settle it, because an agent that backgrounds a script or starts a
  subagent ends its turn without being done.
- **Who may finish it.** The server resolves the step from the calling
  session (`callingWorkspace`, checked against the workspace's open
  sessions), never from a step named in the request. A token, a person,
  another workspace and a site's release are refused. A call for a settled
  step, or after the step's session has closed, is refused, so a failure
  from a timeout stands. A script step in the same workspace can claim the
  agent's session id, as docs/sessions.md says any process there can. That
  is accepted, since every script is part of the workflow's content. Under
  containerless any host process can reach the API as the user, so none of
  this binds there.
- **The schema.** `step done` checks the output against `outputSchema` and
  refuses one that does not match, with the errors, so the agent can fix
  it. The fifth refusal fails the step. A schema bounds the output's shape,
  not its truth.
- **When it ends.** `step done`, `step fail`, the timeout and the session
  dying all close the session and kill its tmux window, which ends the
  processes in it. A process the agent detached from the window can
  survive, and the plan accepts that. The session dies when acpd reports
  the agent gone for good. An adapter crash acpd recovers from, or a server
  restart, does not fail the step.
- **Failure stops the graph** the way a failed script step does: dependents
  are skipped and the workspace reads `failed`.
- **The transcript stays,** shown as the step's pane after the workspace
  stops and read by `yaac-mama history` like any agent's.
- **A rerun runs it again** from scratch, with the same inputs.

### Posture

An agent step's posture must be one that never asks for routine work:
`bypass`, or `auto` where the tool has it (claude, codex)
(docs/permission-modes.md). Any other is refused at save.

The posture is checked against a ceiling wherever a delegate is involved,
since workflow content cannot change once stored and a stored workflow can
be launched by anyone:

- **Writing a workflow:** a delegate may save an agent step only at or
  below its own ceiling.
- **Launching it:** a delegate's or token's create, queue, queued-entry
  edit, or routine edit that points at a workflow with an agent step needs
  a ceiling at or above that step's posture. A queued entry or routine run
  then launches as the server, as today, on terms the delegate was checked
  against when it saved them.
- **A person** may write and launch any posture.

A posture above the ceiling is refused, never lowered: a lowered posture
would ask, and nobody is there to answer.

**An ask that arrives anyway fails the step at once.** Even these postures
ask sometimes: a plan-exit ask, a pi extension question, a tool that would
not enter `bypass`, or what codex's `auto` reviewer declines. The server
holds every ACP ask, so it fails the step with the ask as the reason rather
than holding it until the timeout.

### What the agent's output is worth

The agent reads untrusted content by design: logs, the deployed page, repo
text, inputs. So its output, and everything downstream of it, is only as
trustworthy as that content. A script reading an agent's output must treat
it like inputs: never `eval` it, interpolate it into a shell command, or use
it as a path, URL or command. A tight schema (`enum`, `pattern`,
`maxLength` on every string) narrows what an injected agent can pass on.
An agent in `bypass` can also edit the checkout, including the scripts that
later steps run. Without run secrets, those steps are worth no more than the
agent anyway. With them, they would be worth much less (see "Later").

The agent's `yaac-mama` reach is that of any session at its posture: it can
`send`, queue launches and write workflows within its ceiling.

## Later

- **Agent steps beside run secrets.** Each of these must hold first: inputs
  under approval (declared in the workflow, with values from a delegate
  sent to review); an ephemeral tool home seeded by the server, not the
  shared one; a transcript only people can read, or one masked before it is
  stored; the checkout reset to the approved commit after an agent step; and
  a delegate scoped to `step done` and `step fail` plus reads.
- **Asking postures, unattended,** by the server answering every ask with
  deny, so `read-only` and `plan` serve review steps that must change
  nothing.
- **Agent steps in interactive workspaces,** if a case for a person
  watching one appears.
