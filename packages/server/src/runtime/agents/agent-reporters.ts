import type { ConfinedRoot } from '#lib/confined-fs'
import { AGENT_OPTION_WINDOW_OPTIONS, PI_MESSAGE_KEY } from './agent-command'
import { OMP_PLAN_VAR, OMP_FIRST_MESSAGE_OPTION } from './omp'

/**
 * The in-tool half of agent reporting: what each tool runs so it writes its
 * conversation (`workspace-bin/yaac-agent-links`) and its model, permission
 * mode and effort (`workspace-bin/yaac-agent-report`) onto its tmux pane,
 * where the status watcher reads them. claude and codex use hooks; pi, omp
 * and opencode load a small extension/plugin. codex reports no model, mode or
 * effort (they come from its title and rollout).
 *
 * Installed into the project's tool homes at create, since every workspace
 * mounts them and a tool started by hand in a shell then reports too. The
 * reporter scripts are on each workspace's PATH, so one form works on both
 * drivers.
 *
 * Reports are best-effort (a missing script never fails the agent). pi's,
 * omp's and opencode's run one at a time, in order, since pane options are
 * last-write-wins.
 *
 * Verified against claude 2.1.354, pi 1.10.0, omp 19.8.6 and @opencode/cli
 * 2.2.7; codex's hooks against codex-cli 0.170.0.
 */

/**
 * What starts every hook command: an `acp` agent reports over the protocol,
 * and its launch sets `YAAC_NO_PANE_REPORT`, so its hooks end in the shell
 * the tool starts for them. The tool waits for a hook before it goes on (a
 * claude `SessionStart` before its session opens, a `UserPromptSubmit`
 * before each request), and under gVisor every process counts, so the
 * reporter scripts' own check would cost a second exec on that path.
 */
const UNLESS_ACP = '[ -n "${YAAC_NO_PANE_REPORT:-}" ] ||'

/**
 * claude's and codex's session hook. `SessionStart` fires on `startup`,
 * `resume`, `clear` and `compact` (every change of conversation);
 * `SessionEnd` ends it. Hooks run via `/bin/sh -c` with the agent's env,
 * which resolves the home.
 */
const sessionHook = (home: string, tool: string): string => `${UNLESS_ACP} yaac-agent-links "${home}" ${tool}`

/**
 * claude's model, mode and effort reporter. Model: `PostModelSwitch`
 * (`to_model`) and `SessionStart` (`model`), which fires on interactive
 * startup but not on `--resume` or `/clear`, so a restarted pane keeps its
 * row's model until the next `/model`. Mode: `UserPromptSubmit` and `Stop`
 * (`permission_mode`). Effort: `Stop` alone (`effort.level`). No event fires
 * on Shift+Tab or `/effort`, so a mode change is reported at the next prompt
 * or turn end, and an effort change at the next turn end. Stdout must stay
 * empty, because claude passes it to the model on these events.
 *
 * Guarded because claude hot-reloads this shared file, and a workspace
 * whose staged bin lacks the script would show a hook error on every
 * prompt. `exec` keeps the payload on stdin.
 */
const CLAUDE_REPORT_HOOK = `${UNLESS_ACP} { command -v yaac-agent-report >/dev/null && exec yaac-agent-report; } || true`

type Hooks = ReadonlyArray<readonly [event: string, command: string]>

const CLAUDE_HOOKS: Hooks = [
  ['SessionStart', sessionHook('$CLAUDE_CONFIG_DIR', 'claude')],
  ['SessionEnd', sessionHook('$CLAUDE_CONFIG_DIR', 'claude')],
  ['SessionStart', CLAUDE_REPORT_HOOK],
  ['PostModelSwitch', CLAUDE_REPORT_HOOK],
  ['UserPromptSubmit', CLAUDE_REPORT_HOOK],
  ['Stop', CLAUDE_REPORT_HOOK],
]

/**
 * codex's hooks (`$CODEX_HOME/hooks.json`). codex fires `SessionStart` at a
 * conversation's first turn, not at startup, so a resume launch names its
 * conversation itself (`buildAgentCmd`). yaac launches with
 * `--dangerously-bypass-hook-trust`; a hand-started codex asks once whether
 * to trust them.
 */
const CODEX_HOOKS: Hooks = [
  ['SessionStart', sessionHook('$CODEX_HOME', 'codex')],
  ['SessionEnd', sessionHook('$CODEX_HOME', 'codex')],
]

