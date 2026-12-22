# Effort levels

Effort is how hard a session's model thinks. It is a session setting beside
model and permission mode: the settings pill in the new-workspace pane's
composer (beside its permission mode, as in a chat), `yaac workspace create
--effort`, and `yaac-mama create | queue | edit-queued --effort`. It is
remembered per (project, agent) like the others, carried by drafts and
queued entries, passed at every launch in both agent modes, and followed
when the agent changes it. The chat pane
shows it in its settings pill, after the model, and can switch it there. Nothing else
shows it: not the sidebar, and not a running `tui` workspace, whose agent
shows its own.

## Vocabulary

Each tool names its levels its own way, and which levels exist depends on
the model, so an effort is a string in the tool's own words (like a model
id), not a shared enum. `EFFORT_RE` (one lowercase word) bounds its shape,
since it is embedded bare in launch commands.

| Tool | Values | Passed as (`tui` / `acp`) |
|---|---|---|
| claude | `low medium high xhigh max` | `--effort` / the `effort` option |
| codex | `none minimal low medium high xhigh max ultra` | `-c model_reasoning_effort=` / the `reasoning_effort` option |
| opencode | `default none minimal low medium high xhigh max thinking` | the agents' `variant` (beside their `model`) in `OPENCODE_CONFIG_CONTENT` / the `effort` option |
| pi | `off minimal low medium high xhigh max` | `--thinking` / the `thought_level` option |
| omp | `off minimal low medium high xhigh max` | `--thinking` / the `thought_level` option |

opencode calls its levels variants. `default` is a real choice there: no
variant, so the provider's own default applies.

## Per-model levels and defaults

`pnpm gen:providers` bakes each model's levels and default into
`tool-providers.generated.ts` (`EFFORTS`, keyed like the model catalogs). A
model without an entry has no effort setting: it launches with none and the
new-workspace pane's settings pill offers no effort levels. Each tool's own catalog is the source, since models.dev
lists what a vendor's API accepts, which is not what each CLI offers:

