import { describe, it, expect, afterEach, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {
  activityStarts,
  readAcpFirstPrompt,
  readAcpRecovery,
  replayAcpLog,
  readAcpLife,
  readAcpPage,
  readAcpTurns,
  tailAcpLog,
  MAX_ACP_RECORD_BYTES,
  MAX_ACP_SCAN_BYTES,
  PAGE_BYTES,
  type AcpRecordRef,
  type RecordOrigin,
} from '#runtime/agents/acp-log'
import { acpLogDir, setDataDir } from '@yaac/shared/project-paths'
import { acpPageOf, ACP_PAGE_SPAN, type AcpEventInit, type AcpWake } from '@yaac/shared/acp'
import { ACP_ADAPTERS } from '@yaac/shared/types'
import { installFakeWorkspaceDriver } from '#test/support/fake-driver'

// Workspaces sandboxed, as under k8s; a test wanting containerless
// installs its own.
beforeEach(() => { installFakeWorkspaceDriver() })

/**
 * The log acpd writes is a conversation's history and what a pane renders.
 * These tests use raw file text, since reading it needs no server, agent or
 * pod.
 */

const line = (msg: unknown): string => JSON.stringify(msg)

/** The first line acpd writes for each agent run; its id tells runs apart. */
const life = (id: string, startedAt = '2026-01-01T00:00:00.000Z'): string =>
  line({ jsonrpc: '2.0', method: '_acpd/life', params: { id, startedAt } })

/** A tail's origin when the record is the whole conversation. */
const noHistory = (): Promise<RecordOrigin> => Promise.resolve({ firstPage: 0, skipReplay: false })

const update = (u: unknown): string => line({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { workspaceId: 'acp-1', update: u },
})

const prompt = (text: string): string => line({
  jsonrpc: '2.0',
  id: 'abc-1',
  method: 'session/prompt',
  params: { workspaceId: 'acp-1', prompt: [{ type: 'text', text }] },
})

/** A permission request from the agent, as acpd records it. */
const ask = (id: string | number, title = 'rm -rf build'): string => line({
  jsonrpc: '2.0',
  id,
  method: 'session/request_permission',
  params: {
    sessionId: 'acp-1',
    toolCall: { toolCallId: 'call-1', title, kind: 'execute' },
    options: [
      { optionId: 'no', name: 'Deny', kind: 'reject_once' },
      { optionId: 'allow', name: 'Allow Once', kind: 'allow_once' },
    ],
  },
})

/** yaac's answer to one, also recorded by acpd. */
const answer = (id: string | number, optionId?: string): string => line({
  jsonrpc: '2.0',
  id,
  result: optionId === undefined
    ? { outcome: { outcome: 'cancelled' } }
    : { outcome: { outcome: 'selected', optionId } },
})

let dataDir: string
beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaac-acp-log-'))
  setDataDir(dataDir)
})
afterAll(async () => {
  await fs.rm(dataDir, { recursive: true, force: true })
})

let seq = 0
/** A fresh conversation log and the ref a reader uses for it. */
async function record(): Promise<{ file: string; ref: AcpRecordRef }> {
  const ref = { projectId: 'demo', workspaceId: `wt-${String(++seq)}`, conversationId: 'acp-1' }
  const dir = acpLogDir(ref.projectId, ref.workspaceId)
  await fs.mkdir(dir, { recursive: true })
  return { ref, file: path.join(dir, 'acp-1.jsonl') }
}

describe('tailAcpLog', () => {
  const tails: Array<{ close(): void }> = []
  afterEach(() => { for (const t of tails.splice(0)) t.close() })

  async function scratch(): Promise<{ file: string; ref: AcpRecordRef }> {
    return record()
  }

  async function until(cond: () => boolean, ms = 3000): Promise<void> {
    const deadline = Date.now() + ms
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('timed out')
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  it('reports an empty history for a record that does not exist yet', async () => {
    const batches: Array<{ events: unknown[]; reset: boolean }> = []
    tails.push(tailAcpLog((await scratch()).ref, noHistory, (events, reset) => batches.push({ events, reset }), { intervalMs: 20 }))

    // An empty history is still reported, so the pane knows it is attached.
    await until(() => batches.length > 0)
    expect(batches[0]).toEqual({ events: [], reset: true })
  })

  it('delivers appended lines as they arrive, without re-sending what it had', async () => {
    const { file, ref } = await scratch()
    await fs.writeFile(file, update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one' } }) + '\n')
    const batches: Array<{ events: Array<{ type: string }>; reset: boolean }> = []
    tails.push(tailAcpLog(ref, noHistory, (events, reset) => batches.push({ events: events, reset }), { intervalMs: 20 }))
    await until(() => batches.length > 0)
    expect(batches[0].reset).toBe(true)
    expect(batches[0].events).toHaveLength(1)

    await fs.appendFile(file, update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'two' } }) + '\n')
    await until(() => batches.length > 1)
    // Only the new line, not the whole history again.
    expect(batches[1]).toMatchObject({ reset: false })
    expect(batches[1].events).toHaveLength(1)
  })

  it('holds a partial trailing line until the rest arrives', async () => {
    const { file, ref } = await scratch()
    const full = update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'split' } })
    await fs.writeFile(file, full.slice(0, 20))
    const batches: Array<{ events: unknown[] }> = []
    tails.push(tailAcpLog(ref, noHistory, (events) => batches.push({ events }), { intervalMs: 20 }))
    await until(() => batches.length > 0)
    // A pass can land mid-line while acpd is appending.
    expect(batches[0].events).toEqual([])

    await fs.appendFile(file, full.slice(20) + '\n')
    await until(() => batches.some((b) => b.events.length > 0))
  })

  it('starts over when the record is replaced by a shorter one', async () => {
    const { file, ref } = await scratch()
    await fs.writeFile(file, [
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old life' } }),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'more' } }),
    ].join('\n') + '\n')
    // Rebuild the pane's view (replace on reset, else append), since a pass
    // may see the truncated file empty and report the reset with no events.
    let view: Array<{ content?: Array<{ text?: string }> }> = []
    tails.push(tailAcpLog(ref, noHistory, (events, reset) => {
      const batch = events as typeof view
      view = reset ? batch : [...view, ...batch]
    }, { intervalMs: 20 }))
    await until(() => view.length === 2)

    // Reading on from the old offset would mix two records.
    await fs.writeFile(file, update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'new life' } }) + '\n')
    await until(() => view.length === 1)
    expect(view[0]).toMatchObject({ content: [{ text: 'new life' }] })

    // The old run must not reappear on a later pass.
    await new Promise((r) => setTimeout(r, 100))
    expect(view).toHaveLength(1)
  })

  it('still reports the replacement when it catches the record empty', async () => {
    const { file, ref } = await scratch()
    await fs.writeFile(file, update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old life' } }) + '\n')
    const batches: Array<{ events: unknown[]; reset: boolean }> = []
    tails.push(tailAcpLog(ref, noHistory, (events, reset) => batches.push({ events, reset }), { intervalMs: 20 }))
    await until(() => batches.length > 0)

    await fs.truncate(file, 0)
    await until(() => batches.length > 1)
    expect(batches[1]).toEqual({ events: [], reset: true })

    await fs.appendFile(file, update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'new life' } }) + '\n')
    await until(() => batches.length > 2)
    // An ordinary append, not a second reset.
    expect(batches[2]).toMatchObject({ reset: false })
    expect(batches[2].events).toHaveLength(1)
  })

  it('holds a character split across a pass boundary', async () => {
    // Chunks can split a UTF-8 sequence; decoding each pass separately would
    // insert U+FFFD into JSON that still parses.
    const { file, ref } = await scratch()
    const full = Buffer.from(
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'héllo 😀 世界' } }) + '\n',
      'utf8',
    )
    const at = full.indexOf(Buffer.from('😀', 'utf8')) + 2
    await fs.writeFile(file, full.subarray(0, at))

    const events: Array<{ content?: Array<{ text?: string }> }> = []
    tails.push(tailAcpLog(ref, noHistory, (batch) => events.push(...batch as typeof events), { intervalMs: 20 }))
    await until(() => events.length === 0)
    await new Promise((r) => setTimeout(r, 60))

    await fs.appendFile(file, full.subarray(at))
    await until(() => events.length > 0)
    expect(events[0].content?.[0].text).toBe('héllo 😀 世界')
  })

  it('starts over at a new life, told by its life line, after the history before it', async () => {
    // A restart's replay can regrow the record past the old offset within
    // one pass, so only the life line reveals that acpd started it afresh.
    const { file, ref } = await scratch()
    await fs.writeFile(file, [life('life-1'), text('old')].join('\n') + '\n')
    const lives: Array<string | undefined> = []
    let view: string[] = []
    let page = -1
    tails.push(tailAcpLog(ref, (l) => {
      lives.push(l?.id)
      return Promise.resolve({ firstPage: lives.length - 1, skipReplay: lives.length > 1 })
    }, (batch, reset, p) => {
      view = reset ? texts(batch) : [...view, ...texts(batch)]
      if (reset) page = p
    }, { intervalMs: 20 }))
    await until(() => view.length === 1)

    await fs.writeFile(file, [
      life('life-2'),
      line({ jsonrpc: '2.0', id: 1, method: 'session/load', params: {} }),
      text('old'),
      line({ jsonrpc: '2.0', id: 1, result: {} }),
      text('new'),
    ].join('\n') + '\n')
    await until(() => view.includes('new'))
    // The replay of what the tool's own history holds is not shown again.
    expect(view).toEqual(['new'])
    expect(page).toBe(1)
    expect(lives).toEqual(['life-1', 'life-2'])
  })

  it('flushes what has been appended even while a pass is already running', async () => {
    // The bridge relies on flush() to send a turn-end after the log's last
    // bytes, even when a timed pass is already running.
    const { file, ref } = await scratch()
    await fs.writeFile(file, '')
    const events: unknown[] = []
    const tail = tailAcpLog(ref, noHistory, (batch) => events.push(...batch), { intervalMs: 20 })
    tails.push(tail)
    await until(() => events.length === 0)

    await fs.appendFile(file, update({
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the last words' },
    }) + '\n')
    await tail.flush()
    // Already there when flush resolves.
    expect(events).toHaveLength(1)
  })

  it('follows no record past the cap, whatever size it claims, and says so once', async () => {
    const { file, ref } = await scratch()
    await fs.writeFile(file, update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }) + '\n')
    const growing: Array<{ events: AcpEventInit[]; reset: boolean }> = []
    tails.push(tailAcpLog(ref, noHistory, (events, reset) => growing.push({ events, reset }), { intervalMs: 20 }))
    await until(() => growing.length > 0)

    // A huge sparse file is cheap to create but costly to read.
    const handle = await fs.open(file, 'r+')
    await handle.truncate(MAX_ACP_SCAN_BYTES + 1)
    await handle.close()
    await until(() => growing.length > 1)
    const tooLarge = expect.objectContaining({ type: 'error', message: expect.stringContaining('past the 1 GB a chat pane can show') as string }) as AcpEventInit
    expect(growing[1]).toEqual({ events: [tooLarge], reset: false })

    // A pane attaching now gets the notice as its whole history.
    const fresh: Array<{ events: AcpEventInit[]; reset: boolean }> = []
    tails.push(tailAcpLog(ref, noHistory, (events, reset) => fresh.push({ events, reset }), { intervalMs: 20 }))
    await until(() => fresh.length > 0)
    expect(fresh[0]).toEqual({ events: [tooLarge], reset: true })
    await new Promise((r) => setTimeout(r, 100))
    expect([growing.length, fresh.length]).toEqual([2, 1])
  })

  it('stops reading once closed', async () => {
    const { file, ref } = await scratch()
    await fs.writeFile(file, '')
    const batches: unknown[] = []
    const tail = tailAcpLog(ref, noHistory, (events) => batches.push(events), { intervalMs: 20 })
    await until(() => batches.length > 0)
    tail.close()
    const after = batches.length

    await fs.appendFile(file, update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ignored' } }) + '\n')
    await new Promise((r) => setTimeout(r, 100))
    expect(batches.length).toBe(after)
  })
})

