import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { AGENT_CLIS } from '@yaac/shared/types'
import { ClaudeTranscriptReplay, claudeSubagentThreads, claudeTranscriptAsAcp } from '#runtime/agents/claude-acp-replay'
import { installFakeWorkspaceDriver } from '#test/support/fake-driver'

// Workspaces sandboxed, as under k8s; a test wanting containerless
// installs its own.
beforeEach(() => { installFakeWorkspaceDriver() })

/**
 * A tui claude conversation replayed as ACP events. The translation is done
 * by the pinned `claude-agent-acp`, so these tests check the overall
 * conversation rather than exact field values: real turns come through,
 * non-conversation entries stay out, and a missing or damaged file is
 * harmless.
 */

const SESSION = '11111111-2222-3333-4444-555555555555'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true })
})

beforeEach(() => { parent = null })

/** A transcript file, one JSON object per line. */
async function transcript(entries: unknown[], trailing = ''): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaac-claude-replay-'))
  dirs.push(dir)
  const file = path.join(dir, `${SESSION}.jsonl`)
  await fs.writeFile(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n' + trailing)
  return file
}

/**
 * Each entry links to the previous one as its parent, as claude writes
 * them; the SDK follows those links rather than file order.
 */
let uuid = 0
let parent: string | null = null
const nextUuid = (): string => `uuid-${String(++uuid)}`

function linked(fields: Record<string, unknown>): unknown {
  const id = nextUuid()
  const entry = { uuid: id, parentUuid: parent, sessionId: SESSION, timestamp: '2026-01-01T00:00:00Z', ...fields }
  parent = id
  return entry
}

function turn(
  type: 'user' | 'assistant',
  message: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): unknown {
  return linked({ type, cwd: '/workspace', message, ...extra })
}

function user(content: unknown, extra: Record<string, unknown> = {}): unknown {
  return turn('user', { role: 'user', content }, extra)
}

function assistant(content: unknown, extra: Record<string, unknown> = {}): unknown {
  return turn('assistant', { role: 'assistant', model: 'claude-fable-5', content }, extra)
}