/**
 * pi's and omp's extension, auto-discovered from
 * `$PI_CODING_AGENT_DIR/extensions` (omp loads pi extensions as its own).
 * `session_start` (startup, resume, `/new`) gives the session id, log,
 * model and thinking level; pi's `model_select` and `thinking_level_select`
 * fire on any change to those; `session_shutdown` fires as a session ends.
 * omp has neither select event, so each run's start (`agent_start`) reports
 * the model and level again when they changed, which is how an omp `/model`
 * reaches yaac: at the next prompt.
 *
 * It also takes `yaac-mama send` messages (`buildMessageCmd`): on
 * `PI_MESSAGE_KEY` it submits the file left for its conversation, queued
 * as a follow-up mid-turn, without touching what the user has in the editor.
 *
 * omp's copy also keeps plan mode in step with the posture (`OMP_PLAN_VAR`)
 * and reports each mode change, entering or leaving plan mode by any route,
 * session restore included, as `plan` or `default` (`ompPermissionMode`).
 * omp restores a conversation's saved modes only after `session_start`
 * handlers return, and answers `busy` until then, so the switch is retried
 * outside the handler. It marks the pane `pending` as it loads and `drawn`
 * at omp's first message (`OMP_FIRST_MESSAGE_OPTION`), which omp's status
 * waits on. Verified against omp 19.0.1.
 *
 * It also holds the session's idle cache warming option (docs/sessions.md,
 * "Agent options"): between runs it stops each warm-up the agent would send
 * unless the session's window option is `on`. Warming during a run is left
 * alone. The tool warms anyway if its `cache_warming_decision` handler
 * throws, and omp also if it takes over 2s, so the handler answers at once
 * from the option as last read: after each run, and in the background at
 * each decision. Turning it off mid-idle applies from the warm-up after
 * next; turning it on applies from the next turn, since a `stop` ends
 * warming until the next request.
 */
const piExtension = (tool: 'pi' | 'omp'): string => `// Written by yaac: reports the conversation, model and thinking level to the pane
// (see yaac-agent-links and yaac-agent-report), and submits messages that
// other workspaces send it (see yaac-mama send).
import { readFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'

export default function (pi) {
  let reported = Promise.resolve()
  const run = (cmd, args) => {
    reported = reported.then(() => pi.exec(cmd, args)).catch(() => {})
    return reported
  }
  let last = ''
  const report = (model) => {
    if (model === undefined) return
    const args = [model.provider + '/' + model.id, '', pi.getThinkingLevel() ?? '']
    if (args.join('|') === last) return
    last = args.join('|')
    run('yaac-agent-report', args)
  }
  let session = ''
  pi.on('session_start', (_event, ctx) => {
    session = ctx.sessionManager.getSessionId()
    run('yaac-agent-links', [dirname(process.env.PI_CODING_AGENT_DIR ?? ''), '${tool}', session, ctx.sessionManager.getSessionFile() ?? ''])
    report(ctx.model)
  })
  pi.on('model_select', (event) => report(event.model))
  pi.on('thinking_level_select', (event) => run('yaac-agent-report', ['', '', event.level]))
  pi.on('session_shutdown', () => run('yaac-agent-links', ['', '${tool}', session, '--end']))
  let running = false
  let warmWhenIdle = false
  let reads = 0
  const readWarming = async () => {
    const read = ++reads
    let on = false
    try {
      const socket = (process.env.TMUX ?? '').split(',')[0]
      const option = await pi.exec('tmux', ['-S', socket, 'show-options', '-wqv', '-t', process.env.TMUX_PANE ?? '', '${AGENT_OPTION_WINDOW_OPTIONS.idleCacheWarming}'])
      on = option.stdout.trim() === 'on'
    } catch {}
    // Only the latest read counts, however the reads finish.
    if (read === reads) warmWhenIdle = on
  }
  pi.on('agent_start', (_event, ctx) => {
    running = true
    report(ctx?.model)
  })
  pi.on('agent_end', () => {
    running = false
    return readWarming()
  })
  pi.on('cache_warming_decision', () => {
    if (running) return undefined
    const answer = warmWhenIdle ? undefined : { action: 'stop' }
    void readWarming()
    return answer
  })
  pi.registerShortcut('${PI_MESSAGE_KEY}', {
    description: 'yaac: submit a message another workspace sent',
    handler: async (ctx) => {
      const file = process.env.PI_CODING_AGENT_DIR + '/yaac-messages/' + session + '.txt'
      let text
      try {
        text = readFileSync(file, 'utf8')
        unlinkSync(file)
      } catch {
        return
      }
      pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: 'followUp' })
    },
  })
${tool === 'omp' ? OMP_MODE_SYNC : ''}}
`