describe('readAcpFirstPrompt', () => {
  it('finds the opening message without a live conversation', async () => {
    // The reconciler labels workspaces from this, so it must read from disk.
    const { file, ref } = await record()
    await fs.writeFile(file, [
      line({ jsonrpc: '2.0', method: '_acpd/life', params: { id: 'life-1' } }),
      line({ jsonrpc: '2.0', id: 'x-1', method: 'initialize', params: {} }),
      prompt('the founding ask'),
      prompt('a later one'),
    ].join('\n') + '\n')

    expect(await readAcpFirstPrompt(ref)).toBe('the founding ask')
  })

  it('labels from an opening message whose images run it past the scan', async () => {
    // Too large to parse, but the text precedes the images on the line.
    const { file, ref } = await record()
    await fs.writeFile(file, [
      life('life-1'),
      line({
        jsonrpc: '2.0',
        id: 'x-2',
        method: 'session/prompt',
        params: {
          sessionId: 'acp-1',
          prompt: [
            { type: 'text', text: 'why is "this" red?' },
            { type: 'image', mimeType: 'image/png', data: 'A'.repeat(200_000) },
          ],
        },
      }),
    ].join('\n') + '\n')

    expect(await readAcpFirstPrompt(ref)).toBe('why is "this" red?')
  })

  it('finds an opening message behind long model-list lines, up to the record cap', async () => {
    // opencode's adapter writes its model list before the first prompt, one
    // line of it longer than a single 64 KiB read. The prompt's check mark
    // is placed across a read boundary, so a decoder that did not span reads
    // would show it as U+FFFD.
    const { file, ref } = await record()
    const models = (n: number, count: number): string => line({
      jsonrpc: '2.0',
      id: `m-${String(n)}`,
      result: { models: { availableModels: Array.from({ length: count }, (_, i) => ({
        modelId: `openrouter/vendor-${String(n)}/model-${String(i)}`,
        name: `Model ${String(i)} ${'é'.repeat(20)}`,
      })) } },
    })
    const head = [life('life-1'), models(1, 900), models(2, 100)].join('\n') + '\n'
    const before = Buffer.byteLength(head + prompt('').split('""')[0] + '"')
    expect(before).toBeGreaterThan(64 * 1024)
    const boundary = Math.ceil((before + 1) / (64 * 1024)) * 64 * 1024
    const text = 'a'.repeat(boundary - 1 - before) + '✓ ship it'
    await fs.writeFile(file, head + [prompt(text), prompt('a later one')].join('\n') + '\n')

    expect(await readAcpFirstPrompt(ref)).toBe(text)

    // A half-written opening message cut after an escaped quote answers
    // nothing, so a later pass retries rather than recording a wrong text.
    const partial = prompt('why is "this" red?')
    await fs.writeFile(file, head + partial.slice(0, partial.indexOf('\\"') + 2))
    expect(await readAcpFirstPrompt(ref)).toBeUndefined()

    // Nothing past the cap is read, as with the other record readers.
    await fs.writeFile(file, head)
    await fs.truncate(file, MAX_ACP_RECORD_BYTES)
    await fs.appendFile(file, '\n' + prompt('too late') + '\n')
    expect(await readAcpFirstPrompt(ref)).toBeUndefined()
  })

  it('answers undefined for a record with no prompt, or none at all', async () => {
    const { file, ref } = await record()
    await fs.writeFile(file, update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'unprompted' },
    }) + '\n')

    expect(await readAcpFirstPrompt(ref)).toBeUndefined()
    expect(await readAcpFirstPrompt((await record()).ref)).toBeUndefined()
  })
})

describe('readAcpTurns', () => {
  // A real claude-sonnet record's order: a prompted turn claude holds open
  // while a background subagent works, an interim wake inside it, then the
  // run claude starts by itself when the subagent finishes.
  const time = (at: number): string => line({ jsonrpc: '2.0', method: '_acpd/time', params: { at } })
  const sdk = (state: string): string => line({
    jsonrpc: '2.0', method: '_claude/sdkMessage',
    params: { sessionId: 's1', message: { type: 'system', subtype: 'session_state_changed', state } },
  })
  const say = (text: string, sessionId = 's1'): string => line({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  })
  const runEnd = (kind: string, runId?: string): string => line({
    jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: {
      sessionUpdate: 'usage_update', used: 1, size: 2,
      _meta: { '_claude/origin': { kind, ...(runId !== undefined ? { producer: 'session-task', runId } : {}) } },
    } },
  })
  const send = (method: string, id: string, messageId: string, text: string): string => line({
    jsonrpc: '2.0', id, method, params: { sessionId: 's1', prompt: [{ type: 'text', text }], _meta: { yaac: { messageId } } },
  })
  const reply = (id: string, result: unknown): string => line({ jsonrpc: '2.0', id, result })
  const handshake = [
    line({ jsonrpc: '2.0', id: 'c-1', method: 'session/new', params: { cwd: '/w', mcpServers: [] } }),
    reply('c-1', { sessionId: 's1' }),
  ]
  const probe = [
    life('l1'), time(1_000), ...handshake,
    send('session/prompt', 'c-2', 'm-1', 'start a subagent that says PONG in a minute'),
    sdk('running'), say('STARTED'), runEnd('human'),
    // A subagent's own session says nothing of the conversation's turns,
    // and neither does a line an adapter printed that is not JSON.
    say('a subagent aside', 's-sub'), 'adapter noise',
    say('The subagent is still working.'), runEnd('task-notification', 'R1'),
    reply('c-2', { stopReason: 'end_turn' }), time(2_000), sdk('idle'),
    time(47_000), sdk('running'), say('The subagent finished and replied PONG.'), runEnd('task-notification', 'R2'), sdk('idle'),
    // Two messages, one reply: the second is steered into the first's turn.
    time(60_000),
    send('session/prompt', 'c-3', 'm-2', 'fix the build'),
    send('_session/steering', 'c-4', 'm-3', 'and the lint'), reply('c-4', { outcome: 'injected' }),
    say('Both fixed.'), reply('c-3', { stopReason: 'max_tokens' }),
  ]
  const turns = [
    { seq: 1, turnId: 'm-1', messageIds: ['m-1'], stopReason: 'end_turn', reply: { text: 'The subagent is still working.', truncated: false }, at: 2_000 },
    { seq: 2, turnId: 'run:R2', messageIds: [], stopReason: 'end_turn', reply: { text: 'The subagent finished and replied PONG.', truncated: false }, at: 47_000 },
    { seq: 3, turnId: 'm-2', messageIds: ['m-2', 'm-3'], stopReason: 'max_tokens', reply: { text: 'Both fixed.', truncated: false }, at: 60_000 },
  ]
  const l1 = { id: 'l1', startedAt: '2026-01-01T00:00:00.000Z' }

  it('finds each finished turn of the life with the ids and reply the webhook reported, numbered and dated by the record', async () => {
    const { file, ref } = await record()
    // A turn still running is not finished, and a reply still being written
    // holds its turn back rather than ending it.
    await fs.writeFile(file, [...probe, send('session/prompt', 'c-5', 'm-4', 'and push'), '{"jsonrpc":"2.0","id":"c-5","res'].join('\n'))
    expect(await readAcpTurns(ref, { limit: 10 })).toEqual({ life: l1, turns, more: false })
    // A record with no time marks lists its turns undated.
    await fs.writeFile(file, probe.filter((l) => !l.includes('_acpd/time')).join('\n') + '\n')
    const undated = await readAcpTurns(ref, { limit: 10 })
    expect(undated !== 'too-large' && undated.turns.map((t) => t.at)).toEqual([undefined, undefined, undefined])
    expect(await readAcpTurns((await record()).ref, { limit: 10 })).toEqual({ turns: [], more: false })
  })

  it('pages on from a turn\'s place in its life, and lists a later life from its first turn', async () => {
    const { file, ref } = await record()
    await fs.writeFile(file, probe.join('\n') + '\n')
    expect(await readAcpTurns(ref, { after: { life: 'l1', seq: 1 }, limit: 10 })).toEqual({ life: l1, turns: turns.slice(1), more: false })
    expect(await readAcpTurns(ref, { after: { life: 'l1', seq: 3 }, limit: 10 })).toEqual({ life: l1, turns: [], more: false })
    expect(await readAcpTurns(ref, { after: { life: 'l1', seq: 1 }, limit: 1 })).toEqual({ life: l1, turns: turns.slice(1, 2), more: true })
    expect(await readAcpTurns(ref, { limit: 2 })).toEqual({ life: l1, turns: turns.slice(0, 2), more: true })
    expect(await readAcpTurns(ref, { after: { life: 'l0', seq: 2 }, limit: 2 })).toEqual({ life: l1, turns: turns.slice(0, 2), more: true })
  })

  // Live, a message the server steers into a run is seen as it is written,
  // before the idle report the agent sent meanwhile, and ends the run's
  // message there; acpd records the steer only as it reads it, after that
  // report. So the record keeps a reply the webhook did not have (the
  // drivers.test.ts counterpart, "loses a run's reply to a steer").
  it('keeps the reply of a run whose end the record shows before a steer', async () => {
    const { file, ref } = await record()
    await fs.writeFile(file, [
      life('l1'), ...handshake,
      sdk('running'), say('PONG'), sdk('idle'),
      send('_session/steering', 'c-2', 'm-1', 'and now?'), reply('c-2', { outcome: 'promptRequired' }),
      send('session/prompt', 'c-3', 'm-1', 'and now?'), say('Done.'), reply('c-3', { stopReason: 'end_turn' }),
    ].join('\n') + '\n')
    const read = await readAcpTurns(ref, { limit: 10 })
    expect(read !== 'too-large' && read.turns.map((t) => [t.turnId, t.messageIds, t.reply?.text])).toEqual([
      [undefined, [], 'PONG'], ['m-1', ['m-1'], 'Done.'],
    ])
  })

  it('reads nothing of a record past the scan cap', async () => {
    const { file, ref } = await record()
    await fs.writeFile(file, probe.join('\n') + '\n')
    // Sparse, so the cap costs no disk.
    const handle = await fs.open(file, 'r+')
    await handle.truncate(MAX_ACP_SCAN_BYTES + 1)
    await handle.close()
    expect(await readAcpTurns(ref, { limit: 10 })).toBe('too-large')
  })
})

/**
 * How a reconnecting server learns the agent is waiting on a permission
 * answer. acpd does not replay asks, so the log is the only record.
 */
describe('readAcpRecovery', () => {
  const write = async (lines: string[]): Promise<AcpRecordRef> => {
    const { file, ref } = await record()
    await fs.writeFile(file, lines.join('\n') + '\n')
    return ref
  }

  it('returns an unanswered ask with the id the agent used, type included', async () => {
    // JSON-RPC matches ids by value and type, so 42 must not become "42".
    const file = await write([life('l1'), prompt('go'), ask(42)])
    expect((await readAcpRecovery(file)).pendingPermissions).toEqual([42])

    const strung = await write([life('l1'), ask('req-9')])
    expect((await readAcpRecovery(strung)).pendingPermissions).toEqual(['req-9'])
  })

  it('answers empty once the ask has been settled, or when there was never one', async () => {
    const settled = await write([life('l1'), ask(1), answer(1, 'allow')])
    expect((await readAcpRecovery(settled)).pendingPermissions).toEqual([])

    const quiet = await write([life('l1'), prompt('go')])
    expect((await readAcpRecovery(quiet)).pendingPermissions).toEqual([])
    expect((await readAcpRecovery((await record()).ref)).pendingPermissions).toEqual([])
  })

  it('forgets asks the agent died holding, which nobody can answer any more', async () => {
    // acpd's exit line ends every pending ask of that run.
    const file = await write([
      life('l1'),
      ask(1),
      line({ jsonrpc: '2.0', method: '_acpd/exit', params: { code: 1, signal: null } }),
    ])
    expect((await readAcpRecovery(file)).pendingPermissions).toEqual([])
  })

  // A connection that went down before its posture call landed leaves the
  // launch for the next one to finish. Only an answered mode change (even a
  // refused one) or a prompt settles it: an effort reply can land after the
  // connection that asked has gone, with the posture call never sent.
  it('flags a launch until its mode change is answered or a prompt sent, whatever effort reply landed', async () => {
    const handshake = [
      life('l1'),
      line({ jsonrpc: '2.0', id: 'h-1', method: 'session/new', params: { cwd: '/w', mcpServers: [] } }),
      line({ jsonrpc: '2.0', id: 'h-1', result: { sessionId: 's1' } }),
    ]
    const effort = [
      line({ jsonrpc: '2.0', id: 'h-2', method: 'session/set_config_option', params: { sessionId: 's1', configId: 'effort', value: 'medium' } }),
      line({ jsonrpc: '2.0', id: 'h-2', result: { configOptions: [] } }),
    ]
    const setMode = line({ jsonrpc: '2.0', id: 'h-3', method: 'session/set_mode', params: { sessionId: 's1', modeId: 'plan' } })
    const unsettled = async (lines: string[]): Promise<boolean | undefined> =>
      (await readAcpRecovery(await write(lines))).launchUnsettled
    expect(await unsettled(handshake)).toBe(true)
    expect(await unsettled([...handshake, ...effort])).toBe(true)
    expect(await unsettled([...handshake, ...effort, setMode])).toBe(true)
    expect(await unsettled([...handshake, ...effort, setMode, line({ jsonrpc: '2.0', id: 'h-3', result: {} })])).toBeUndefined()
    expect(await unsettled([
      ...handshake, setMode, line({ jsonrpc: '2.0', id: 'h-3', error: { code: -32603, message: 'no' } }),
    ])).toBeUndefined()
    expect(await unsettled([...handshake, prompt('go')])).toBeUndefined()
  })

  it('reports every ask of a batch the agent is holding at once', async () => {
    const file = await write([life('l1'), ask(1), ask(2), ask(3), answer(2, 'allow')])
    expect((await readAcpRecovery(file)).pendingPermissions).toEqual([1, 3])
  })
})

