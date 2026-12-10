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
               "prompt": "Review the deployment described in $YAAC_STEP_INPUT_gather. ...",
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
- A non-interactive workspace runs its graph alone, opens no session, and
  stops once every step that is not a service has settled.
- Steps pass data only through the checkout's files.
- A non-interactive create takes no prompt, so a launcher can choose the
  commit but cannot tell the graph anything else, such as which deployment
  to review.

## Design

### Launch inputs

A non-interactive create (`yaac workspace create`, `yaac-mama create`, a
queued entry) takes `--input <key>=<value>`, repeatable. Every step sees
them as one JSON object in the file `$YAAC_INPUTS`. Inputs are data, like
the commits: they are not part of the launch's spec, so they need no
approval and do not change which approvals apply (docs/workflows.md
"Approvals"). Their total size is bounded like a prompt's. They often carry
outside text (a deployment's description, a Slack message), so a step that
puts them in a prompt is open to injection, and the reference doc must say
so.

### Outputs, for every step

Every step is given `$YAAC_STEP_OUTPUT`, a path it may write JSON to. A
step that needs another gets that file's path as `$YAAC_STEP_INPUT_<name>`.
This works the same for script and agent steps, so A hands B structured
input the same way B hands C its result. An output that is not valid JSON
fails its step.

### The agent step

- **Unattended only.** An agent step is allowed only in a non-interactive
  workspace's graph, and a create or workflow save that puts one anywhere
  else is refused. Nobody types into it, and its session is read-only
  throughout.
- **ACP only.** The step runs its agent in `acp` mode (docs/agent-modes.md),
  so the server sees its turns, asks and exit directly.
- **Spec.** `agent` in place of `run`: tool, model, effort, permission mode,
  prompt, and an optional `outputSchema` (a JSON Schema file in the repo).
  The server appends to the prompt where the step's inputs are, the schema
  if any, and how to finish.
- **Launch.** Once its `needs` settle, the step opens a session in the
  workspace, which exports `YAAC_STEP` so the server knows which step a call
  comes from.
- **Finishing is explicit.** `yaac-mama step done [--output <file>]` settles
  the step as succeeded with that output. `yaac-mama step fail "<reason>"`
  fails it. The end of a turn does not settle it, because an agent that
  backgrounds a script or starts a subagent ends its turn without being done.
- **The schema is checked at `step done`.** An output that does not match
  is refused with the validation errors, and the step stays running, so the
  agent can fix its output and call again. A step that never produces a
  valid output fails at its timeout. Without a schema, any JSON is accepted.
- **Otherwise it fails.** The step's timeout fails it, and so does the
  session dying. Either way the session is closed.
- **Failure stops the graph** the way a failed script step does: dependents
  are skipped and the workspace reads `failed`.
- **The transcript stays.** The session is shown as the step's pane and
  kept after the workspace stops. `yaac-mama history` reads it.
- **A rerun runs it again** from scratch, like any step. Outputs are not
  reused.

### Posture

Nobody is there to answer an agent step's asks, so its permission mode is
one of the postures that never ask: `bypass`, or `auto` where the tool has
it (claude, codex) (docs/permission-modes.md). A spec naming any other is
refused. The posture is checked at launch against the launcher's ceiling,
as a step's command already is (docs/workspace-steps.md "Permissions").

### Run secrets

An agent step gets what any step of its workspace gets: in a privileged
launch, the run secrets its workflow names (docs/workflows.md "Run
secrets"). There is no option to withhold them from the agent, since an
agent that runs commands in the same workspace could read them from the
other steps anyway. A workflow whose agent must not see a secret puts the
step that needs it in a separate workflow.

Under containerless an agent step in `bypass` also runs with the project's
real credentials and no sandbox. The reference doc must say so.

## Later

- **Asking postures, unattended.** Answering every ask with "deny" would
  make `read-only` and `plan` usable for review steps that must change
  nothing. Under `acp` the server already holds asks, so this would be a
  server-side answer rather than a per-tool change.
- **Agent steps in interactive workspaces**, if a case for a person
  watching one appears.