describe('claudeTranscriptAsAcp', () => {
  it('replays a conversation as the events an acp pane renders', async () => {
    const file = await transcript([
      user('add a health route', { timestamp: '2026-01-01T09:30:00Z' }),
      assistant([
        { type: 'thinking', thinking: 'The router is the place.', signature: 'sig' },
        { type: 'text', text: 'Looking at the router.' },
        { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/workspace/router.ts' } },
      ]),
      user([{ type: 'tool_result', tool_use_id: 'tu_1', content: 'export const router = 1\n' }]),
      assistant([{ type: 'tool_use', id: 'tu_2', name: 'TodoWrite', input: { todos: [
        { content: 'read the router', status: 'completed', activeForm: 'Reading' },
        { content: 'add the route', status: 'in_progress', activeForm: 'Adding' },
      ] } }]),
      assistant([{ type: 'text', text: 'Added it.' }]),
    ])

    const events = await claudeTranscriptAsAcp(await fs.readFile(file, 'utf8'), SESSION)

    expect(events.map((e) => e.type))
      .toEqual(['user', 'thought', 'agent', 'tool', 'tool', 'plan', 'agent'])
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5, 6])

    const [ask, thought, said] = events
    expect(ask.type === 'user' && ask.content).toEqual([{ type: 'text', text: 'add a health route' }])
    // Dated by the entry claude wrote it in, which the SDK's message names.
    expect(ask.type === 'user' && ask.at).toBe(Date.parse('2026-01-01T09:30:00Z'))
    expect(thought.type === 'thought' && thought.content[0])
      .toEqual({ type: 'text', text: 'The router is the place.' })
    expect(said.type === 'agent' && said.content[0])
      .toEqual({ type: 'text', text: 'Looking at the router.' })

    // The pane keeps only the latest update per call, so the last one must
    // carry both the call and its result.
    const calls = events.filter((e) => e.type === 'tool').map((e) => e.call)
    expect(calls[0].toolCallId).toBe('tu_1')
    expect(calls[0].kind).toBe('read')
    expect(calls[0].title).toContain('router.ts')
    expect(calls[1].toolCallId).toBe('tu_1')
    expect(calls[1].status).toBe('completed')
    expect(JSON.stringify(calls[1].content)).toContain('export const router = 1')

    // TodoWrite becomes a plan; the current step shows its `activeForm`.
    const plan = events.find((e) => e.type === 'plan')
    expect(plan?.type === 'plan' && plan.entries.map((p) => [p.content, p.status])).toEqual([
      ['read the router', 'completed'],
      ['Adding', 'in_progress'],
    ])
  })

  it('leaves out the entries that are bookkeeping rather than conversation', async () => {
    const file = await transcript([
      // The three synthetic user entries a slash command writes.
      user('<local-command-caveat>Caveat: …</local-command-caveat>', { isMeta: true }),
      user('<command-name>model</command-name>'),
      user('<local-command-stdout>Set model to Opus</local-command-stdout>'),
      { type: 'summary', summary: 'A conversation about routers', leafUuid: 'uuid-1' },
      user('the real question'),
      // claude's synthetic login message, which must not be replayed.
      assistant([{ type: 'text', text: 'Not logged in · Please run /login' }], {
        message: {
          role: 'assistant', model: '<synthetic>',
          content: [{ type: 'text', text: 'Not logged in · Please run /login' }],
        },
      }),
      assistant([{ type: 'text', text: 'the real answer' }]),
    ])

    const events = await claudeTranscriptAsAcp(await fs.readFile(file, 'utf8'), SESSION)

    expect(events.map((e) => e.type)).toEqual(['user', 'agent'])
    const [ask, said] = events
    expect(ask.type === 'user' && ask.content).toEqual([{ type: 'text', text: 'the real question' }])
    expect(said.type === 'agent' && said.content).toEqual([{ type: 'text', text: 'the real answer' }])
  })

  it('shows a model switch before the first reply the new model wrote', async () => {
    const reply = (model: string, text: string): unknown =>
      turn('assistant', { role: 'assistant', model, content: [{ type: 'text', text }] })
    const file = await transcript([
      user('first'),
      reply('claude-fable-5', 'one'),
      // A `/model` in the TUI, whose bookkeeping says nothing a pane shows.
      user('<local-command-caveat>Caveat: …</local-command-caveat>', { isMeta: true }),
      user('<command-name>/model</command-name>'),
      user('<local-command-stdout>Set model to Opus 5.5</local-command-stdout>'),
      user('second'),
      reply('claude-opus-5-5', 'two'),
      reply('claude-opus-5-5', 'still two'),
    ])

    const events = await claudeTranscriptAsAcp(await fs.readFile(file, 'utf8'), SESSION)

    expect(events.map((e) => (e.type === 'model-switch' ? `model: ${e.model}` : e.type)))
      .toEqual(['user', 'agent', 'user', 'model: claude-opus-5-5', 'agent', 'agent'])
  })

  it('shows a stopped prompt as its own message and a cancelled turn, apart from the next', async () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }
    const file = await transcript([
      user([{ type: 'text', text: 'find the article' }]),
      user([{ type: 'text', text: '[Request interrupted by user]' }]),
      assistant([{ type: 'text', text: 'No response requested.' }], {
        message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] },
      }),
      user([{ type: 'text', text: 'what is this?' }, image]),
      assistant([{ type: 'text', text: 'a red square' }]),
    ])

    const events = await claudeTranscriptAsAcp(await fs.readFile(file, 'utf8'), SESSION)

    expect(events.map((e) => (e.type === 'turn-end' ? `turn-end:${e.stopReason}` : e.type)))
      .toEqual(['user', 'turn-end:cancelled', 'user', 'user', 'agent'])
    // A message's blocks come as separate chunks; the second continues the
    // first, while separate messages do not.
    expect(events.filter((e) => e.type === 'user').map((e) => e.continues === true)).toEqual([false, false, true])
  })

  it('drops the cancelled end of a stopped prompt claude left out of its transcript', async () => {
    const say = (text: string): unknown[] => [
      user([{ type: 'text', text }]),
      linked({ type: 'attachment', attachment: { type: 'hook_success', hookName: 'UserPromptSubmit' } }),
    ]
    const reply = (text: string): unknown[] => [
      assistant([{ type: 'text', text }]),
      linked({ type: 'system', subtype: 'stop_hook_summary' }),
    ]
    // What claude writes for a prompt it dropped: the queue lines, which are
    // not in the chain, then an attachment and the marker.
    const dropped = (): unknown[] => [
      { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-01-01T00:00:00Z', sessionId: SESSION },
      { type: 'queue-operation', operation: 'dequeue', timestamp: '2026-01-01T00:00:00Z', sessionId: SESSION },
      linked({ type: 'attachment', attachment: { type: 'total_tokens_reminder' } }),
      user([{ type: 'text', text: '[Request interrupted by user]' }]),
    ]
    const stop = (): unknown => user([{ type: 'text', text: '[Request interrupted by user]' }])
    const file = await transcript([
      ...say('first'), ...reply('one'),
      ...dropped(),
      ...say('kept, stopped before a reply'), stop(),
      ...dropped(),
      ...say('stopped mid-reply'), assistant([{ type: 'text', text: 'Once upon' }]), stop(),
      ...say('stopped in a tool call'),
      assistant([{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'make' } }]),
      linked({ type: 'attachment', attachment: { type: 'hook_additional_context', hookName: 'PreToolUse:Bash' } }),
      stop(),
      ...say('stopped after a tool result'),
      assistant([{ type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'ls' } }]),
      user([{ type: 'tool_result', tool_use_id: 'tu_2', content: 'a.txt' }]),
      linked({ type: 'attachment', attachment: { type: 'hook_additional_context', hookName: 'PostToolUse:Bash' } }),
      stop(),
      ...say('last'), ...reply('two'),
    ])
    const shown = async (file: string): Promise<string[]> =>
      (await claudeTranscriptAsAcp(await fs.readFile(file, 'utf8'), SESSION)).flatMap((e) => {
        if (e.type === 'turn-end') return [`end:${e.stopReason}`]
        if (e.type === 'compaction') return ['compaction']
        const text = e.type === 'user' || e.type === 'agent' ? e.content.find((c) => c.type === 'text') : undefined
        return text?.type === 'text' ? [text.text] : []
      })

    expect(await shown(file)).toEqual([
      'first', 'one',
      'kept, stopped before a reply', 'end:cancelled',
      'stopped mid-reply', 'Once upon', 'end:cancelled',
      'stopped in a tool call', 'end:cancelled',
      'stopped after a tool result', 'end:cancelled',
      'last', 'two',
    ])

    // `/compact` ends its turn with the command's output, a user entry.
    parent = null
    const compacted = await transcript([
      ...say('first'), ...reply('one'),
      (() => { parent = null; return linked({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } }) })(),
      user('This session is being continued from a previous conversation.', { isCompactSummary: true }),
      user('<local-command-caveat>Caveat: …</local-command-caveat>', { isMeta: true }),
      user('<command-name>/compact</command-name>'),
      user('<local-command-stdout>Compacted</local-command-stdout>'),
      ...dropped(),
      ...say('after the compaction'), ...reply('three'),
    ])
    expect(await shown(compacted)).toEqual(['first', 'one', 'compaction', 'after the compaction', 'three'])

    // A link to an entry the transcript lacks leaves the stop shown.
    parent = 'not-in-the-file'
    const dangling = await transcript([
      linked({ type: 'attachment', attachment: { type: 'total_tokens_reminder' } }),
      stop(),
      ...say('next'), ...reply('four'),
    ])
    expect(await shown(dangling)).toEqual(['end:cancelled', 'next', 'four'])
  })

  it('reports a failed tool call as failed, and leaves an unanswered one running', async () => {
    const file = await transcript([
      user('run the tests'),
      assistant([
        { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'false', description: 'run tests' } },
      ]),
      user([{ type: 'tool_result', tool_use_id: 'tu_1', content: 'exit 1', is_error: true }]),
      // The pod died mid-tool: a call with no result.
      assistant([
        { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'sleep 100', description: 'wait' } },
      ]),
    ])

    const calls = (await claudeTranscriptAsAcp(await fs.readFile(file, 'utf8'), SESSION))
      .filter((e) => e.type === 'tool').map((e) => e.call)

    expect(calls.find((c) => c.toolCallId === 'tu_1' && c.status === 'failed')).toBeDefined()
    const dangling = calls.filter((c) => c.toolCallId === 'tu_2')
    expect(dangling).toHaveLength(1)
    expect(dangling[0].status === 'completed' || dangling[0].status === 'failed').toBe(false)
  })

  it('settles background work at its notification, and hides what another agent told the model', async () => {
    const file = await transcript([
      user('run the tests in the background'),
      assistant([{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'npm test', description: 'run tests', run_in_background: true } }]),
      user([{
        type: 'tool_result', tool_use_id: 'tu_1',
        content: `Command running in background with ID: b1. Output is being written to: /t/${SESSION}/tasks/b1.output. You will be notified when it completes.`,
      }]),
      assistant([{ type: 'text', text: 'started' }]),
      user('<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>tu_1</tool-use-id>\n<status>completed</status>\n<summary>tests passed</summary>\n</task-notification>', {
        origin: { kind: 'task-notification', producer: 'session-task' },
      }),
      user('a message from another agent', { isMeta: true, origin: { kind: 'peer' } }),
      assistant([{ type: 'text', text: 'the tests passed' }]),
    ])

    const events = await claudeTranscriptAsAcp(await fs.readFile(file, 'utf8'), SESSION)

    expect(events.filter((e) => e.type === 'task').map((e) => e.task.state)).toEqual(['running', 'completed'])
    expect(events.find((e) => e.type === 'woken')).toMatchObject({ causes: [{ kind: 'task', id: 'b1', name: 'run tests' }] })
    expect(events.filter((e) => e.type === 'user')).toHaveLength(1)
  })

  it('answers empty for a transcript that is empty or unparseable', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaac-claude-replay-'))
    dirs.push(dir)

    const empty = path.join(dir, 'empty.jsonl')
    await fs.writeFile(empty, '')
    expect(await claudeTranscriptAsAcp(await fs.readFile(empty, 'utf8'), SESSION)).toEqual([])

    const junk = path.join(dir, 'junk.jsonl')
    await fs.writeFile(junk, 'not json at all\n{"half": \n')
    expect(await claudeTranscriptAsAcp(await fs.readFile(junk, 'utf8'), SESSION)).toEqual([])
  })

  it('tolerates a transcript still being appended to', async () => {
    // The last line may be half-written.
    const file = await transcript(
      [user('a question'), assistant([{ type: 'text', text: 'an answer' }])],
      '{"type":"assistant","uuid":"uuid-9","mes',
    )
    expect((await claudeTranscriptAsAcp(await fs.readFile(file, 'utf8'), SESSION)).map((e) => e.type))
      .toEqual(['user', 'agent'])
  })

  it('reads a conversation whose id is not the shape the SDK validates', async () => {
    // Guards against a malformed row; an empty history would hide it.
    const file = await transcript([
      user('still readable'),
      assistant([{ type: 'text', text: 'indeed' }]),
    ])
    expect((await claudeTranscriptAsAcp(await fs.readFile(file, 'utf8'), 'not-a-uuid')).map((e) => e.type))
      .toEqual(['user', 'agent'])
  })
})