/** A compaction as an adapter told `session.compaction` reports it. */
const compaction = (id: string, status: string, more: Record<string, unknown> = {}): string =>
  update({ sessionUpdate: 'compaction_update', compactionId: id, status, ...more })
const text = (t: string): string => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } })
const texts = (events: Array<{ type: string; content?: unknown }>): string[] =>
  events.flatMap((e) => (e.type === 'agent' || e.type === 'user' ? [(e.content as Array<{ text?: string }>).map((c) => c.text).join('')] : []))

describe('readAcpPage', () => {
  it('reads one page of a record, the last by default, each compaction opening one', async () => {
    const { file, ref } = await record()
    await fs.writeFile(file, [
      life('l1'), prompt('first'), text('one'),
      compaction('c1', 'completed'), text('two'),
      compaction('c2', 'completed'), text('three'),
    ].join('\n') + '\n')

    const last = await readAcpPage(ref)
    expect(last.page).toBe(2)
    expect(last.events.map((e) => e.type)).toEqual(['compaction', 'agent'])
    expect(last.events.every((e) => acpPageOf(e.seq) === 2)).toBe(true)
    expect(texts((await readAcpPage(ref, 0)).events)).toEqual(['first', 'one'])
    expect(texts((await readAcpPage(ref, 1)).events)).toEqual(['two'])
    // Past the end is the last page; no record is an empty history.
    expect(await readAcpPage(ref, 9)).toEqual(last)
    expect(await readAcpPage((await record()).ref)).toEqual({ page: 0, events: [] })
  })

  it('follows the history before its life, without the replay of it that history holds', async () => {
    const { file, ref } = await record()
    const load = line({ jsonrpc: '2.0', id: 1, method: 'session/load', params: {} })
    const loaded = line({ jsonrpc: '2.0', id: 1, result: { models: { currentModelId: 'm', availableModels: [{ modelId: 'm' }] } } })
    const replayed = update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'first' } })
    const commands = update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }] })
    await fs.writeFile(file, [life('l2'), load, replayed, text('one'), commands, loaded, text('two')].join('\n') + '\n')

    const after = await readAcpPage(ref, undefined, { firstPage: 3, skipReplay: true })
    expect(after.page).toBe(3)
    expect(after.events.map((e) => [e.type, acpPageOf(e.seq)])).toEqual([['commands', 3], ['models', 3], ['agent', 3]])
    expect(texts(after.events)).toEqual(['two'])
    // A page before the record's own is its last.
    expect(await readAcpPage(ref, 1, { firstPage: 3, skipReplay: true })).toEqual(after)
    // With no history found, the replay is all there is of it.
    expect(texts((await readAcpPage(ref)).events)).toEqual(['first', 'one', 'two'])
    expect(await readAcpLife(ref)).toEqual({ id: 'l2', startedAt: '2026-01-01T00:00:00.000Z' })
  })

  it('ends a page past its size cap at the next message the user sent', async () => {
    const { file, ref } = await record()
    const big = text('x'.repeat(1024 * 1024))
    const filler = Array.from({ length: Math.ceil(PAGE_BYTES / big.length) + 1 }, () => big)
    await fs.writeFile(file, [life('l1'), prompt('first'), ...filler, text('still the first page'), prompt('second')].join('\n') + '\n')

    const last = await readAcpPage(ref)
    expect(last.page).toBe(1)
    expect(texts(last.events)).toEqual(['second'])
    expect(texts((await readAcpPage(ref, 0)).events).at(-1)).toBe('still the first page')
  })
})

describe('activityStarts', () => {
  it('dates a subagent a later life carries on by its start in the history, and one it spawns by its own', async () => {
    const t0 = Date.parse('2026-01-01T00:00:00.000Z')
    const mark = (at: number): string => line({ jsonrpc: '2.0', method: '_acpd/time', params: { at } })
    const spawn = (id: string): string => update({ sessionUpdate: 'subagent_spawned', subagentSessionId: id, name: 'Explore', task: 'look' })
    const history = replayAcpLog([
      life('l1'), spawn('undated'), mark(t0), spawn('sub-1'),
      update({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'b1', name: 'npm run dev', taskType: 'shell', description: '' }),
    ].join('\n'))
    const starts = activityStarts(history)
    expect([...starts.values()]).toEqual([t0, t0])

    // The next life resumes sub-1 under the id the history gave it.
    const { file, ref } = await record()
    await fs.writeFile(file, [life('l2'), mark(t0 + 3_600_000), spawn('sub-1'), spawn('sub-2')].join('\n') + '\n')
    const read = await readAcpPage(ref, undefined, { firstPage: 1, skipReplay: true, starts })
    expect(read.events.flatMap((e) => (e.type === 'subagent' ? [[e.subagent.id, e.subagent.startedAt]] : []))).toEqual([
      ['sub-1', t0], ['sub-2', t0 + 3_600_000],
    ])
  })
})