const OMP_MODE_SYNC = `  pi.on('session_start', (_event, ctx) => {
    const want = process.env.${OMP_PLAN_VAR}
    if (want !== '0' && want !== '1') return
    void (async () => {
      for (let i = 0; i < 40; i++) {
        const result = await ctx.sessionModes?.set({ mode: 'plan', action: want === '1' ? 'enter' : 'exit' })
        if (result === undefined || result.ok || result.code !== 'busy') return
        await new Promise((done) => setTimeout(done, 250))
      }
    })()
  })
  pi.on('mode_changed', (event) => run('yaac-agent-report', ['', event.state.plan.status === 'active' ? 'plan' : 'default', '']))
  const markFirstMessage = (value) => {
    const socket = (process.env.TMUX ?? '').split(',')[0]
    return pi.exec('tmux', ['-S', socket, 'set-option', '-p', '-t', process.env.TMUX_PANE ?? '', '${OMP_FIRST_MESSAGE_OPTION}', value]).catch(() => {})
  }
  let firstMessage = markFirstMessage('pending')
  let drawn = false
  pi.on('message_start', () => {
    if (drawn) return
    drawn = true
    firstMessage = firstMessage.then(() => markFirstMessage('drawn'))
  })
`

/**
 * opencode's server plugin, auto-discovered from `plugins/<name>/index.ts`
 * in its config dir. It runs in the per-TUI server `--standalone` starts,
 * which inherits the pane's env. A plain `opencode` joins a shared
 * background service that belongs to no pane, so the plugin reports nothing
 * there; only a hand-run `opencode --standalone` is recorded.
 *
 * Conversation: opencode creates a session lazily at the first prompt
 * (`session.created`; a `parentID` marks a subagent's). `/new` implicitly
 * ends the previous one. A resumed session emits no event, so yaac's resume
 * launch names it (`buildAgentCmd`). The plugin ends its session on dispose.
 *
 * Model, variant and agent: the TUI tells the server about a `/models` or
 * `/variants` pick or a Shift+Tab between `build` and `plan` only when the
 * next prompt is sent (`session.model.selected`, `session.agent.selected`).
 * `session.created` and each `session.step.started` also name them, which
 * covers resumed conversations and a first prompt sent before the plugin
 * loaded. The model's `variant` is the effort, `default` when it has none.
 * All are reported together whenever one changes.
 */
const OPENCODE_PLUGIN = `// Written by yaac: reports the conversation, model, variant and agent to the pane
// (see yaac-agent-links and yaac-agent-report).
import { execFile, execFileSync } from 'node:child_process'

const MODEL_EVENTS = new Set(['session.model.selected', 'session.created', 'session.step.started'])
const AGENT_EVENTS = new Set(['session.agent.selected', 'session.step.started'])

export default {
  id: 'yaac-report',
  setup(api) {
    if (process.argv.includes('--service')) return () => {}
    const abort = new AbortController()
    let model = ''
    let variant = ''
    let agent = ''
    let session = ''
    let reported = Promise.resolve()
    const run = (cmd, args) => {
      reported = reported.then(() => new Promise((done) => execFile(cmd, args, () => done())))
    }
    void (async () => {
      for await (const event of api.event.subscribe({ signal: abort.signal })) {
        if (event.type === 'session.created' && !event.data?.parentID && event.data?.sessionID) {
          if (session) run('yaac-agent-links', ['', 'opencode', session, '--end'])
          session = event.data.sessionID
          run('yaac-agent-links', ['', 'opencode', session])
        }
        const m = MODEL_EVENTS.has(event.type) ? event.data?.model : undefined
        const a = AGENT_EVENTS.has(event.type) ? event.data?.agent : undefined
        const nextModel = m ? m.providerID + '/' + m.id : model
        const nextVariant = m ? (typeof m.variant === 'string' ? m.variant : 'default') : variant
        const nextAgent = typeof a === 'string' ? a : agent
        if (nextModel === model && nextVariant === variant && nextAgent === agent) continue
        model = nextModel
        variant = nextVariant
        agent = nextAgent
        run('yaac-agent-report', [model, agent, variant])
      }
    })().catch(() => {})
    return () => {
      abort.abort()
      if (!session) return
      try {
        execFileSync('yaac-agent-links', ['', 'opencode', session, '--end'], { stdio: 'ignore' })
      } catch {}
    }
  },
}
`

