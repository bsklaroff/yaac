import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { PI_MESSAGE_KEY } from '#runtime/agents/agent-command'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { ensureAgentReporters } from '#runtime/agents/agent-reporters'
import { seedClaudeSettings } from '#domain/workspaces/seed'
import { openRoot } from '#lib/confined-fs'

describe('ensureAgentReporters', () => {
  let dir: string
  let homes: { claudeDir: string; codexDir: string; piAgentDir: string; ompAgentDir: string; opencodeConfigDir: string }
  const roots = async () => {
    const dirs = {
      claude: homes.claudeDir, codex: homes.codexDir, pi: path.dirname(homes.piAgentDir),
      omp: path.dirname(homes.ompAgentDir), opencodeConfig: homes.opencodeConfigDir,
    }
    for (const d of Object.values(dirs)) await fs.mkdir(d, { recursive: true })
    return {
      claude: await openRoot(dirs.claude, 'no-links'),
      codex: await openRoot(dirs.codex, 'no-links'),
      pi: await openRoot(dirs.pi, 'no-links'),
      omp: await openRoot(dirs.omp, 'no-links'),
      opencodeConfig: await openRoot(dirs.opencodeConfig, 'no-links'),
    }
  }
  let calls: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaac-reporters-'))
    homes = {
      claudeDir: path.join(dir, 'claude'),
      codexDir: path.join(dir, 'codex'),
      piAgentDir: path.join(dir, 'pi', 'agent'),
      ompAgentDir: path.join(dir, 'omp', 'agent'),
      opencodeConfigDir: path.join(dir, 'opencode'),
    }
    // Stub commands on PATH log each call.
    calls = path.join(dir, 'calls')
    await fs.mkdir(path.join(dir, 'bin'))
    for (const name of ['yaac-agent-links', 'yaac-agent-report']) {
      await fs.writeFile(path.join(dir, 'bin', name),
        `#!/bin/sh\nprintf '%s %s|%s|%s|%s\\n' ${name} "$1" "$2" "$3" "$4" >> ${calls}\n`, { mode: 0o755 })
    }
    // Answers the idle cache warming query from `FAKE_OPTION`, and logs
    // each option set.
    await fs.writeFile(path.join(dir, 'bin', 'tmux'), '#!/bin/sh\n'
      + '[ "$*" = "-S /sock show-options -wqv -t %3 @yaac-idle-cache-warming" ] && echo "$FAKE_OPTION"\n'
      + `case "$*" in *set-option*) echo "tmux $*" >> ${calls};; esac\n`, { mode: 0o755 })
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  interface HookMatcher { matcher?: string; hooks?: Array<{ type?: string; command?: string; timeout?: number }> }
  const hooksIn = async (file: string): Promise<Record<string, string[]>> => {
    const { hooks = {} } = JSON.parse(await fs.readFile(file, 'utf8')) as { hooks?: Record<string, HookMatcher[]> }
    return Object.fromEntries(Object.entries(hooks)
      .map(([event, matchers]) => [event, matchers.flatMap((m) => m.hooks?.map((h) => h.command ?? '') ?? [])]))
  }

  /** Run a reporter as its tool would load it, in a child node. */
  const runModule = async (source: string, script: string[]): Promise<string[]> => {
    const file = path.join(dir, 'module.mjs')
    await fs.copyFile(source, file)
    await new Promise<void>((resolve, reject) => {
      execFile(process.execPath, ['--input-type=module', '-e', [
        `const { default: reporter } = await import(${JSON.stringify(file)})`,
        ...script,
      ].join('\n')], { env: { ...process.env, HOME: '/h', PATH: `${path.join(dir, 'bin')}:${process.env.PATH ?? ''}` } },
      (err) => (err ? reject(new Error(err.message)) : resolve()))
    })
    return (await fs.readFile(calls, 'utf8')).trim().split('\n')
  }

  it('keeps its hooks when another create seeds claude settings at the same time', async () => {
    await Promise.all([ensureAgentReporters(await roots()), seedClaudeSettings((await roots()).claude, { denyWorktrees: true })])
    const claudeSettings = path.join(homes.claudeDir, 'settings.json')
    const settings = JSON.parse(await fs.readFile(claudeSettings, 'utf8')) as Record<string, unknown>
    expect(settings.cleanupPeriodDays).toBe(36500)
    expect(Object.keys(await hooksIn(claudeSettings))).toContain('SessionStart')
  })

  it('puts each reporter where its tool loads it from, beside what is already there', async () => {
    const claudeSettings = path.join(homes.claudeDir, 'settings.json')
    await seedClaudeSettings((await roots()).claude, { denyWorktrees: true })
    const settings = JSON.parse(await fs.readFile(claudeSettings, 'utf8')) as Record<string, unknown>
    await fs.writeFile(claudeSettings, JSON.stringify({
      ...settings,
      hooks: {
        SessionStart: [
          { matcher: '*', hooks: [{ type: 'command', command: 'mine.sh' }] },
          // What older yaacs installed: one would now name the user's own
          // home under containerless, one runs a script yaac no longer
          // ships, and one costs an acp agent a second exec.
          { matcher: '*', hooks: [{ type: 'command', command: 'yaac-agent-links "$HOME/.claude" claude' }] },
          { matcher: '*', hooks: [{ type: 'command', command: 'command -v yaac-agent-model >/dev/null && exec yaac-agent-model || true' }] },
          { matcher: '*', hooks: [{ type: 'command', command: 'yaac-agent-links "$CLAUDE_CONFIG_DIR" claude' }] },
        ],
        PostModelSwitch: [
          { matcher: '*', hooks: [{ type: 'command', command: 'command -v yaac-agent-model >/dev/null && exec yaac-agent-model || true' }] },
        ],
      },
    }))
    // A malformed file is replaced.
    await fs.mkdir(homes.codexDir, { recursive: true })
    await fs.writeFile(path.join(homes.codexDir, 'hooks.json'), '{ not json')

    await ensureAgentReporters(await roots())

    // Bare command names and paths through each tool's home variable, since
    // the files are shared by all of a project's workspaces on either
    // driver, and `$HOME` is the user's own under containerless. The model
    // reporter is guarded because claude hot-reloads the file and an older
    // workspace may lack the script.
    const unlessAcp = '[ -n "${YAAC_NO_PANE_REPORT:-}" ] ||'
    const session = `${unlessAcp} yaac-agent-links "$CLAUDE_CONFIG_DIR" claude`
    const report = `${unlessAcp} { command -v yaac-agent-report >/dev/null && exec yaac-agent-report; } || true`
    expect(await hooksIn(claudeSettings)).toEqual({
      SessionStart: ['mine.sh', session, report],
      SessionEnd: [session],
      PostModelSwitch: [report],
      UserPromptSubmit: [report],
      Stop: [report],
    })
    expect(JSON.parse(await fs.readFile(claudeSettings, 'utf8'))).toMatchObject(settings)
    const codexSession = `${unlessAcp} yaac-agent-links "$CODEX_HOME" codex`
    expect(await hooksIn(path.join(homes.codexDir, 'hooks.json')))
      .toEqual({ SessionStart: [codexSession], SessionEnd: [codexSession] })

    // A second create rewrites nothing.
    const files = [
      claudeSettings,
      path.join(homes.codexDir, 'hooks.json'),
      path.join(homes.piAgentDir, 'extensions', 'yaac-report.ts'),
      path.join(homes.ompAgentDir, 'extensions', 'yaac-report.ts'),
      path.join(homes.opencodeConfigDir, 'plugins', 'yaac-report', 'index.ts'),
    ]
    const before = await Promise.all(files.map((f) => fs.stat(f).then((s) => s.mtimeMs)))
    await new Promise((r) => setTimeout(r, 20))
    await ensureAgentReporters(await roots())
    expect(await Promise.all(files.map((f) => fs.stat(f).then((s) => s.mtimeMs)))).toEqual(before)
    expect(await fs.readdir(path.join(homes.opencodeConfigDir, 'plugins', 'yaac-report'))).toEqual(['index.ts'])
  })

  // A failed rename must not leave the temp file in a shared home.
  // The tool waits for its hooks, and an acp agent reports over the
  // protocol, so its hooks end in the shell the tool starts for them.
  it('runs the reporters from the claude and codex hooks, except for an acp agent', async () => {
    await ensureAgentReporters(await roots())
    const claude = await hooksIn(path.join(homes.claudeDir, 'settings.json'))
    const codex = await hooksIn(path.join(homes.codexDir, 'hooks.json'))
    const commands = [...claude.SessionStart ?? [], ...codex.SessionStart ?? []]
    const run = (cmd: string, env: Record<string, string>): Promise<string> => new Promise((resolve, reject) => {
      execFile('/bin/sh', ['-c', cmd], {
        env: { PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/x', ...env },
      }, (err, stdout) => (err ? reject(new Error(err.message)) : resolve(stdout)))
    })
    for (const cmd of commands) expect(await run(cmd, { YAAC_NO_PANE_REPORT: '1' })).toBe('')
    await expect(fs.access(calls)).rejects.toThrow()
    for (const cmd of commands) expect(await run(cmd, {})).toBe('')
    expect((await fs.readFile(calls, 'utf8')).trim().split('\n').map((l) => l.split(' ')[0]).sort())
      .toEqual(['yaac-agent-links', 'yaac-agent-links', 'yaac-agent-report'])
  })

  it('leaves no temp file behind when a write cannot land', async () => {
    await fs.mkdir(path.join(homes.claudeDir, 'settings.json', 'occupied'), { recursive: true })
    await expect(ensureAgentReporters(await roots())).rejects.toThrow()
    expect(await fs.readdir(homes.claudeDir)).toEqual(['settings.json'])
  })

  it('replaces a hooks file planted as a link, never writing through it', async () => {
    const target = path.join(dir, 'not-a-hooks-file')
    await fs.writeFile(target, 'keep')
    await fs.mkdir(homes.codexDir)
    await fs.symlink(target, path.join(homes.codexDir, 'hooks.json'))
    await ensureAgentReporters(await roots())
    expect(await fs.readFile(target, 'utf8')).toBe('keep')
    expect((await fs.lstat(path.join(homes.codexDir, 'hooks.json'))).isFile()).toBe(true)
  })

  // Against the extension API of pi 1.10.0.
  it("reports pi's conversation, model and thinking level, ends each conversation as pi does, submits messages sent to it, and warms its cache between runs only when the session says so", async () => {
    await ensureAgentReporters(await roots())
    const messages = path.join(dir, 'pi-agent', 'yaac-messages')
    await fs.mkdir(messages, { recursive: true })
    await fs.writeFile(path.join(messages, 'pi-1.txt'), 'Sent from w via yaac-mama:\n\nhi')
    expect(await runModule(path.join(homes.piAgentDir, 'extensions', 'yaac-report.ts'), [
      "const { execFile } = await import('node:child_process')",
      "const { appendFileSync } = await import('node:fs')",
      `process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(path.join(dir, 'pi-agent'))}`,
      'const on = {}',
      'const keys = {}',
      'reporter({',
      '  on: (event, handler) => { on[event] = handler },',
      '  exec: (cmd, args) => new Promise((done, fail) => execFile(cmd, args, (e, stdout) => (e ? fail(e) : done({ stdout, code: 0 })))),',
      '  registerShortcut: (key, shortcut) => { keys[key] = shortcut },',
      "  getThinkingLevel: () => 'medium',",
      `  sendUserMessage: (text, opts) => appendFileSync(${JSON.stringify(calls)}, 'sent ' + JSON.stringify([text, opts]) + '\\n'),`,
      '})',
      "on.session_start({ reason: 'startup' }, {",
      "  model: { provider: 'openrouter', id: 'z-ai/glm-5' },",
      "  sessionManager: { getSessionId: () => 'pi-1', getSessionFile: () => '/h/.pi/agent/sessions/t_pi-1.jsonl' },",
      '})',
      `await keys[${JSON.stringify(PI_MESSAGE_KEY)}].handler({ isIdle: () => false })`,
      // Nothing waiting: the key does nothing.
      `await keys[${JSON.stringify(PI_MESSAGE_KEY)}].handler({ isIdle: () => true })`,
      "on.model_select({ model: { provider: 'openrouter', id: 'moonshot/kimi-k3' } })",
      "on.thinking_level_select({ level: 'high', previousLevel: 'medium' })",
      "on.session_shutdown({ reason: 'new' })",
      "await on.session_shutdown({ reason: 'quit' })",
      "process.env.TMUX = '/sock,1,0'",
      "process.env.TMUX_PANE = '%3'",
      `const decide = async (label) => appendFileSync(${JSON.stringify(calls)}, label + ' ' + JSON.stringify(await on.cache_warming_decision({ type: 'cache_warming_decision', action: 'warm' }) ?? null) + '\\n')`,
      "await decide('unset')",
      "process.env.FAKE_OPTION = 'on'",
      'on.agent_start({})',
      "await decide('mid-run')",
      // The option is read as a run ends, and answered from at once.
      'await on.agent_end({})',
      "await decide('on')",
      // A change mid-idle is read at a decision, for the one after it.
      "process.env.FAKE_OPTION = 'off'",
      "await decide('changed')",
      'await new Promise((done) => setTimeout(done, 300))',
      "await decide('off')",
    ])).toEqual([
      // Mid-turn, the message waits for the turn.
      'sent ["Sent from w via yaac-mama:\\n\\nhi",{"deliverAs":"followUp"}]',
      // The pi home: the agent dir's parent, as the TUI reports it.
      `yaac-agent-links ${dir}|pi|pi-1|/h/.pi/agent/sessions/t_pi-1.jsonl`,
      'yaac-agent-report openrouter/z-ai/glm-5||medium|',
      'yaac-agent-report openrouter/moonshot/kimi-k3||medium|',
      'yaac-agent-report ||high|',
      // `/new` ends the conversation and starts another.
      'yaac-agent-links |pi|pi-1|--end',
      'yaac-agent-links |pi|pi-1|--end',
      // Off unless the session's window option is on; never during a run.
      'unset {"action":"stop"}',
      'mid-run null',
      'on null',
      'changed null',
      'off {"action":"stop"}',
    ])
    // Taken, so the sender sees it delivered.
    await expect(fs.access(path.join(messages, 'pi-1.txt'))).rejects.toThrow()
  })

  // Against omp 19.8.6, which loads pi extensions as its own.
  it("reports omp's conversation, model and mode under omp's own name, takes messages from omp's agent dir, and marks its first message", async () => {
    await ensureAgentReporters(await roots())
    const messages = path.join(homes.ompAgentDir, 'yaac-messages')
    await fs.mkdir(messages, { recursive: true })
    await fs.writeFile(path.join(messages, 'omp-1.txt'), 'hi')
    const lines = await runModule(path.join(homes.ompAgentDir, 'extensions', 'yaac-report.ts'), [
      "const { execFile } = await import('node:child_process')",
      "const { appendFileSync } = await import('node:fs')",
      `process.env.PI_CODING_AGENT_DIR = ${JSON.stringify(homes.ompAgentDir)}`,
      "process.env.YAAC_OMP_PLAN = '1'",
      "process.env.TMUX = '/sock,1,0'",
      "process.env.TMUX_PANE = '%3'",
      'const on = {}',
      // omp answers busy until it has restored the conversation's modes.
      'let tries = 0',
      'const sessionModes = { set: async (request) => {',
      `  appendFileSync(${JSON.stringify(calls)}, 'set ' + JSON.stringify(request) + '\\n')`,
      "  return ++tries < 3 ? { ok: false, code: 'busy' } : { ok: true, changed: true }",
      '} }',
      'const keys = {}',
      // omp keeps every handler of an event, as its copy registers two.
      'const emit = (event, ...args) => Promise.all((on[event] ?? []).map((h) => h(...args)))',
      'reporter({',
      '  on: (event, handler) => { (on[event] ??= []).push(handler) },',
      '  exec: (cmd, args) => new Promise((done, fail) => execFile(cmd, args, (e) => (e ? fail(e) : done()))),',
      '  registerShortcut: (key, shortcut) => { keys[key] = shortcut },',
      '  getThinkingLevel: () => undefined,',
      `  sendUserMessage: (text, opts) => appendFileSync(${JSON.stringify(calls)}, 'sent ' + JSON.stringify([text, opts ?? null]) + '\\n'),`,
      '})',
      "emit('session_start', { reason: 'startup' }, {",
      "  model: { provider: 'openrouter', id: 'openai/gpt-5.5' },",
      "  sessionManager: { getSessionId: () => 'omp-1', getSessionFile: () => '/s/t_omp-1.jsonl' },",
      '  sessionModes,',
      '})',
      `await keys[${JSON.stringify(PI_MESSAGE_KEY)}].handler({ isIdle: () => true })`,
      'await new Promise((done) => setTimeout(done, 700))',
      "emit('mode_changed', { state: { plan: { status: 'active' } } })",
      "emit('mode_changed', { state: { plan: { status: 'inactive' } } })",
      // omp has no model_select: a `/model` is read as the next run starts,
      // and an unchanged one is not reported again.
      "emit('agent_start', {}, { model: { provider: 'openrouter', id: 'openai/gpt-5.5' } })",
      "emit('agent_start', {}, { model: { provider: 'custom', id: 'mock-beta' } })",
      "emit('agent_start', {}, { model: { provider: 'custom', id: 'mock-beta' } })",
      "await emit('session_shutdown', { reason: 'quit' })",
      "emit('message_start', { message: { role: 'user' } })",
      "emit('message_start', { message: { role: 'assistant' } })",
      'await new Promise((done) => setTimeout(done, 300))',
    ])
    expect(lines.filter((l) => !l.startsWith('tmux '))).toEqual([
      'set {"mode":"plan","action":"enter"}',
      'sent ["hi",null]',
      `yaac-agent-links ${path.join(dir, 'omp')}|omp|omp-1|/s/t_omp-1.jsonl`,
      'yaac-agent-report openrouter/openai/gpt-5.5|||',
      'set {"mode":"plan","action":"enter"}',
      'set {"mode":"plan","action":"enter"}',
      'yaac-agent-report |plan||',
      'yaac-agent-report |default||',
      'yaac-agent-report custom/mock-beta|||',
      'yaac-agent-links |omp|omp-1|--end',
    ])
    // Held as the extension loads, before omp's boot, then released once,
    // at its first message, whatever follows.
    expect(lines.filter((l) => l.startsWith('tmux '))).toEqual([
      'tmux -S /sock set-option -p -t %3 @yaac-omp-first-message pending',
      'tmux -S /sock set-option -p -t %3 @yaac-omp-first-message drawn',
    ])
  })

  // Against opencode 2.2.7's events. An agent switch arrives with the next
  // prompt as `session.agent.selected`; subagent sessions (`parentID`) are
  // not the pane's.
  it("reports opencode's conversation, model, variant and agent, and ends the conversation on dispose", async () => {
    await ensureAgentReporters(await roots())
    const model = { providerID: 'opencode', id: 'big-pickle' }
    const events = [
      { type: 'session.created', data: { sessionID: 'ses_1', model, agent: 'build' } },
      { type: 'session.agent.selected', data: { sessionID: 'ses_1', agent: 'plan' } },
      { type: 'session.created', data: { sessionID: 'ses_child', parentID: 'ses_1', model, agent: 'explore' } },
      { type: 'session.step.started', data: { sessionID: 'ses_1', agent: 'plan', model } },
      // A `/variants` pick is the model with its variant.
      { type: 'session.model.selected', data: { sessionID: 'ses_1', model: { ...model, variant: 'high' } } },
      { type: 'session.agent.selected', data: { sessionID: 'ses_1', agent: 'build', previous: 'plan' } },
      // `/new` sends no end event for the session it replaces.
      { type: 'session.created', data: { sessionID: 'ses_2', model, agent: 'build' } },
    ]
    // The child exits only after the last report, so the log is complete.
    expect(await runModule(path.join(homes.opencodeConfigDir, 'plugins', 'yaac-report', 'index.ts'), [
      `const events = ${JSON.stringify(events)}`,
      'const dispose = reporter.setup({ event: { subscribe: async function* () { yield* events } } })',
      // opencode disposes a plugin when its server exits.
      "const { readFileSync } = await import('node:fs')",
      `while ((readFileSync(${JSON.stringify(calls)}, { encoding: 'utf8', flag: 'a+' }).match(/\\n/g) ?? []).length < 8) {`,
      '  await new Promise((r) => setTimeout(r, 10))',
      '}',
      'dispose()',
    ])).toEqual([
      'yaac-agent-links |opencode|ses_1|',
      'yaac-agent-report opencode/big-pickle||default|',
      'yaac-agent-report opencode/big-pickle|plan|default|',
      'yaac-agent-report opencode/big-pickle|plan|high|',
      'yaac-agent-report opencode/big-pickle|build|high|',
      'yaac-agent-links |opencode|ses_1|--end',
      'yaac-agent-links |opencode|ses_2|',
      // A new conversation's model names no variant: opencode's default.
      'yaac-agent-report opencode/big-pickle|build|default|',
      'yaac-agent-links |opencode|ses_2|--end',
    ])
  })

  // opencode's shared background service outlives any one pane, so it has
  // no pane to report for.
  it("reports nothing from opencode's shared background service", async () => {
    await ensureAgentReporters(await roots())
    await runModule(path.join(homes.opencodeConfigDir, 'plugins', 'yaac-report', 'index.ts'), [
      "process.argv.push('serve', '--service')",
      `const events = ${JSON.stringify([{ type: 'session.created', data: { sessionID: 'ses_1' } }])}`,
      'const dispose = reporter.setup({ event: { subscribe: async function* () { yield* events } } })',
      'await new Promise((r) => setTimeout(r, 100))',
      'dispose()',
    ]).catch(() => [])
    await expect(fs.readFile(calls, 'utf8')).rejects.toThrow()
  })
})