describe('replayAcpLog', () => {
  it('carries the id the server gave a message, prompted or steered once taken', () => {
    const withId = (method: string, id: string, text: string, messageId: string, meta = {}): string => line({
      jsonrpc: '2.0', id, method, params: { sessionId: 'acp-1', prompt: [{ type: 'text', text }], _meta: { ...meta, yaac: { messageId } } },
    })
    const users = replayAcpLog([
      withId('session/prompt', 'p-1', 'fix the build', 'm-1'),
      withId('_session/steering', 's-1', 'and the lint', 'm-2', { steering: { idleBehavior: 'promptRequired' } }),
      line({ jsonrpc: '2.0', id: 's-1', result: { outcome: 'injected' } }),
      // Not taken: it is shown once, by the prompt it is queued as.
      withId('_session/steering', 's-2', 'then push', 'm-3'),
      line({ jsonrpc: '2.0', id: 's-2', result: { outcome: 'promptRequired' } }),
      withId('session/prompt', 'p-2', 'then push', 'm-3'),
      prompt('a message from before ids'),
    ].join('\n') + '\n').filter((e) => e.type === 'user')
    expect(users.map((e) => (e.type === 'user' ? [e.messageId, e.steered] : []))).toEqual([
      ['m-1', undefined], ['m-2', true], ['m-3', undefined], [undefined, undefined],
    ])
  })

  it('reads a record', () => {
    const events = replayAcpLog([
      line({ jsonrpc: '2.0', method: '_acpd/life', params: { id: 'life-1' } }),
      prompt('do it'),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } }),
    ].join('\n') + '\n')
    expect(events.map((e) => e.type)).toEqual(['user', 'agent'])
  })

  it('starts a page at each compaction, opening it with what still stands', () => {
    const sdk = (message: Record<string, unknown>): string =>
      line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId: 'acp-1', message: { type: 'system', ...message } } })
    const events = replayAcpLog([
      life('l1'),
      prompt('build it'),
      update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }] }),
      update({ sessionUpdate: 'usage_update', used: 900, size: 1000 }),
      sdk({ subtype: 'task_started', task_id: 'b1', tool_use_id: 'toolu_b', description: 'Run tests', is_backgrounded: true, task_type: 'local_bash' }),
      ask(7),
      text('compacting now'),
      compaction('c1', 'in_progress'),
      update({ sessionUpdate: 'compaction_summary_chunk', compactionId: 'c1', content: { type: 'text', text: 'we built ' } }),
      update({ sessionUpdate: 'compaction_summary_chunk', compactionId: 'c1', content: { type: 'text', text: 'it' } }),
      // claude's boundary may follow its compaction's end.
      compaction('c1', 'completed'),
      sdk({ subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 900, post_tokens: 50 } }),
      text('carrying on'),
    ].join('\n') + '\n')

    const page1 = events.filter((e) => acpPageOf(e.seq) === 1)
    // Each summary chunk, the end and the boundary update the compaction.
    expect(page1.map((e) => e.type)).toEqual([
      'compaction', 'commands', 'usage', 'task', 'permission-request', ...Array<string>(4).fill('compaction'), 'agent',
    ])
    expect(page1[0].seq).toBe(ACP_PAGE_SPAN)
    expect(events.filter((e) => e.type === 'compaction').at(-1)).toMatchObject({
      compaction: { id: 'c1', status: 'completed', summary: 'we built it', trigger: 'auto', tokensBefore: 900, tokensAfter: 50 },
    })
    expect(texts(events.filter((e) => acpPageOf(e.seq) === 0))).toEqual(['build it', 'compacting now'])
  })

  it('shows a model switch once the conversation is under way, and not the model a fresh session starts on', () => {
    const options = (current: string): Record<string, unknown> => ({
      configOptions: [{
        id: 'model', type: 'select', currentValue: current,
        options: [{ value: 'default', name: 'Default' }, { value: 'opus', name: 'Opus 5.5' }, { value: 'haiku', name: 'Haiku 5.5' }],
      }],
    })
    const request = (id: number, method: string, params: unknown = {}): string => line({ jsonrpc: '2.0', id, method, params })
    const reply = (id: number, result: unknown): string => line({ jsonrpc: '2.0', id, result })
    const setModel = (id: number, value: string): string => request(id, 'session/set_config_option', { configId: 'model', value })
    const shown = (lines: string[]): string[] => replayAcpLog(lines.join('\n') + '\n').map((e) => {
      if (e.type === 'model-switch') return `switch: ${e.name ?? e.model}`
      return e.type === 'models' ? `models: ${e.current ?? ''}` : e.type
    })

    // Set to its launch model before the opening prompt, then switched by
    // the user; a later report of the same model is no switch.
    expect(shown([
      life('l1'),
      request(1, 'session/new'), reply(1, { sessionId: 's1', ...options('default') }),
      setModel(2, 'haiku'), reply(2, options('haiku')),
      prompt('hi'),
      setModel(3, 'opus'), reply(3, options('opus')),
      update({ sessionUpdate: 'config_option_update', ...options('opus') }),
    ])).toEqual(['models: default', 'models: haiku', 'user', 'models: opus', 'switch: Opus 5.5', 'models: opus'])

    // A loaded session is already under way. A report naming a model but
    // listing none, as a translated history writes one, switches without
    // replacing the composer's list.
    expect(shown([
      life('l2'),
      request(1, 'session/load', { sessionId: 's1' }), reply(1, options('opus')),
      setModel(2, 'haiku'), reply(2, options('haiku')),
      reply(3, { configOptions: [{ id: 'model', currentValue: 'opus' }] }),
    ])).toEqual(['models: opus', 'models: haiku', 'switch: Haiku 5.5', 'switch: opus'])
  })

  it('reads a compaction an adapter reported as a tool call, as records before session.compaction hold', () => {
    const events = replayAcpLog([
      prompt('/compact'),
      update({ sessionUpdate: 'tool_call', toolCallId: 'k1', title: 'Compact conversation', kind: 'think', status: 'in_progress', _meta: { claudeCode: { toolName: 'compact' } } }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'k1', status: 'completed', rawOutput: { trigger: 'manual', preTokens: 800, postTokens: 40 } }),
      text('done'),
    ].join('\n') + '\n')
    expect(events.map((e) => [e.type, acpPageOf(e.seq)])).toEqual([['user', 0], ['compaction', 1], ['compaction', 1], ['agent', 1]])
    expect(events[2]).toMatchObject({ compaction: { id: 'k1', status: 'completed', trigger: 'manual', tokensBefore: 800, tokensAfter: 40 } })
  })

  it('shows a /compact the agent answered without reporting a compaction as one', () => {
    // opencode's adapter reports none; claude's reports its own.
    const compact = line({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { prompt: [{ type: 'text', text: '/compact' }] } })
    const answered = line({ jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } })
    const unreported = replayAcpLog([life('l1'), prompt('hi'), compact, answered, text('next')].join('\n') + '\n')
    expect(unreported.map((e) => [e.type, acpPageOf(e.seq)])).toEqual([['user', 0], ['user', 0], ['compaction', 1], ['agent', 1]])
    expect(unreported[2]).toMatchObject({ compaction: { status: 'completed', trigger: 'manual' } })

    const reported = replayAcpLog([life('l1'), prompt('hi'), compact, compaction('c1', 'completed'), answered].join('\n') + '\n')
    expect(reported.filter((e) => e.type === 'compaction')).toHaveLength(1)
  })

  it('marks each run an adapter reports starting, so a self-started reply stands apart', () => {
    const state = (s: string): string => line({
      jsonrpc: '2.0',
      method: '_claude/sdkMessage',
      params: { sessionId: 'acp-1', message: { type: 'system', subtype: 'session_state_changed', state: s } },
    })
    const text = (t: string): string => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } })
    const events = replayAcpLog([
      prompt('run it in the background'),
      state('running'), text('started'), state('idle'),
      // The background task finishing wakes the agent with no prompt.
      state('running'), text('finished'), state('idle'),
    ].join('\n') + '\n')
    expect(events.map((e) => e.type)).toEqual(['user', 'agent-turn', 'agent', 'agent-turn', 'agent'])
  })

  it('names what woke the agent into a run it started itself', () => {
    // As claude-agent-acp 0.97.0 sends them: a finished task's notification
    // comes after a run's result, just before the run it starts; a monitor's
    // event comes with nothing before the run, whose result names a task
    // notification as its origin. While a background subagent works, claude
    // stays running and holds the prompt open between runs.
    const sdk = (message: Record<string, unknown>): string =>
      line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId: 'acp-1', message: { type: 'system', ...message } } })
    const state = (s: string): string => sdk({ subtype: 'session_state_changed', state: s })
    const result = (kind: string): string => update({ sessionUpdate: 'usage_update', used: 1, size: 2, _meta: { '_claude/origin': { kind } } })
    const started = (taskId: string, toolUseId: string, description: string, type = 'local_bash', more = {}): string => sdk({
      subtype: 'task_started', task_id: taskId, tool_use_id: toolUseId, description, is_backgrounded: true, task_type: type, ...more,
    })
    const text = (t: string): string => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } })
    const done = (taskId: string): string => sdk({ subtype: 'task_notification', task_id: taskId, status: 'completed' })
    const steer = (id: string, t: string): string[] => [
      line({ jsonrpc: '2.0', id, method: '_session/steering', params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: t }] } }),
      line({ jsonrpc: '2.0', id, result: { outcome: 'injected' } }),
    ]
    const events = replayAcpLog([
      prompt('start the background work'),
      state('running'),
      update({ sessionUpdate: 'tool_call', toolCallId: 'toolu_mon', title: 'Monitor', kind: 'other', status: 'pending', _meta: { claudeCode: { toolName: 'Monitor' } } }),
      started('b1', 'toolu_bash', 'Run tests'),
      started('m1', 'toolu_mon', 'deploy events'),
      started('a1', 'toolu_agent', 'count files', 'local_agent'),
      // A watch the agent did not ask for is never credited.
      sdk({ subtype: 'task_started', task_id: 'ws1', description: 'artifact updates', task_type: 'monitor_ws', ambient: true }),
      // The subagent's own task tells the subagent, not the agent.
      started('s1', 'toolu_sub_bash', 'sleep', 'local_bash', { owned_by_subagent: true }),
      // A notification mid-run joins the run and wakes nothing.
      done('f1'),
      text('Launched.'), result('human'),
      done('s1'), done('a1'), text('The subagent reported.'), result('task-notification'),
      // Still running: the monitor's event starts the next run with nothing
      // before it.
      text('Deploy finished.'), result('task-notification'), state('idle'),
      // Two finishing together wake one run.
      done('b1'), done('a1'), state('running'), result('task-notification'), state('idle'),
      // Nothing before a run: the running monitor's event woke it.
      state('running'), result('task-notification'), state('idle'),
      // An ambient watch's news is not the agent's, and is not a monitor's.
      done('ws1'), state('running'), result('task-notification'), state('idle'),
      // A notification the prompt's run took in wakes nothing.
      done('b1'), prompt('thanks'), state('running'), result('human'), state('idle'),
      // A steer aborts the cycle it interrupts, which sends a result of its
      // own; the steered reply goes on in the same run. This one interrupted
      // a command, which claude moved to the background; it finishes
      // mid-run and wakes nothing.
      prompt('count'), state('running'), text('1, 2'),
      ...steer('s-1', 'and 3'),
      started('b3', 'toolu_sleep', 'sleep 300', 'local_bash', { is_backgrounded: false }),
      sdk({ subtype: 'task_updated', task_id: 'b3', patch: { is_backgrounded: true } }),
      result('human'), text('3'), done('b3'), text('Still counting.'),
      // A steer that aborts nothing: output follows it, so the next result
      // ends the run.
      ...steer('s-2', 'and 4'),
      started('b4', 'toolu_build', 'Build'),
      text('4'), result('human'),
      // Held open by the build, whose notification wakes the next run.
      done('b4'), text('Built.'), result('task-notification'), state('idle'),
    ].join('\n') + '\n')
    const said = (e: { content: Array<{ type: string; text?: string }> }): string => e.content.map((c) => c.text ?? '').join('')
    expect(events.flatMap((e): Array<string | AcpWake[]> => (e.type === 'agent-turn' ? [e.type] : e.type === 'woken' ? [e.causes]
      : e.type === 'agent' ? [said(e)] : e.type === 'user' ? [`> ${said(e)}${e.steered === true ? ' (steered)' : ''}`] : [])))
      .toEqual([
        '> start the background work',
        'agent-turn', 'Launched.',
        'agent-turn', 'The subagent reported.', [{ kind: 'subagent', id: 'toolu_agent', name: 'count files' }],
        'agent-turn', 'Deploy finished.', [{ kind: 'monitor', id: 'm1', name: 'deploy events' }],
        'agent-turn', [{ kind: 'task', id: 'b1', name: 'Run tests' }, { kind: 'subagent', id: 'toolu_agent', name: 'count files' }],
        'agent-turn', [{ kind: 'monitor', id: 'm1', name: 'deploy events' }],
        'agent-turn',
        '> thanks', 'agent-turn',
        '> count', 'agent-turn', '1, 2', '> and 3 (steered)', '3', 'Still counting.', '> and 4 (steered)', '4',
        'agent-turn', 'Built.', [{ kind: 'task', id: 'b4', name: 'Build' }],
      ])
    // Credited at the run's result, once its origin says a notification
    // started it.
    const credited = events.findIndex((e) => e.type === 'woken')
    expect(events[credited - 1]).toMatchObject({ type: 'agent', content: [{ text: 'The subagent reported.' }] })
  })

  it('starts a run where claude\'s own session/load replay goes from one message straight to another', () => {
    // As claude-agent-acp 0.97.0 replays history itself: no state reports
    // or results, and no notification before a run one woke. Each message's
    // chunks carry its id.
    const said = (id: string, t: string, kind = 'agent_message_chunk'): string =>
      update({ sessionUpdate: kind, content: { type: 'text', text: t }, messageId: id })
    const call = (id: string, rawInput: Record<string, unknown>): string => update({
      sessionUpdate: 'tool_call', toolCallId: id, title: 'npm test', kind: 'execute', status: 'pending', rawInput,
      _meta: { claudeCode: { toolName: 'Bash' } },
    })
    const done = (id: string, rawOutput: string): string => update({
      sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput,
      content: [{ type: 'content', content: { type: 'text', text: rawOutput } }],
    })
    const replay = (adapter: string | undefined, history: string[], after: string[] = []): string[] => replayAcpLog([
      ...(adapter === undefined ? [] : [
        line({ jsonrpc: '2.0', id: 'i-1', method: 'initialize', params: { protocolVersion: 1 } }),
        line({ jsonrpc: '2.0', id: 'i-1', result: { protocolVersion: 1, agentInfo: { name: adapter } } }),
      ]),
      line({ jsonrpc: '2.0', id: 'l-1', method: 'session/load', params: { sessionId: 'acp-1' } }),
      update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'run the tests' } }),
      ...history,
      line({ jsonrpc: '2.0', id: 'l-1', result: {} }),
      ...after,
    ].join('\n') + '\n').flatMap((e) => (e.type === 'agent-turn' || e.type === 'woken' ? [e.type]
      : e.type === 'agent' || e.type === 'thought' ? [`${e.type}: ${e.content.map((c) => (c.type === 'text' ? c.text : '')).join('')}`] : []))

    expect(replay(ACP_ADAPTERS.claude.package, [
      said('m1', 'Running '), said('m1', 'them.'),
      call('toolu_bash', { command: 'npm test', run_in_background: true }),
      done('toolu_bash', 'Command running in background with ID: b1. Output is being written to: /t/tasks/b1.output.'),
      said('m2', 'Started.'),
      // A monitor's event woke these runs, with nothing left between them.
      said('m3', 'A deploy finished.'),
      said('m4', 'Another one?', 'agent_thought_chunk'), said('m4', 'A second deploy.'),
      // A notification the replay kept starts its run itself.
      update({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_bash</tool-use-id>\n<status>completed</status>\n</task-notification>' },
      }),
      said('m5', 'Tests passed.'),
    ], [
      // Live, the adapter's state reports and results mark runs instead.
      said('m6', 'Live.'), said('m7', 'Still live.'),
    ])).toEqual([
      'agent: Running ', 'agent: them.', 'agent: Started.',
      'agent-turn', 'agent: A deploy finished.',
      'agent-turn', 'thought: Another one?', 'agent: A second deploy.',
      'agent-turn', 'woken', 'agent: Tests passed.',
      'agent: Live.', 'agent: Still live.',
    ])
    // The replay yaac rebuilds from claude's transcript holds no
    // `initialize`. A `TaskGet` shows nothing in it, so one between two
    // messages leaves them straight after each other in the same run.
    expect(replay(undefined, [said('m1', 'Checking task 3.'), said('m2', 'Only the docs are left.')]))
      .toEqual(['agent: Checking task 3.', 'agent: Only the docs are left.'])
    // opencode gives a message's reasoning an id of its own.
    expect(replay(ACP_ADAPTERS.opencode.package, [
      said('msg_A:reasoning:0', 'Plan it.', 'agent_thought_chunk'), said('msg_A', 'Planned.'),
    ])).toEqual(['thought: Plan it.', 'agent: Planned.'])
  })

  it('rebuilds subagents and tasks from a session/load replay, and what each woke', () => {
    // As `claudeTranscriptAsAcp` replays history through claude-agent-acp
    // 0.97.0: no state reports or task messages, only the launching calls,
    // and each notification a user message of markup. A monitor's event
    // names no call.
    const call = (id: string, toolName: string, title: string, rawInput: Record<string, unknown>): string => update({
      sessionUpdate: 'tool_call', toolCallId: id, title, kind: 'other', status: 'pending', rawInput, _meta: { claudeCode: { toolName } },
    })
    const result = (id: string, rawOutput: string | Array<{ type: 'text'; text: string }>): string => update({
      sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput,
      content: (typeof rawOutput === 'string' ? [{ type: 'text', text: rawOutput }] : rawOutput).map((c) => ({ type: 'content', content: c })),
    })
    const user = (t: string): string => update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: t } })
    const markup = (fields: Record<string, string>): string =>
      `<task-notification>\n${Object.entries(fields).map(([k, v]) => `<${k}>${v}</${k}>`).join('\n')}\n</task-notification>`
    const notified = (fields: Record<string, string>): string => user(markup(fields))
    // A user message as conversation `acp-1` replays it; its task outputs
    // are in its own tasks dir.
    const own = (t: string): string => line({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: 'acp-1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: t } } },
    })
    // What a user may write that only looks like a notification: the bare
    // tag, a whole block with a question after it, one for a task this
    // replay never launched, and one from another conversation.
    const quoted = [
      '<task-notification> showed up in my terminal, what is it?',
      `${markup({ 'task-id': 'b1', 'tool-use-id': 'toolu_bash', status: 'failed', summary: 'pasted' })}\nwhy did this happen?`,
      markup({ 'task-id': 'zzz', status: 'completed', summary: 'unknown' }),
      markup({ 'task-id': 'a8', 'output-file': '/t/acp-2/tasks/a8.output', status: 'completed', summary: 'Agent "elsewhere" finished' }),
    ]
    const text = (t: string): string => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } })
    const events = replayAcpLog([
      line({ jsonrpc: '2.0', id: 'l-1', method: 'session/load', params: { sessionId: 'acp-1' } }),
      user('start the work'),
      call('toolu_fg', 'Agent', 'quick look', { prompt: 'look around', subagent_type: 'fork' }),
      result('toolu_fg', [{ type: 'text', text: '[Subagent hand-back] The report follows:\n  all clear\n  twice\nagentId: a0 (…)' }]),
      call('toolu_agent', 'Agent', 'count files', { prompt: 'count them', run_in_background: true }),
      result('toolu_agent', [{ type: 'text', text: 'Async agent launched successfully.\nagentId: a1 (internal ID)' }]),
      call('toolu_bash', 'Bash', 'npm test', { command: 'npm test', run_in_background: true }),
      result('toolu_bash', 'Command running in background with ID: b1. Output is being written to: /t/tasks/b1.output. You will be notified when it completes.'),
      call('toolu_mon', 'Monitor', 'tail deploy.log', { command: 'tail deploy.log', description: 'deploy events' }),
      result('toolu_mon', 'Monitor started (task m1, expires in 30s)'),
      call('toolu_sleep', 'Bash', 'sleep 300', { command: 'sleep 300' }),
      result('toolu_sleep', 'Command did not complete within its 120s timeout and was moved to the background (ID: b2). Output is being written to: /t/tasks/b2.output. You will be notified when it completes.'),
      text('Launched.'),
      notified({ 'task-id': 'b1', 'tool-use-id': 'toolu_bash', status: 'completed', summary: 'tests passed' }),
      notified({ 'task-id': 'a1', 'tool-use-id': 'toolu_agent', status: 'completed', result: '11 files' }),
      // A subagent that notifies again names itself by its agent id alone.
      notified({ 'task-id': 'a1', status: 'completed', result: '12 files' }),
      text('Both finished.'),
      notified({ 'task-id': 'm1', summary: 'Monitor event', event: 'deployed' }),
      text('The deploy logged.'),
      // A subagent's own background work, which the replay never saw start.
      own(markup({ 'task-id': 'a9', 'tool-use-id': 'toolu_child', 'output-file': '/t/acp-1/tasks/a9.output', status: 'completed', summary: 'Agent "dig deeper" finished' })),
      text('The subagent reported.'),
      ...quoted.map(own),
      // The load's reply ends the replay; what is still running died with
      // the agent life before.
      line({ jsonrpc: '2.0', id: 'l-1', result: {} }),
    ].join('\n') + '\n')
    expect(events.filter((e) => e.type === 'agent-turn' || e.type === 'woken').map((e) => (e.type === 'woken' ? e.causes : e.type)))
      .toEqual([
        'agent-turn',
        [{ kind: 'task', id: 'b1', name: 'npm test' }],
        [{ kind: 'task', id: 'b1', name: 'npm test' }, { kind: 'subagent', id: 'toolu_agent', name: 'count files' }],
        [
          { kind: 'task', id: 'b1', name: 'npm test' }, { kind: 'subagent', id: 'toolu_agent', name: 'count files' },
          { kind: 'subagent', id: 'toolu_agent', name: 'count files' },
        ],
        'agent-turn',
        [{ kind: 'monitor', id: 'm1', name: 'deploy events' }],
        'agent-turn',
        [{ kind: 'subagent', name: 'dig deeper' }],
      ])
    // Those stay the user's messages, whole, and move nothing.
    expect(events.flatMap((e) => (e.type === 'user' ? [e.content.map((c) => (c.type === 'text' ? c.text : '')).join('')] : [])))
      .toEqual(['start the work', ...quoted])
    const latest = <T extends { id: string }>(items: T[]): Map<string, T> => new Map(items.map((x) => [x.id, x]))
    const subagents = latest(events.flatMap((e) => (e.type === 'subagent' ? [e.subagent] : [])))
    const tasks = latest(events.flatMap((e) => (e.type === 'task' ? [e.task] : [])))
    expect([...subagents.values()]).toEqual([
      { id: 'toolu_fg', name: 'quick look', task: 'look around', fork: true, state: 'completed', summary: 'all clear\ntwice' },
      { id: 'toolu_agent', name: 'count files', task: 'count them', state: 'completed', summary: '12 files' },
    ])
    expect([...tasks.values()]).toEqual([
      expect.objectContaining({ id: 'b1', kind: 'shell', state: 'completed', toolCallId: 'toolu_bash', outputFile: '/t/tasks/b1.output' }),
      expect.objectContaining({ id: 'm1', name: 'deploy events', kind: 'monitor', state: 'stopped', toolCallId: 'toolu_mon' }),
      expect.objectContaining({ id: 'b2', name: 'sleep 300', kind: 'shell', state: 'stopped', outputFile: '/t/tasks/b2.output' }),
    ])
    // With no reply, as a tui transcript replays, nothing settles what is
    // left running, so what ended must show from the replay itself: a task
    // TaskStop stopped (which sends no notification), a monitor's expiry,
    // and the tasks a previous session left unfinished, named in one block.
    // What a model wrote moves nothing: a `<task-id>` quoted in a result,
    // and an `agentId:` line quoted ahead of the one the adapter appends.
    const launched = (id: string, taskId: string): string[] => [
      call(id, 'Bash', id, { command: id, run_in_background: true }),
      result(id, `Command running in background with ID: ${taskId}. Output is being written to: /t/tasks/${taskId}.output.`),
    ]
    const unreplied = replayAcpLog([
      line({ jsonrpc: '2.0', id: 'l-1', method: 'session/load', params: { sessionId: 'acp-1' } }),
      ...launched('toolu_dev', 'b3'),
      ...launched('toolu_lint', 'b4'),
      ...launched('toolu_unit', 'b5'),
      ...launched('toolu_watch', 'b6'),
      ...launched('toolu_build', 'b7'),
      call('toolu_fg', 'Agent', 'quick look', { prompt: 'look around' }),
      result('toolu_fg', '[Subagent hand-back] The report follows:\n  all clear\nagentId: a7 (quoted)\nagentId: a0 (…)'),
      notified({ 'task-id': 'b7', status: 'completed', summary: 'built', result: 'I checked <task-id>b6</task-id>, it is fine' }),
      notified({ 'task-id': 'a7', status: 'failed', summary: 'quoted' }),
      call('toolu_mon', 'Monitor', 'tail deploy.log', { command: 'tail deploy.log', description: 'deploy events' }),
      result('toolu_mon', 'Monitor started (task m1, expires in 30s)'),
      call('toolu_stop', 'TaskStop', 'TaskStop', { task_id: 'b3' }),
      result('toolu_stop', '{"message":"Successfully stopped task: b3 (npm run dev)","task_id":"b3"}'),
      notified({ 'task-id': 'm1', summary: 'Monitor event: "deploy events"', event: '[Monitor expired after 30m with no events delivered.]' }),
      user('<task-notification>\n<task-id>b4</task-id>\n<task-id>b5</task-id>\n<task-id>__orphan_summary__:shell</task-id>\n'
        + '<status>stopped</status>\n<summary>2 background shell command tasks didn\'t finish.</summary>\n</task-notification>'),
    ].join('\n') + '\n')
    expect([...latest(unreplied.flatMap((e) => (e.type === 'task' ? [e.task] : []))).values()].map((t) => [t.id, t.state]))
      .toEqual([['b3', 'stopped'], ['b4', 'stopped'], ['b5', 'stopped'], ['b6', 'running'], ['b7', 'completed'], ['m1', 'stopped']])
    expect([...latest(unreplied.flatMap((e) => (e.type === 'subagent' ? [e.subagent] : []))).values()].map((a) => [a.id, a.state]))
      .toEqual([['toolu_fg', 'completed']])
  })

  it('rebuilds nothing outside a replay, so a live notification-shaped message stays a message', () => {
    const block = '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_bash</tool-use-id>\n<status>completed</status>\n</task-notification>'
    const events = replayAcpLog([
      update({
        sessionUpdate: 'tool_call', toolCallId: 'toolu_bash', title: 'npm test', kind: 'execute', status: 'completed',
        rawInput: { command: 'npm test', run_in_background: true }, rawOutput: 'Command running in background with ID: b1.',
        _meta: { claudeCode: { toolName: 'Bash' } },
      }),
      update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: block } }),
    ].join('\n') + '\n')
    expect(events.map((e) => e.type)).toEqual(['tool', 'user'])
  })

  it('replays a message\'s images with its words, inline or stored beside the record', () => {
    // User turns exist only as `session/prompt` lines, images included. acpd
    // stores a large image apart and records its hash in place of the data.
    const hash = 'ab'.repeat(32)
    const raw = (line({
      jsonrpc: '2.0',
      id: 'abc-1',
      method: 'session/prompt',
      params: {
        sessionId: 'acp-1',
        prompt: [
          { type: 'text', text: 'what is this?' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          { type: 'image', mimeType: 'image/png', data: `yaac-image:${hash}` },
        ],
      },
    }) + '\n')

    expect(replayAcpLog(raw)).toMatchObject([{
      type: 'user',
      content: [
        { type: 'text', text: 'what is this?' },
        { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        { type: 'image', mimeType: 'image/png', hash },
      ],
    }])
  })

  it('replays a tool result\'s images, from `content` or, where an adapter sends them only there, `rawOutput`, once each', () => {
    const png = (hash: string): unknown => ({ type: 'image', mimeType: 'image/png', data: `yaac-image:${hash}` })
    const done = (toolCallId: string, rest: object): string =>
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', ...rest })
    const calls = replayAcpLog([
      // claude and opencode: an image content entry after the text. claude
      // repeats it in `rawOutput` as an Anthropic block. An SVG, which a pane
      // would draw at whatever cost it asks, is dropped.
      done('claude', {
        content: [
          { type: 'content', content: { type: 'text', text: 'Took the screenshot' } },
          { type: 'content', content: png('a'.repeat(64)) },
          { type: 'content', content: { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' } },
        ],
        rawOutput: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: `yaac-image:${'a'.repeat(64)}` } }],
      }),
      // An image in both `content` and an MCP-style `rawOutput` shows once.
      done('both', {
        content: [{ type: 'content', content: png('d'.repeat(64)) }],
        rawOutput: { content: [png('d'.repeat(64))] },
      }),
      // pi: text in `content`, the whole pi result in `rawOutput`.
      done('pi', {
        content: [{ type: 'content', content: { type: 'text', text: 'Read image file [image/png]' } }],
        rawOutput: { content: [{ type: 'text', text: 'Read image file [image/png]' }, png('b'.repeat(64))] },
      }),
      // codex's MCP calls: no `content`, the MCP result in `rawOutput`.
      done('codex', { rawOutput: { result: { content: [png('c'.repeat(64))], structuredContent: null }, error: null } }),
    ].join('\n')).flatMap((e) => (e.type === 'tool' ? [e.call] : []))

    expect(calls.map((c) => c.content)).toEqual([
      [{ type: 'text', text: 'Took the screenshot' }, { type: 'image', mimeType: 'image/png', hash: 'a'.repeat(64) }],
      [{ type: 'image', mimeType: 'image/png', hash: 'd'.repeat(64) }],
      [{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image', mimeType: 'image/png', hash: 'b'.repeat(64) }],
      [{ type: 'image', mimeType: 'image/png', hash: 'c'.repeat(64) }],
    ])
  })

  it('reconstructs user turns from the client\'s own prompts', () => {
    // The agent echoes user messages only on `session/load`, so live turns
    // come from these request lines.
    const events = replayAcpLog([
      prompt('first ask'),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } }),
      prompt('second ask'),
    ].join('\n'))

    expect(events.map((e) => e.type)).toEqual(['user', 'agent', 'user'])
    expect(events[0]).toMatchObject({ content: [{ type: 'text', text: 'first ask' }] })
    expect(events[2]).toMatchObject({ content: [{ type: 'text', text: 'second ask' }] })
  })

  it('dates each message by the record\'s last time mark, a replay only by marks older than it, and each subagent and task by its first', () => {
    const t0 = Date.parse('2026-01-01T00:00:00.000Z')
    const mark = (at: number): string => line({ jsonrpc: '2.0', method: '_acpd/time', params: { at } })
    const echoed = (text: string): string => update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } })
    const load = line({ jsonrpc: '2.0', id: 'load-1', method: 'session/load', params: {} })
    const dated = (raw: string[]): Array<[string, number | undefined]> => replayAcpLog(raw.join('\n')).flatMap((e) => (
      e.type === 'user' ? [[e.content.map((c) => (c.type === 'text' ? c.text : '')).join(''), e.at]] : []
    ))

    // acpd's marks during a live replay say only when it was replayed.
    expect(dated([
      life('life-1'), mark(t0), prompt('at start'),
      load, mark(t0 + 1000), echoed('replayed'), line({ jsonrpc: '2.0', id: 'load-1', result: {} }),
      prompt('after the replay'), mark(t0 + 60_000), prompt('a minute on'),
    ])).toEqual([
      ['at start', t0], ['replayed', undefined], ['after the replay', t0 + 1000], ['a minute on', t0 + 60_000],
    ])
    // A record with no marks is undated, though its life line says when it began.
    expect(dated([life('life-1'), prompt('first'), prompt('an hour later')])).toEqual([
      ['first', undefined], ['an hour later', undefined],
    ])
    // A history built from the tool's own carries marks from when it happened.
    expect(dated([load, echoed('undated'), mark(t0), echoed('from history')])).toEqual([
      ['undated', undefined], ['from history', t0],
    ])

    // A subagent or task keeps its first event's time through every later
    // one, including the copy a compaction's page opens with.
    const spawned = replayAcpLog([
      life('life-1'),
      update({ sessionUpdate: 'subagent_spawned', subagentSessionId: 'undated', name: 'Explore', task: 'look' }),
      mark(t0),
      update({ sessionUpdate: 'subagent_spawned', subagentSessionId: 'sub-1', name: 'Explore', task: 'look' }),
      update({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'b1', name: 'npm run dev', taskType: 'shell', description: '' }),
      mark(t0 + 60_000),
      update({ sessionUpdate: 'subagent_state_update', subagentSessionId: 'undated', state: 'completed' }),
      update({ sessionUpdate: 'subagent_state_update', subagentSessionId: 'sub-1', state: 'completed' }),
      compaction('c1', 'completed'),
    ].join('\n'))
    expect(spawned.flatMap((e) => (
      e.type === 'subagent' ? [[e.subagent.id, e.subagent.startedAt]] : e.type === 'task' ? [[e.task.id, e.task.startedAt]] : []
    ))).toEqual([
      ['undated', undefined], ['sub-1', t0], ['b1', t0], ['undated', undefined], ['sub-1', t0], ['b1', t0],
    ])
    expect(acpPageOf(spawned.at(-1)!.seq)).toBe(1)
  })

  it('gives each subagent its own thread and follows subagents and tasks to their latest state', () => {
    // Shapes as claude's adapter sends them once yaac opts into its AIR
    // extension: a subagent's updates arrive under its own session id.
    const under = (sessionId: string, u: unknown): string =>
      line({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
    const events = replayAcpLog([
      prompt('look around'),
      under('acp-1', {
        sessionUpdate: 'subagent_spawned', subagentSessionId: 'sub-1', name: 'Explore', task: 'find the router',
      }),
      under('sub-1', { sessionUpdate: 'tool_call', toolCallId: 's1', title: 'grep router', kind: 'search', status: 'pending' }),
      under('sub-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'found it' } }),
      // codex-acp reports a subagent's model on its session. The models the
      // pane offers are the main session's, so this shows nothing.
      under('sub-1', {
        sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'model', type: 'select', currentValue: 'gpt-5.2-mini', options: [{ value: 'gpt-5.2-mini', name: 'Mini' }] }],
      }),
      line({
        jsonrpc: '2.0',
        id: 9,
        method: 'session/request_permission',
        params: { sessionId: 'sub-1', toolCall: { toolCallId: 's2', title: 'rm x' }, options: [] },
      }),
      // The adapter hides the Agent call that spawned the subagent, but still
      // sends it a bare update.
      under('acp-1', { sessionUpdate: 'tool_call_update', toolCallId: 'toolu_hidden' }),
      under('acp-1', { sessionUpdate: 'subagent_state_update', subagentSessionId: 'sub-1', state: 'completed' }),
      under('acp-1', {
        sessionUpdate: 'async_task_spawned', asyncTaskId: 'b1', name: 'npm run dev', taskType: 'shell',
        description: 'npm run dev', toolCallId: 't9', canStop: true,
      }),
      under('acp-1', { sessionUpdate: 'async_task_progress', asyncTaskId: 'b1', outputFilePath: '/tmp/c/tasks/b1.output' }),
      under('acp-1', { sessionUpdate: 'async_task_state_update', asyncTaskId: 'b1', state: 'stopped' }),
      // An update for a task never announced has nothing to merge onto.
      under('acp-1', { sessionUpdate: 'async_task_state_update', asyncTaskId: 'ghost', state: 'failed' }),
      under('acp-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }),
    ].join('\n'))

    expect(events.map((e) => [e.type, 'thread' in e ? e.thread : undefined])).toEqual([
      ['user', undefined],
      ['subagent', undefined],
      ['tool', 'sub-1'],
      ['agent', 'sub-1'],
      ['permission-request', 'sub-1'],
      ['subagent', undefined],
      ['task', undefined],
      ['task', undefined],
      ['task', undefined],
      ['agent', undefined],
    ])
    expect(events[5]).toMatchObject({
      subagent: { id: 'sub-1', name: 'Explore', task: 'find the router', state: 'completed' },
    })
    expect(events[8]).toMatchObject({
      task: {
        id: 'b1', name: 'npm run dev', kind: 'shell', state: 'stopped', toolCallId: 't9',
        outputFile: '/tmp/c/tasks/b1.output',
      },
    })
  })

  it('gives an opencode subagent its own thread from opencode\'s child-session notifications', () => {
    // Shapes as opencode 2 sends them once yaac opts in.
    const child = (params: Record<string, unknown>): string => line({
      jsonrpc: '2.0',
      method: 'opencode/session/child_update',
      params: { rootSessionId: 'ses_root', childSessionId: 'ses_kid', parentSessionId: 'ses_root', depth: 1, title: 'list files', ...params },
    })
    const events = replayAcpLog([
      child({ type: 'status', status: 'created' }),
      child({ type: 'status', status: 'running' }),
      // An appended record's next life loads the session; only what a claude
      // replay rebuilt is settled at the reply.
      line({ jsonrpc: '2.0', id: 'l-1', method: 'session/load', params: { sessionId: 'ses_root' } }),
      line({ jsonrpc: '2.0', id: 'l-1', result: {} }),
      child({
        type: 'update',
        update: { sessionUpdate: 'tool_call', toolCallId: 'ses_kid:call_2', title: 'list files: shell', kind: 'execute', status: 'pending' },
      }),
      child({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'two files' } } }),
      child({ type: 'status', status: 'interrupted' }),
    ].join('\n'))

    expect(events.map((e) => [e.type, 'thread' in e ? e.thread : undefined])).toEqual([
      ['subagent', undefined],
      ['tool', 'ses_kid'],
      ['agent', 'ses_kid'],
      ['subagent', undefined],
    ])
    expect(events[0]).toMatchObject({ subagent: { id: 'ses_kid', name: 'list files', state: 'running' } })
    expect(events[3]).toMatchObject({ subagent: { id: 'ses_kid', state: 'cancelled' } })
  })

  it('projects a command\'s streamed terminal output as deltas, so a replay grows with the output, not its square', () => {
    // codex streams a command's output, a background shell's included, as
    // `terminal_output_delta` chunks on its call.
    const delta = (data: string): string => update({
      sessionUpdate: 'tool_call_update', toolCallId: 'exec-1', _meta: { terminal_output_delta: { data, terminal_id: 'exec-1' } },
    })
    const record = (chunks: number): string => [
      // The terminal content names a terminal yaac never created, so it adds nothing.
      update({
        sessionUpdate: 'tool_call', toolCallId: 'exec-1', title: 'tick', kind: 'execute', status: 'in_progress',
        content: [{ type: 'terminal', terminalId: 'exec-1' }],
      }),
      ...Array.from({ length: chunks }, (_, i) => delta(`# tick ${String(i)}\n`)),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'exec-1', status: 'completed' }),
    ].join('\n')

    const events = replayAcpLog(record(2))
    expect(events.map((e) => e.type)).toEqual(['tool', 'tool-output', 'tool-output', 'tool'])
    expect(events[1]).toMatchObject({ toolCallId: 'exec-1', data: '# tick 0\n' })
    // The output stays out of the call's content, which is rendered as Markdown.
    expect(events[3]).toMatchObject({ call: { toolCallId: 'exec-1', status: 'completed' } })
    expect(events[3]).not.toHaveProperty('call.content')

    const size = (chunks: number): number => JSON.stringify(replayAcpLog(record(chunks))).length
    expect(size(2000) / size(1000)).toBeLessThan(2.1)
  })

  it('projects pi\'s bash output, which it sends as `terminal_output` without being asked', () => {
    // Shapes as pi-acp 0.0.34 sends them, running pi 1.5.2.
    const events = replayAcpLog([
      update({
        sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'echo hello-from-bash; echo line2', kind: 'execute', status: 'pending',
        content: [{ type: 'terminal', terminalId: 'call_1' }], _meta: { terminal_info: { terminal_id: 'call_1', cwd: '/home/yaac/cwd' } },
      }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', title: 'echo hello-from-bash; echo line2', kind: 'execute', status: 'in_progress' }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'in_progress', _meta: {} }),
      update({
        sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'in_progress',
        _meta: { terminal_output: { terminal_id: 'call_1', data: 'hello-from-bash\nline2\n' } },
      }),
      update({
        sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed',
        _meta: { terminal_exit: { terminal_id: 'call_1', exit_code: 0, signal: null } },
      }),
    ].join('\n'))

    expect(events.filter((e) => e.type === 'tool-output')).toMatchObject([
      { toolCallId: 'call_1', data: 'hello-from-bash\nline2\n' },
    ])
    expect(events.at(-1)).toMatchObject({
      call: { toolCallId: 'call_1', title: 'echo hello-from-bash; echo line2', shell: true, status: 'completed' },
    })
  })

  it('builds claude\'s subagents and background shells from the Agent SDK messages it forwards', () => {
    // Shapes as claude-agent-acp 0.97.0 sends them to a client that is not
    // AIR, with the task messages asked for in the session's `_meta`.
    const sdk = (message: Record<string, unknown>): string =>
      line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId: 'acp-1', message: { type: 'system', ...message } } })
    const claudeUpdate = (u: Record<string, unknown>, claudeCode: Record<string, unknown>): string =>
      update({ ...u, _meta: { claudeCode } })
    const events = replayAcpLog([
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_bash', title: 'tick loop', kind: 'execute', status: 'pending' }, { toolName: 'Bash' }),
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_agent', title: 'count files', kind: 'think', status: 'pending' }, { toolName: 'Agent' }),
      sdk({ subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash' }] }),
      sdk({ subtype: 'task_started', task_id: 'b1', tool_use_id: 'toolu_bash', description: 'Print ticks', is_backgrounded: true, task_type: 'local_bash' }),
      sdk({
        subtype: 'task_started', task_id: 'a1', tool_use_id: 'toolu_agent', description: 'count files',
        subagent_type: 'general-purpose', is_backgrounded: true, task_type: 'local_agent', prompt: 'Run ls',
      }),
      // A foreground command is a task too, but is not shown.
      sdk({ subtype: 'task_started', task_id: 'f1', tool_use_id: 'toolu_fg', description: 'npm test', is_backgrounded: false, task_type: 'local_bash' }),
      claudeUpdate({
        sessionUpdate: 'tool_call_update', toolCallId: 'toolu_bash', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Command running in background with ID: b1. Output is being written to: /tmp/c/tasks/b1.output. You will be notified when it completes.' } }],
      }, { toolName: 'Bash' }),
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_ls', title: 'ls', kind: 'execute', status: 'pending' }, { toolName: 'Bash', parentToolUseId: 'toolu_agent' }),
      // A shell and a subagent the subagent started belong to its thread.
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_sub_bash', title: 'watch', kind: 'execute', status: 'pending' }, { toolName: 'Bash', parentToolUseId: 'toolu_agent' }),
      sdk({
        subtype: 'task_started', task_id: 'b2', tool_use_id: 'toolu_sub_bash', description: 'Watch',
        is_backgrounded: true, task_type: 'local_bash', owned_by_subagent: true,
      }),
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_sub_agent', title: 'dig', kind: 'think', status: 'pending' }, { toolName: 'Agent', parentToolUseId: 'toolu_agent' }),
      sdk({
        subtype: 'task_started', task_id: 'a3', tool_use_id: 'toolu_sub_agent', description: 'dig',
        subagent_type: 'Explore', task_type: 'local_agent', prompt: 'Dig', owned_by_subagent: true,
      }),
      sdk({ subtype: 'task_notification', task_id: 'a1', tool_use_id: 'toolu_agent', status: 'completed', summary: 'two files' }),
      sdk({ subtype: 'task_notification', task_id: 'b1', tool_use_id: 'toolu_bash', status: 'completed', output_file: '/tmp/c/tasks/b1.output' }),
    ].join('\n'))

    expect(events.map((e) => [e.type, 'thread' in e ? e.thread : undefined])).toEqual([
      ['tool', undefined],
      ['tool', undefined],
      ['task', undefined],
      ['subagent', undefined],
      ['tool', undefined],
      ['task', undefined],
      ['tool', 'toolu_agent'],
      ['tool', 'toolu_agent'],
      ['task', undefined],
      ['tool', 'toolu_agent'],
      ['subagent', undefined],
      ['subagent', undefined],
      ['task', undefined],
    ])
    // No Stop: claude stops a task only for an AIR client.
    expect(events[2]).toEqual({
      type: 'task',
      seq: 2,
      task: { id: 'b1', name: 'Print ticks', kind: 'shell', description: 'Print ticks', state: 'running', toolCallId: 'toolu_bash' },
    })
    expect(events[3]).toMatchObject({ subagent: { id: 'toolu_agent', name: 'count files', task: 'Run ls', state: 'running' } })
    // The output file named in the call's result.
    expect(events[5]).toMatchObject({ task: { id: 'b1', outputFile: '/tmp/c/tasks/b1.output', state: 'running' } })
    expect(events[8]).toMatchObject({ task: { id: 'b2', parent: 'toolu_agent' } })
    expect(events[10]).toMatchObject({ subagent: { id: 'toolu_sub_agent', parent: 'toolu_agent' } })
    expect(events[11]).toMatchObject({ subagent: { id: 'toolu_agent', state: 'completed', summary: 'two files' } })
    expect(events[12]).toMatchObject({ task: { id: 'b1', state: 'completed' } })
    expect(events[3]).not.toHaveProperty('subagent.parent')
    expect(events[3]).not.toHaveProperty('subagent.fork')

    // A fork, which began from its parent's conversation, says so.
    const forked = replayAcpLog([
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_fork', title: 'Fork it', kind: 'think', status: 'pending' }, { toolName: 'Agent' }),
      sdk({
        subtype: 'task_started', task_id: 'a2', tool_use_id: 'toolu_fork', description: 'Fork it',
        subagent_type: 'fork', is_backgrounded: false, task_type: 'local_agent', prompt: 'Reply FORKED',
      }),
    ].join('\n'))
    expect(forked.find((e) => e.type === 'subagent')).toMatchObject({ subagent: { id: 'toolu_fork', task: 'Reply FORKED', fork: true } })
  })

  it('keeps a subagent claude resumes under its first id, naming each call that resumed it', () => {
    // As claude-agent-acp 0.97.0 reports a SendMessage resuming a subagent
    // that stopped: a second task_started for the same task under the
    // SendMessage's id, while the subagent's own calls still name the
    // Agent call.
    const sdk = (message: Record<string, unknown>): string =>
      line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId: 'acp-1', message: { type: 'system', ...message } } })
    const claudeUpdate = (u: Record<string, unknown>, claudeCode: Record<string, unknown>): string =>
      update({ ...u, _meta: { claudeCode } })
    const started = (toolUseId: string, prompt: string): string => sdk({
      subtype: 'task_started', task_id: 'a1', tool_use_id: toolUseId, description: 'Fix tests',
      subagent_type: 'fork', is_backgrounded: true, task_type: 'local_agent', prompt,
    })
    const events = replayAcpLog([
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_agent', title: 'Fix tests', kind: 'think', status: 'pending' }, { toolName: 'Agent' }),
      started('toolu_agent', 'make them pass'),
      sdk({ subtype: 'task_notification', task_id: 'a1', tool_use_id: 'toolu_agent', status: 'completed', summary: 'hit the turn limit' }),
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_send', title: 'SendMessage', kind: 'other', status: 'pending' }, { toolName: 'SendMessage' }),
      started('toolu_send', 'carry on'),
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_ls', title: 'ls', kind: 'execute', status: 'pending' }, { toolName: 'Bash', parentToolUseId: 'toolu_agent' }),
      sdk({ subtype: 'task_notification', task_id: 'a1', tool_use_id: 'toolu_send', status: 'completed', summary: 'all green' }),
    ].join('\n'))
    expect(events.flatMap((e) => (e.type === 'subagent' ? [e.subagent] : []))).toEqual([
      { id: 'toolu_agent', name: 'Fix tests', task: 'make them pass', fork: true, state: 'running' },
      { id: 'toolu_agent', name: 'Fix tests', task: 'make them pass', fork: true, state: 'completed', summary: 'hit the turn limit' },
      { id: 'toolu_agent', name: 'Fix tests', task: 'make them pass', fork: true, resumedBy: ['toolu_send'], state: 'running' },
      { id: 'toolu_agent', name: 'Fix tests', task: 'make them pass', fork: true, resumedBy: ['toolu_send'], state: 'completed', summary: 'all green' },
    ])
    expect(events.find((e) => e.type === 'tool' && e.call.toolCallId === 'toolu_ls')).toMatchObject({ thread: 'toolu_agent' })

    // A session/load replay rebuilds the resume from the SendMessage's result.
    const call = (id: string, toolName: string, rawInput: Record<string, unknown>): string => update({
      sessionUpdate: 'tool_call', toolCallId: id, title: toolName, kind: 'other', status: 'pending', rawInput, _meta: { claudeCode: { toolName } },
    })
    const result = (id: string, text: string): string => update({
      sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: [{ type: 'text', text }],
      content: [{ type: 'content', content: { type: 'text', text } }],
    })
    const replayed = replayAcpLog([
      line({ jsonrpc: '2.0', id: 'l-1', method: 'session/load', params: { sessionId: 'acp-1' } }),
      call('toolu_agent', 'Agent', { prompt: 'make them pass', subagent_type: 'fork' }),
      result('toolu_agent', '[Subagent hand-back] The report follows:\n  hit the turn limit\nagentId: a1 (…)'),
      call('toolu_send', 'SendMessage', { to: 'a1', message: 'carry on' }),
      result('toolu_send', '{"success":true,"message":"Resuming agent a1","resumedAgentId":"a1"}'),
      // The load's reply, then a live resume of the subagent this life knows
      // only from the replay.
      line({ jsonrpc: '2.0', id: 'l-1', result: {} }),
      call('toolu_again', 'SendMessage', { to: 'a1', message: 'once more' }),
      started('toolu_again', 'once more'),
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_pwd', title: 'pwd', kind: 'execute', status: 'pending' }, { toolName: 'Bash', parentToolUseId: 'toolu_agent' }),
    ].join('\n'))
    const rebuilt = replayed.flatMap((e) => (e.type === 'subagent' ? [e.subagent] : []))
    // The replayed resume drops the first run's report, as a live one does.
    expect(rebuilt.find((s) => s.resumedBy !== undefined)).toEqual({
      id: 'toolu_agent', name: 'Agent', task: 'make them pass', fork: true, resumedBy: ['toolu_send'], state: 'running',
    })
    expect(new Set(rebuilt.map((s) => s.id))).toEqual(new Set(['toolu_agent']))
    expect(rebuilt.at(-1)).toMatchObject({ resumedBy: ['toolu_send', 'toolu_again'], task: 'make them pass', state: 'running' })
    expect(replayed.find((e) => e.type === 'tool' && e.call.toolCallId === 'toolu_pwd')).toMatchObject({ thread: 'toolu_agent' })
  })

  it('files claude\'s ask about a subagent\'s call under its thread, and ends what an exit left running', () => {
    // claude sends the ask with the main session's id, naming only the call.
    const sdk = (message: Record<string, unknown>): string =>
      line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId: 'acp-1', message: { type: 'system', ...message } } })
    const claudeUpdate = (u: Record<string, unknown>, claudeCode: Record<string, unknown>): string =>
      update({ ...u, _meta: { claudeCode } })
    const events = replayAcpLog([
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_bash', title: 'tick loop', kind: 'execute', status: 'pending' }, { toolName: 'Bash' }),
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_agent', title: 'count files', kind: 'think', status: 'pending' }, { toolName: 'Agent' }),
      sdk({ subtype: 'task_started', task_id: 'b1', tool_use_id: 'toolu_bash', description: 'Print ticks', is_backgrounded: true, task_type: 'local_bash' }),
      sdk({
        subtype: 'task_started', task_id: 'a1', tool_use_id: 'toolu_agent', description: 'count files',
        subagent_type: 'general-purpose', is_backgrounded: false, task_type: 'local_agent', prompt: 'Run ls',
      }),
      claudeUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_ls', title: 'ls', kind: 'execute', status: 'pending' }, { toolName: 'Bash', parentToolUseId: 'toolu_agent' }),
      line({
        jsonrpc: '2.0', id: 7, method: 'session/request_permission',
        params: { sessionId: 'acp-1', toolCall: { toolCallId: 'toolu_ls', title: 'ls', kind: 'execute' }, options: [] },
      }),
      line({ jsonrpc: '2.0', method: '_acpd/exit', params: { code: 1, signal: null } }),
    ].join('\n'))

    expect(events.find((e) => e.type === 'permission-request')).toMatchObject({ thread: 'toolu_agent', requestId: '7' })
    expect(events.slice(-2)).toMatchObject([
      { type: 'subagent', subagent: { id: 'toolu_agent', state: 'cancelled' } },
      { type: 'task', task: { id: 'b1', state: 'stopped' } },
    ])
  })

  it('shows a claude Monitor as a monitor, and marks an artifact watch ambient', () => {
    // As claude-agent-acp 0.97.0 (claude 2.1.310) sends them: the Monitor
    // call comes first, then its task, which claude reports as a backgrounded
    // shell; the live set comes before a task's start and after its end.
    const sdk = (message: Record<string, unknown>): string =>
      line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId: 'acp-1', message: { type: 'system', ...message } } })
    const claudeUpdate = (u: Record<string, unknown>, claudeCode: Record<string, unknown>): string =>
      update({ ...u, _meta: { claudeCode } })
    const command = 'yaac-watch-prs --pr 306 --events comment'
    const events = replayAcpLog([
      claudeUpdate({
        sessionUpdate: 'tool_call', toolCallId: 'toolu_mon', name: 'Monitor', rawInput: {}, status: 'pending',
        title: 'Monitor', kind: 'other', content: [],
      }, { toolName: 'Monitor' }),
      claudeUpdate({
        sessionUpdate: 'tool_call_update', toolCallId: 'toolu_mon', title: 'Monitor', kind: 'other',
        rawInput: { command, description: 'PR 306 comments', persistent: true },
        content: [{ type: 'content', content: { type: 'text', text: '```json\n{}\n```' } }],
      }, { toolName: 'Monitor' }),
      claudeUpdate({
        sessionUpdate: 'tool_call_update', toolCallId: 'toolu_wsmon', title: 'Monitor', kind: 'other', status: 'completed',
        rawInput: { ws: { url: 'wss://events.example.com' }, description: 'deploy events' },
      }, { toolName: 'Monitor' }),
      sdk({ subtype: 'background_tasks_changed', tasks: [{ task_id: 'bmon', task_type: 'local_bash', description: 'PR 306 comments' }] }),
      sdk({
        subtype: 'task_started', task_id: 'bmon', tool_use_id: 'toolu_mon', description: 'PR 306 comments',
        is_backgrounded: true, task_type: 'local_bash',
      }),
      claudeUpdate({
        sessionUpdate: 'tool_call_update', toolCallId: 'toolu_mon', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Monitor started (task bmon, persistent). You will be notified on each event.' } }],
      }, { toolName: 'Monitor', toolResponse: { taskId: 'bmon', timeoutMs: 0, persistent: true } }),
      sdk({
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'bmon', task_type: 'local_bash', description: 'PR 306 comments' },
          { task_id: 'ws1', task_type: 'monitor_ws', description: 'artifact updates', ambient: true },
        ],
      }),
      sdk({ subtype: 'task_started', task_id: 'ws1', description: 'artifact updates', task_type: 'monitor_ws', ambient: true }),
      sdk({ subtype: 'task_progress', task_id: 'bmon', tool_use_id: 'toolu_mon', description: 'PR 306 comments', usage: {} }),
      sdk({ subtype: 'task_updated', task_id: 'bmon', patch: { status: 'killed', end_time: 1 } }),
      sdk({
        subtype: 'task_notification', task_id: 'bmon', tool_use_id: 'toolu_mon', status: 'stopped',
        output_file: '/tmp/c/tasks/bmon.output', summary: 'Monitor "PR 306 comments" stopped',
      }),
      sdk({ subtype: 'background_tasks_changed', tasks: [] }),
    ].join('\n'))

    // The call is shown as the command it watches, once one arrives; a
    // WebSocket Monitor has none and stays a "Monitor" call.
    const calls = events.flatMap((e) => (e.type === 'tool' ? [e.call] : []))
    expect(calls[0]).toMatchObject({ title: 'Monitor', kind: 'other', status: 'pending' })
    const wsCall = calls.find((c) => c.toolCallId === 'toolu_wsmon')
    expect(wsCall).toMatchObject({ title: 'Monitor', kind: 'other' })
    expect(wsCall?.shell).toBeUndefined()
    expect(calls.filter((c) => c.toolCallId === 'toolu_mon').at(-1)).toMatchObject({
      title: command, shell: true, description: 'PR 306 comments', kind: 'execute', status: 'completed',
    })
    const all = events.flatMap((e) => (e.type === 'task' ? [e.task] : []))
    // The artifact watch is shown, marked as no activity of the agent's.
    expect(all.find((t) => t.id === 'ws1')).toMatchObject({ kind: 'monitor', ambient: true, state: 'running' })
    const tasks = all.filter((t) => t.id === 'bmon')
    expect(tasks[0]).toEqual({
      id: 'bmon', name: 'PR 306 comments', kind: 'monitor', description: 'PR 306 comments', state: 'running', toolCallId: 'toolu_mon',
    })
    // A live set that lists it leaves it running; it ends at its own end,
    // and the set dropping it after that moves nothing.
    expect(tasks.map((t) => t.state)).toEqual(['running', 'running', 'stopped', 'stopped'])
    expect(tasks.at(-1)).toMatchObject({
      kind: 'monitor', state: 'stopped', outputFile: '/tmp/c/tasks/bmon.output', summary: 'Monitor "PR 306 comments" stopped',
    })
  })

  it('stops a claude task the live set drops, though its end was never reported', () => {
    const sdk = (message: Record<string, unknown>): string =>
      line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId: 'acp-1', message: { type: 'system', ...message } } })
    const events = replayAcpLog([
      sdk({ subtype: 'task_started', task_id: 'm1', description: 'watch logs', task_type: 'monitor_mcp' }),
      sdk({ subtype: 'background_tasks_changed', tasks: [] }),
    ].join('\n'))
    expect(events.map((e) => (e.type === 'task' ? [e.task.kind, e.task.state] : e.type))).toEqual([
      ['monitor', 'running'],
      ['monitor', 'stopped'],
    ])
  })

  it('ends a background claude subagent the live set drops, but not a foreground one', () => {
    const sdk = (message: Record<string, unknown>): string =>
      line({ jsonrpc: '2.0', method: '_claude/sdkMessage', params: { sessionId: 'acp-1', message: { type: 'system', ...message } } })
    const start = (taskId: string, toolUseId: string, backgrounded: boolean): string => sdk({
      subtype: 'task_started', task_id: taskId, tool_use_id: toolUseId, task_type: 'local_agent',
      description: taskId, prompt: 'go', is_backgrounded: backgrounded,
    })
    const events = replayAcpLog([
      start('bg', 'agent-bg', true),
      start('fg', 'agent-fg', false),
      start('moved', 'agent-moved', false),
      sdk({ subtype: 'task_updated', task_id: 'moved', patch: { is_backgrounded: true } }),
      sdk({ subtype: 'background_tasks_changed', tasks: [{ task_id: 'moved' }] }),
      sdk({ subtype: 'background_tasks_changed', tasks: [] }),
      sdk({ subtype: 'task_notification', task_id: 'bg', status: 'completed', summary: 'done' }),
    ].join('\n'))
    expect(events.map((e) => (e.type === 'subagent' ? [e.subagent.id, e.subagent.state] : e.type))).toEqual([
      ['agent-bg', 'running'],
      ['agent-fg', 'running'],
      ['agent-moved', 'running'],
      ['agent-bg', 'cancelled'],
      ['agent-moved', 'cancelled'],
      ['agent-bg', 'completed'],
    ])
  })

  it('renders a call whose first report is its completion, as codex sends one replayed from an earlier life', () => {
    const events = replayAcpLog(update({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-9', name: 'exec_command', kind: 'execute', status: 'completed',
    }))
    expect(events).toMatchObject([{ type: 'tool', call: { toolCallId: 'call-9', status: 'completed' } }])
  })

  it('names a fetch\'s URL in its title, unless the adapter already did', () => {
    const fetch = (toolCallId: string, title: string, url: string): string => update({
      sessionUpdate: 'tool_call_update', toolCallId, title, kind: 'fetch', status: 'in_progress', rawInput: { url },
    })
    const events = replayAcpLog([
      // As opencode sends one, and as claude does.
      fetch('call_7', 'webfetch', 'http://127.0.0.1:28932/page'),
      fetch('toolu_f', 'Fetch https://example.com/a', 'https://example.com/a'),
    ].join('\n'))
    expect(events.flatMap((e) => (e.type === 'tool' ? [e.call.title] : []))).toEqual([
      'webfetch http://127.0.0.1:28932/page', 'Fetch https://example.com/a',
    ])
  })

  it('numbers events from zero so an attach can continue past them', () => {
    const events = replayAcpLog([
      prompt('a'),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'b' } }),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'c' } }),
    ].join('\n'))
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2])
  })

  it('merges a tool call across its updates, as the live path does', () => {
    // Uses the same `mergeToolCall` as the live path.
    const events = replayAcpLog([
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'Edit a.ts',
        kind: 'edit',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'writing' } }],
      }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }),
    ].join('\n'))

    expect(events).toHaveLength(2)
    // The update carried only a status; the rest is inherited.
    expect(events[1]).toMatchObject({
      call: { toolCallId: 't1', title: 'Edit a.ts', kind: 'edit', status: 'completed' },
    })
  })

  it('marks shell calls by their rawInput, and pi\'s by having none, keeping claude\'s description', () => {
    const events = replayAcpLog([
      // claude: the command arrives in rawInput, the title later.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'claude',
        title: 'Terminal',
        kind: 'execute',
        rawInput: { command: 'ls -la', description: 'List files' },
      }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'claude', title: 'ls -la', status: 'completed' }),
      // pi: a bash call carries no rawInput at all.
      update({ sessionUpdate: 'tool_call', toolCallId: 'pi', title: 'git status', kind: 'execute' }),
      // codex: an MCP call is filed under execute, with a rawInput but no command.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp',
        title: 'mcp.github.get_issue',
        kind: 'execute',
        rawInput: { server: 'github', tool: 'get_issue', arguments: { number: 1 } },
      }),
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'mcp', status: 'completed' }),
      // claude and opencode pass an MCP tool's input through, under kind other.
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 'claude-mcp',
        title: 'mcp__sandbox__execute_command',
        kind: 'other',
        rawInput: { command: 'ls' },
      }),
    ].join('\n'))

    const calls = events.map((e) => (e as { call: { toolCallId: string; shell?: true; description?: string } }).call)
    expect(calls.map((c) => [c.toolCallId, c.shell, c.description])).toEqual([
      ['claude', true, 'List files'], ['claude', true, 'List files'], ['pi', true, undefined],
      ['mcp', undefined, undefined], ['mcp', undefined, undefined], ['claude-mcp', undefined, undefined],
    ])
  })

  it('projects the commands and models the session offers, each model switch, and context usage', () => {
    // Shapes as the pinned adapters send them: claude's `model` config
    // option, codex's `models` block whose ids carry an effort (the config
    // option wins), and a command list with an argument hint.
    const modelOption = (current: string): unknown => ({
      id: 'model',
      type: 'select',
      currentValue: current,
      options: [
        { value: 'default', name: 'Default (recommended)', description: 'Opus 5.5' },
        { value: 'sonnet', name: 'Sonnet 5', description: null },
      ],
    })
    const events = replayAcpLog([
      line({ jsonrpc: '2.0', id: 'x-1', method: 'session/new', params: { cwd: '/workspace' } }),
      line({
        jsonrpc: '2.0',
        id: 'x-1',
        result: {
          sessionId: 'acp-1',
          models: { currentModelId: 'default[low]', availableModels: [{ modelId: 'default[low]' }] },
          configOptions: [{ id: 'mode', currentValue: 'default', options: [] }, modelOption('default')],
        },
      }),
      update({
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'compact', description: 'Summarize', input: { hint: '<instructions>' } },
          { name: 'review-pr', description: '', input: null },
        ],
      }),
      line({ jsonrpc: '2.0', id: 'x-2', method: 'session/set_config_option', params: { configId: 'model', value: 'sonnet' } }),
      line({ jsonrpc: '2.0', id: 'x-2', result: { configOptions: [modelOption('sonnet')] } }),
      // A reply to a mode switch carries no model.
      line({ jsonrpc: '2.0', id: 'x-3', result: {} }),
      update({ sessionUpdate: 'usage_update', used: 53168, size: 1000000, cost: { amount: 0.4, currency: 'USD' } }),
      // A report without a window size has no fraction to show.
      update({ sessionUpdate: 'usage_update', used: 10 }),
    ].join('\n'))

    expect(events.map((e) => e.type)).toEqual(['models', 'commands', 'models', 'usage'])
    expect(events[3]).toEqual({ type: 'usage', seq: 3, used: 53168, size: 1000000 })
    expect(events[0]).toMatchObject({
      current: 'default',
      models: [
        { id: 'default', name: 'Default (recommended)', description: 'Opus 5.5' },
        { id: 'sonnet', name: 'Sonnet 5' },
      ],
    })
    expect(events[1]).toMatchObject({
      commands: [{ name: 'compact', description: 'Summarize', hint: '<instructions>' }, { name: 'review-pr' }],
    })
    expect(events[2]).toMatchObject({ current: 'sonnet' })
  })

  it('ignores the lines that carry no conversation content', () => {
    const events = replayAcpLog([
      line({ jsonrpc: '2.0', method: '_acpd/life', params: { id: 'life-1' } }),
      line({ jsonrpc: '2.0', id: 'x-1', method: 'initialize', params: {} }),
      line({ jsonrpc: '2.0', id: 'x-1', result: { protocolVersion: 1 } }),
      line({ jsonrpc: '2.0', id: 'x-2', method: 'session/new', params: { cwd: '/workspace' } }),
      line({ jsonrpc: '2.0', id: 'x-2', result: { workspaceId: 'acp-1' } }),
      line({ jsonrpc: '2.0', method: '_acpd/hello', params: { firstAttach: true } }),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'only this' } }),
    ].join('\n'))

    expect(events.map((e) => e.type)).toEqual(['agent'])
  })

  it('survives a partial trailing line, which a live record always has', () => {
    const raw = [
      prompt('go'),
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }),
    ].join('\n') + '\n' + '{"jsonrpc":"2.0","method":"session/upda'

    const events = replayAcpLog(raw)
    expect(events.map((e) => e.type)).toEqual(['user', 'agent'])
  })

  it('projects a permission ask and the answer that settled it', () => {
    // The log records both directions, including asks the server answered
    // itself under `bypass`.
    const events = replayAcpLog([
      prompt('clean the build'),
      ask(42),
      answer(42, 'allow'),
    ].join('\n'))

    expect(events.map((e) => e.type)).toEqual(['user', 'permission-request', 'permission-resolved'])
    expect(events[1]).toMatchObject({
      requestId: '42',
      toolCall: { toolCallId: 'call-1', title: 'rm -rf build', kind: 'execute' },
      options: [
        { optionId: 'no', name: 'Deny', kind: 'reject_once' },
        { optionId: 'allow', name: 'Allow Once', kind: 'allow_once' },
      ],
    })
    expect(events[2]).toMatchObject({ requestId: '42', outcome: 'selected', optionId: 'allow' })
  })

  it('leaves an unanswered ask unresolved, which is what a pane renders as pending', () => {
    const events = replayAcpLog([prompt('go'), ask(1)].join('\n'))
    expect(events.map((e) => e.type)).toEqual(['user', 'permission-request'])
  })

  it('reads a dismissal as cancelled, and ignores a reply to something else', () => {
    const events = replayAcpLog([
      // A reply to a non-permission request (e.g. the handshake).
      line({ jsonrpc: '2.0', id: 'x-1', result: { protocolVersion: 1 } }),
      ask(7),
      answer(7),
    ].join('\n'))
    expect(events.map((e) => e.type)).toEqual(['permission-request', 'permission-resolved'])
    expect(events[1]).toMatchObject({ requestId: '7', outcome: 'cancelled' })
  })

  it('skips adapter noise rather than losing the conversation around it', () => {
    const events = replayAcpLog([
      'warning: some adapter banner',
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still here' } }),
    ].join('\n'))
    expect(events.map((e) => e.type)).toEqual(['agent'])
  })

  it('hands an edit to the pane as a diff, not as prose about one', () => {
    // One before/after entry per hunk; the pane renders each as a diff.
    const events = replayAcpLog([
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'Edit a.ts',
        kind: 'edit',
        content: [
          { type: 'diff', path: '/workspace/a.ts', oldText: 'one', newText: 'ONE' },
          // `null` means a new file, not the text "null".
          { type: 'diff', path: '/workspace/b.ts', oldText: null, newText: 'fresh' },
        ],
      }),
    ].join('\n'))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      call: {
        content: [
          { type: 'diff', path: '/workspace/a.ts', oldText: 'one', newText: 'ONE' },
          { type: 'diff', path: '/workspace/b.ts', newText: 'fresh' },
        ],
      },
    })
    const created = (events[0] as { call: { content: Array<Record<string, unknown>> } }).call.content[1]
    expect('oldText' in created).toBe(false)
  })

  it('carries a tool call’s prose and its edits side by side', () => {
    const events = replayAcpLog([
      update({
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'Write a.ts',
        kind: 'edit',
        content: [
          { type: 'content', content: { type: 'text', text: 'writing the file' } },
          { type: 'diff', path: '/workspace/a.ts', newText: 'body' },
          // yaac provides no terminals, so there is nothing to show.
          { type: 'terminal', terminalId: 'term-1' },
        ],
      }),
    ].join('\n'))

    expect(events[0]).toMatchObject({
      call: {
        content: [
          { type: 'text', text: 'writing the file' },
          { type: 'diff', path: '/workspace/a.ts', newText: 'body' },
        ],
      },
    })
  })
})