describe('ClaudeTranscriptReplay', () => {
  const jsonl = (entries: unknown[]): string => entries.map((e) => JSON.stringify(e)).join('\n') + '\n'

  it('extends its translation as claude appends, to the conversation a read of the whole file gives', async () => {
    const text = jsonl([
      user('add a health route'),
      assistant([
        { type: 'thinking', thinking: 'The router is the place.', signature: 'sig' },
        { type: 'text', text: 'Looking at the router.' },
      ]),
      assistant([{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/workspace/router.ts' } }]),
      user([{ type: 'tool_result', tool_use_id: 'tu_1', content: 'export const router = 1\n' }]),
      assistant([{ type: 'text', text: 'Added it.' }]),
      user('now test it'),
      assistant([{ type: 'text', text: 'Tested.' }]),
    ])
    const replay = new ClaudeTranscriptReplay(SESSION)
    const seen: number[] = []
    // Pieces that cut lines anywhere, as a read racing claude's writes does.
    for (let at = 0; at < text.length; at += 97) {
      expect(await replay.append(text.slice(at, at + 97))).toBe(true)
      seen.push(replay.events.length)
    }
    expect(replay.events).toEqual(await claudeTranscriptAsAcp(text, SESSION))
    expect(seen[0]).toBeLessThan(replay.events.length)
    // What was translated stays as it was: later pieces only add events.
    const early = new ClaudeTranscriptReplay(SESSION)
    await early.append(text.slice(0, text.length / 2))
    expect(replay.events.slice(0, early.events.length)).toEqual(early.events)
  })

  it('answers false once an append changes what it already translated, so the caller reads it afresh', async () => {
    // A `/rewind` writes the next prompt under an earlier message, moving
    // the leaf the SDK walks back from.
    const first = user('one')
    const answer = assistant([{ type: 'text', text: 'two' }])
    const later = [user('three'), assistant([{ type: 'text', text: 'four' }])]
    const rewound = { ...user('three, again') as Record<string, unknown>, parentUuid: (answer as { uuid: string }).uuid }
    const rewind = new ClaudeTranscriptReplay(SESSION)
    expect(await rewind.append(jsonl([first, answer, ...later]))).toBe(true)
    expect(await rewind.append(jsonl([rewound]))).toBe(false)

    // A compaction shown before claude wrote its summary would lack it.
    parent = null
    const before = [user('one'), assistant([{ type: 'text', text: 'two' }])]
    parent = null
    const boundary = linked({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } })
    const compaction = new ClaudeTranscriptReplay(SESSION)
    expect(await compaction.append(jsonl([...before, boundary]))).toBe(true)
    expect(compaction.events.map((e) => e.type)).toContain('compaction')
    expect(await compaction.append(jsonl([user('The summary.', { isCompactSummary: true })]))).toBe(false)
  })
})

describe('claudeSubagentThreads', () => {
  it('reads the subagents Agent calls launched from the transcripts claude keeps beside the session', async () => {
    const dir = path.dirname(await transcript([user('count the files')]))
    const subagents = path.join(dir, SESSION, 'subagents')
    await fs.mkdir(subagents, { recursive: true })
    // As claude writes them: a meta file naming the call, and the subagent's
    // own conversation, every entry a sidechain.
    const subagent = async (agentId: string, toolUseId: string, entries: (extra: Record<string, unknown>) => unknown[]): Promise<void> => {
      parent = null
      await fs.writeFile(path.join(subagents, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', toolUseId }))
      const lines = entries({ isSidechain: true, agentId }).map((e) => JSON.stringify(e))
      await fs.writeFile(path.join(subagents, `agent-${agentId}.jsonl`), lines.join('\n') + '\n')
    }
    await subagent('a1', 'toolu_count', (extra) => [
      user('Count the files in src', extra),
      assistant([{ type: 'tool_use', id: 'tu_ls', name: 'Bash', input: { command: 'ls src | wc -l' } }], extra),
      user([{ type: 'tool_result', tool_use_id: 'tu_ls', content: '12' }], extra),
      assistant([{ type: 'text', text: 'There are 12 files.' }], extra),
    ])
    await subagent('a2', 'toolu_other', (extra) => [user('Something else', extra), assistant([{ type: 'text', text: 'Done.' }], extra)])
    // Parallel calls, as claude writes them: one entry per call sharing the
    // message id, with the chain going on from the first call's result, so a
    // parent walk back from the leaf alone would skip the second call.
    await subagent('a3', 'toolu_parallel', (extra) => {
      const at = (uuid: string, parentUuid: string | null, type: 'user' | 'assistant', message: Record<string, unknown>): unknown => ({
        type, uuid, parentUuid, sessionId: SESSION, cwd: '/workspace', timestamp: '2026-01-01T00:00:00Z', ...extra,
        message: type === 'assistant' ? { role: type, model: 'claude-fable-5', ...message } : { role: type, ...message },
      })
      return [
        at('p1', null, 'user', { content: 'List the root and count hostname lines' }),
        at('p2', 'p1', 'assistant', { id: 'msg_1', content: [{ type: 'tool_use', id: 'tu_a', name: 'Bash', input: { command: 'ls /' } }] }),
        at('p3', 'p2', 'assistant', { id: 'msg_1', content: [{ type: 'tool_use', id: 'tu_b', name: 'Bash', input: { command: 'wc -l /etc/hostname' } }] }),
        at('p4', 'p3', 'user', { content: [{ type: 'tool_result', tool_use_id: 'tu_b', content: '1 /etc/hostname' }] }),
        at('p5', 'p2', 'user', { content: [{ type: 'tool_result', tool_use_id: 'tu_a', content: 'bin etc' }] }),
        at('p6', 'p5', 'assistant', { id: 'msg_2', content: [{ type: 'text', text: 'Two calls done.' }] }),
      ]
    })
    // A fork, as claude 2.1.310 writes one: a reference to the parent's
    // history, then the parent's call that launched it, a placeholder result
    // for that call, and the fork's directive.
    await subagent('a4', 'toolu_fork', (extra) => [
      { type: 'fork-context-ref', agentId: 'a4', parentSessionId: SESSION },
      assistant([{ type: 'tool_use', id: 'toolu_fork', name: 'Agent', input: { description: 'Fork', subagent_type: 'fork', prompt: 'Reply FORKED' } }], extra),
      user([
        { type: 'tool_result', tool_use_id: 'toolu_fork', content: 'Fork started — that fork is you.' },
        { type: 'text', text: '<fork-boilerplate>\nReply FORKED\n</fork-boilerplate>' },
      ], extra),
      assistant([{ type: 'text', text: 'FORKED' }], extra),
    ])
    // A fork whose inherited message also holds the parent's text and a
    // sibling's call, which claude copies whole.
    await subagent('a5', 'toolu_fork_a', (extra) => [
      { type: 'fork-context-ref', agentId: 'a5', parentSessionId: SESSION },
      assistant([
        { type: 'text', text: 'Forking two workers' },
        { type: 'tool_use', id: 'toolu_fork_a', name: 'Agent', input: { description: 'A', subagent_type: 'fork', prompt: 'Do A' } },
        { type: 'tool_use', id: 'toolu_fork_b', name: 'Agent', input: { description: 'B', subagent_type: 'fork', prompt: 'Do B' } },
      ], extra),
      user([
        { type: 'tool_result', tool_use_id: 'toolu_fork_a', content: 'Fork started — that fork is you.' },
        { type: 'tool_result', tool_use_id: 'toolu_fork_b', content: "This is the parent's call, not yours." },
        { type: 'text', text: '<fork-boilerplate>\nDo A\n</fork-boilerplate>' },
      ], extra),
      assistant([{ type: 'text', text: 'DID A' }], extra),
    ])
    // A meta too large to read, sorted first, is skipped rather than failing
    // the rest.
    await fs.writeFile(path.join(subagents, 'agent-0big.meta.json'), 'x'.repeat(65 * 1024))
    const session = { projectId: 'demo', dir, rel: `${SESSION}.jsonl` }
    const threads = (events: Awaited<ReturnType<typeof claudeSubagentThreads>>): unknown[] =>
      events.map((e) => [e.type, 'thread' in e ? e.thread : undefined])

    // Each thread in the order asked, without the prompt that opens it: the
    // view shows that as the subagent's task. Nothing for a call that
    // launched no subagent.
    const events = await claudeSubagentThreads(session, ['toolu_other', 'toolu_none', 'toolu_count'])
    expect(threads(events)).toEqual([
      ['agent', 'toolu_other'], ['tool', 'toolu_count'], ['tool', 'toolu_count'], ['agent', 'toolu_count'],
    ])
    expect(events.at(-1)).toMatchObject({ content: [{ type: 'text', text: 'There are 12 files.' }] })
    expect(events.some((e) => 'seq' in e)).toBe(false)

    // Read under one budget: a transcript that would go past it is left out.
    const first = (await fs.stat(path.join(subagents, 'agent-a2.jsonl'))).size
    expect(threads(await claudeSubagentThreads(session, ['toolu_other', 'toolu_count'], first + 10)))
      .toEqual([['agent', 'toolu_other']])

    // A subagent's parallel calls all come through.
    const parallel = await claudeSubagentThreads(session, ['toolu_parallel'])
    const calls = new Set(parallel.flatMap((e) => (e.type === 'tool' ? [e.call.toolCallId] : [])))
    expect([...calls].sort()).toEqual(['tu_a', 'tu_b'])
    expect(parallel.at(-1)).toMatchObject({ type: 'agent', content: [{ type: 'text', text: 'Two calls done.' }] })

    // A fork's thread is its own work alone: what it inherited is the
    // parent's, and its directive is its task.
    const fork = await claudeSubagentThreads(session, ['toolu_fork'])
    expect(threads(fork)).toEqual([['agent', 'toolu_fork']])
    expect(fork[0]).toMatchObject({ content: [{ type: 'text', text: 'FORKED' }] })
    const sibling = await claudeSubagentThreads(session, ['toolu_fork_a'])
    expect(threads(sibling)).toEqual([['agent', 'toolu_fork_a']])
    expect(sibling[0]).toMatchObject({ content: [{ type: 'text', text: 'DID A' }] })

    // Nothing for a session with no subagents.
    expect(await claudeSubagentThreads({ ...session, rel: 'other.jsonl' }, ['toolu_count'])).toEqual([])
  })
})

describe('the pinned adapter', () => {
  it('is the same version the workspace image installs', async () => {
    // Live acp conversations use the adapter in the tools image; replays use
    // the server's copy. Different versions could render them differently.
    const dockerfile = await fs.readFile(
      new URL('../../../../../dockerfiles/Dockerfile.tools', import.meta.url), 'utf8',
    )
    const pinned = /@agentclientprotocol\/claude-agent-acp@(\S+)/.exec(dockerfile)?.[1]
    const installed = (createRequire(import.meta.url)(
      '@agentclientprotocol/claude-agent-acp/package.json',
    ) as { version: string }).version
    expect(pinned).toBe(installed)
  })

  it('drives a claude CLI no older than its SDK was built for', async () => {
    // An `acp` claude runs the pinned CLI (`CLAUDE_CODE_EXECUTABLE`) through
    // the adapter's SDK. A CLI behind it fails every session at start, on a
    // flag or stdin field it does not know yet.
    const adapterManifest = createRequire(import.meta.url).resolve('@agentclientprotocol/claude-agent-acp/package.json')
    const adapter = JSON.parse(await fs.readFile(adapterManifest, 'utf8')) as { minimumClaudeCodeVersion: string }
    const sdkEntry = createRequire(adapterManifest).resolve('@anthropic-ai/claude-agent-sdk')
    const sdk = JSON.parse(await fs.readFile(path.join(path.dirname(sdkEntry), 'package.json'), 'utf8')) as {
      claudeCodeVersion: string
    }
    const parts = (v: string): number[] => v.split('.').map(Number)
    const atLeast = (v: string, floor: string): boolean => {
      const [a, b] = [parts(v), parts(floor)]
      const i = a.findIndex((n, j) => n !== b[j])
      return i === -1 || a[i] > b[i]
    }
    for (const floor of [adapter.minimumClaudeCodeVersion, sdk.claudeCodeVersion]) {
      expect(atLeast(AGENT_CLIS.claude.version, floor), `claude ${AGENT_CLIS.claude.version} < ${floor}`).toBe(true)
    }
  })
})