- **claude**: asked of the pinned CLI, which the generator runs offline
  against a local stand-in for the API, under a scratch config dir, a
  placeholder key and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` (which keeps
  it off its flag, telemetry and update hosts), so no login or server-side
  flag moves a value. No public
  source has Claude Code's own levels or defaults: the Models API reports
  per-level support but no default, and the effort docs give the API's
  defaults (which Claude Code overrides, e.g. `xhigh` for opus-4-7). The
  levels are the model rows of the SDK's `initialize` answer, with every
  models.dev anthropic id given as a `modelPicker` option, as
  claude-agent-acp's model probe does. The default is the
  `output_config.effort` of the request `claude -p --model <id>` sends,
  which the stand-in refuses; a request with none runs at the API's `high`.
  The same rows limit the claude catalog (`CLAUDE_MODELS`): Claude Code
  names a model it does not know by its id and gives a retired one no row,
  so such a models.dev model is left out until claude is bumped. claude can
  still move a default at runtime through a server-side flag; the pinned
  value wins at launch.
- **codex**: `codex debug models --bundled`, which differs from models.dev
  (`ultra`, no `none` for current models). An openai model codex does not
  bundle takes models.dev's levels and `medium`, codex's own assumption for
  an unknown model.
- **pi**: pi-ai's `getSupportedThinkingLevels`, with `DEFAULT_THINKING_LEVEL`
  clamped to the model as the default. Models without reasoning get none.
- **omp**: its catalog's `getSupportedEfforts` per bundled model, after
  `off`, with omp's default `high` clamped to the model. omp's packages are
  TypeScript only bun runs, so the generator reads them in a bun child.
- **opencode**: asked of opencode itself. A private `opencode serve` with
  every provider given a placeholder key lists each model's computed
  variants on `/api/model`; no key-less call does. It answers before it has
  loaded models.dev, at first with only its built-in provider, so it is
  polled until two answers agree and at least half the providers models.dev
  gives reasoning options have variants. Levels lead with `default`, which
  is also the default.

The generator stops without writing when a source cannot be trusted: a
pinned CLI is not the installed one, claude names no model it knows, offers
an unknown level, sends no request for a model or a default outside its
levels, the claude catalog loses
`FALLBACK_MODELS.claude`, opencode covers too few providers, or a tool yields
no data at all. It only prints a line for what an ordinary
regeneration produces: claude models dropped as unknown to the pinned claude,
and openai models codex does not bundle. A unit test pins a few rows, so a
regeneration that quietly loses a source fails CI.

A custom endpoint's models (docs/custom-endpoints.md) are not in the
table: their levels come from the endpoint's own list, fetched from its
`/models` or entered by hand, and are put in each tool's words there (pi and
omp call `none` `off`, opencode leads with `default`). The resolution below
checks a custom model's effort against those levels.

The table stays on the server; the new-workspace pane gets each model's levels on
its `ModelOption`, so it and the server resolve from the same data.

## Why every launch names a level

Every tool saves an in-session effort change into its home: claude's
`/effort` writes `effortLevel` to its settings, codex's `/model` writes
`model_reasoning_effort` to `config.toml`, and pi and omp save their default
and per-model thinking levels. A project's workspaces share those homes, so a
launch that names nothing would run at whatever another workspace last
picked. The launch values outrank those files (checked live for claude's
`--effort` against 2.1.354 and pi's `--thinking` against 1.10.0).

opencode is the exception both ways. Its TUI saves its per-model variant in
its state directory (`model.json`), which is not in a shared tool home (a
pod's own under k8s, the workspace's own state dir under containerless),
so no other workspace reaches it. But within one workspace that saved pick
outranks the launch's agent `variant` (checked against 2.2.7): a restart
after a `/variants` pick runs at the pick, which is also the level the row
followed.

## Resolution

`resolveCreate` picks an effort after the model, most specific first:

1. what the request named, refused if the model has levels and lacks it, or
   if it is a catalog model with none; a model outside the catalog takes it
   as is, like the model itself;
2. for a `yaac-mama` start that runs its caller's model, the calling
   session's level;
3. the level last picked in the project for that model, if it still has it;
4. the model's default;
5. none, for a model with no levels.

A level is remembered per model because levels are set per model: a high
pick on one model says nothing about what another should run. Only a level
the request named is remembered, under the model the create runs. The
create form resolves the same way (`useCreateDefaults` hands it the
per-model picks). A model change in the pane or an `edit-queued` keeps a
level picked there that the new model has and re-resolves one it lacks. `yaac-mama` has no ceiling on effort (it is not a restraint);
a named level the model lacks is refused before the detached create starts.
`yaac-mama models` lists each model's levels and stars its default.

A restart relaunches each session at its own row's effort, checked against
the model it relaunches on, so a level that model lacks becomes its
default, as does a row with none.

## Storage

A nullable `effort` column on `workspaces`, `queued_workspaces` and
`draft_workspaces`. Null means no effort, which is what a model without
levels launches with. `project_tool_defaults.efforts` is a JSON object of
the last level picked for each model, by model id.

## Under `acp`

Every pinned adapter offers effort as the session config option with the ACP
category `thought_level`. A new or loaded conversation is put at the row's
effort, read before the session reports its own. claude's adapter takes it
with the session (`_meta.claudeCode.options.effort` on `session/new` and
`session/load`), so its CLI starts at that level; any session not at the
level once it opens is sent `session/set_config_option`. A level the session
does not offer is reported in the pane and
survived, like a model it would not take. The option's current value and
choices are read from every message carrying session state (handshake
replies, `set_config_option` replies, `config_option_update`), which also
covers an adapter re-seeding effort after a model switch. A reattach runs no
handshake, so it reads the last option back from acpd's record, with the
session's mode and model (`readAcpRecovery`).

The pane gets an `effort` frame (current level and the adapter's levels for
the current model) and answers with `{ type: 'effort', effort }`, which the
bridge accepts only for an offered level. The pill leaves effort out when
the adapter has no effort option. Every level is named by `effortLabel`
rather than by the adapter's own display name, so a level reads the same in
a chat as in the new-workspace pane, which has no adapter to ask, and the
same across tools (pi's adapter calls them "Thinking: low" and so on).

## Under `tui`

Each tool's reporter sets the pane option `@yaac-effort`, read through the
same filtered subscription as `@yaac-model` and `@yaac-permission-mode`
(docs/workspace-storage.md):

- **claude**: the `Stop` hook's payload carries `effort.level`
  (`UserPromptSubmit`'s does not), so `yaac-agent-report` sees an `/effort`
  at the next turn end.
- **codex**: the rollout's `turn_context.effort` (`reasoning_effort` in a
  settings change), read with the posture in the same pass and under the
  same current-life rule.
- **opencode**: the plugin reports the model's `variant` (`default` when it
  names none) with the model.
- **pi** and **omp**: the extension reports `getThinkingLevel()` with the
  model, and pi's each `thinking_level_select`. omp has no such event, so
  its changes arrive with the model at the next prompt (`agent_start`), and
  it reports no level until one is set.

Anything in the workspace can set a pane option, so a reported level that
is not one word, or not one the agent's model has, is dropped (`default` is
kept: claude's ACP adapter offers it). The registry records a change on the
session's row (`session-reported`), which a restart relaunches at.