/**
 * Install every tool's reporter into a project's tool homes (opened with
 * `openSandboxDir`): claude's hooks into `settings.json`, codex's into
 * `hooks.json`, pi's and omp's extension into their agent dirs and
 * opencode's plugin into its config dir. Idempotent; unchanged files are not
 * rewritten.
 */
export async function ensureAgentReporters(homes: {
  claude: ConfinedRoot
  codex: ConfinedRoot
  pi: ConfinedRoot
  omp: ConfinedRoot
  opencodeConfig: ConfinedRoot
}): Promise<void> {
  await mergeHooks(homes.claude, 'settings.json', CLAUDE_HOOKS)
  await mergeHooks(homes.codex, 'hooks.json', CODEX_HOOKS)
  await install(homes.pi, 'agent/extensions/yaac-report.ts', piExtension('pi'))
  await install(homes.omp, 'agent/extensions/yaac-report.ts', piExtension('omp'))
  await install(homes.opencodeConfig, 'plugins/yaac-report/index.ts', OPENCODE_PLUGIN)
}

interface HookMatcher {
  matcher?: string
  hooks?: Array<{ type?: string; command?: string; timeout?: number }>
}

/** Larger than any hand-written settings file; a bigger file is replaced
 *  rather than read. */
const MAX_SETTINGS_BYTES = 1024 * 1024

/**
 * yaac hooks no longer installed, which a merge removes
 * (docs/legacy-compat-shims.md): claude's session hook naming its home as
 * `$HOME/.claude`, which under containerless is the user's own; the model
 * reporter `yaac-agent-report` replaced; and the hooks from before they
 * skipped `acp` agents in their own shell (`UNLESS_ACP`).
 */
const RETIRED_HOOKS = new Set([
  'yaac-agent-links "$HOME/.claude" claude',
  'command -v yaac-agent-model >/dev/null && exec yaac-agent-model || true',
  'yaac-agent-links "$CLAUDE_CONFIG_DIR" claude',
  'yaac-agent-links "$CODEX_HOME" codex',
  'command -v yaac-agent-report >/dev/null && exec yaac-agent-report || true',
])

/**
 * Merge `wanted` into a settings file's `hooks` (claude's `settings.json`
 * and codex's `hooks.json` share the shape), dropping `RETIRED_HOOKS`. Other
 * keys and user hooks are kept, and a file already in that shape is left
 * untouched. A
 * malformed file, or anything that is not a regular file (e.g. a planted
 * link), is replaced; yaac re-seeds its entries on every create. Holds the
 * file's lock, since `seedClaudeSettings` updates the same file.
 */
async function mergeHooks(home: ConfinedRoot, rel: string, wanted: Hooks): Promise<void> {
  await home.locked(rel, async () => {
    let settings: { hooks?: Record<string, HookMatcher[] | undefined>; [key: string]: unknown } = {}
    try {
      const raw = await home.readFile(rel, { maxBytes: MAX_SETTINGS_BYTES })
      if (raw !== null) settings = JSON.parse(raw.toString('utf8')) as typeof settings
    } catch {
      // Invalid or oversized: start fresh.
    }
    const hooks = { ...settings.hooks }
    let retired = false
    for (const [event, matchers = []] of Object.entries(hooks)) {
      const kept = matchers.filter((m) => !m.hooks?.some((h) => RETIRED_HOOKS.has(h.command ?? '')))
      if (kept.length < matchers.length) [hooks[event], retired] = [kept, true]
    }
    const missing = wanted.filter(([event, command]) =>
      !(hooks[event]?.some((m) => m.hooks?.some((h) => h.command === command)) ?? false))
    if (missing.length === 0 && !retired) return
    for (const [event, command] of missing) {
      // 3s: codex clamps SessionEnd hooks to this and warns otherwise.
      hooks[event] = [...hooks[event] ?? [], { matcher: '*', hooks: [{ type: 'command', command, timeout: 3 }] }]
    }
    await install(home, rel, JSON.stringify({ ...settings, hooks }, null, 2) + '\n')
  })
}

/**
 * Write atomically: these files have other readers and writers (tools in
 * other workspaces, the user, claude itself), and a torn read of invalid
 * JSON would make the next create discard the user's settings.
 */
async function install(home: ConfinedRoot, rel: string, content: string): Promise<void> {
  const current = await home.readFile(rel, { maxBytes: MAX_SETTINGS_BYTES }).catch(() => null)
  if (current?.toString('utf8') === content) return
  await home.writeAtomic(rel, content)
}
