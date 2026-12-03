import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest'
import { createHmac } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { lookup } from 'node:dns/promises'
import { createTempDataDir, cleanupTempDir } from '@yaac/test-utils/setup'
import { recordTestProject } from '@yaac/test-utils/project-fixture'
import { acpLogDir } from '@yaac/shared/project-paths'
import type { WebhookEvent } from '@yaac/shared/types'
import type { ServerError } from '@yaac/shared/errors'
import { closeDb, getDb } from '#db/client'
import { projectWebhooks } from '#db/schema'
import { recordWorkspaceCreated } from '#db/workspace-store'
import { recordAccessMode, seeTailnetUser } from '#db'
import type { Actor } from '#domain/access'
import type { AcpConversationEvent } from '#runtime/agents'
import {
  dropWebhookQueue, onWebhookChanged, readWebhook, removeWebhook, sendWebhookEvent, setWebhook,
} from '#domain/webhooks'
import { QUEUE_LIMIT } from '#domain/webhooks/delivery'
import { workspaceDelegate } from '#test/support/delegate'
import { recordQueuedLaunch } from '#test/support/queued-launch'
import { installFakeWorkspaceDriver } from '#test/support/fake-driver'

/**
 * Delivering a project's webhook: what is sent and how it is signed, the
 * excerpt read from the conversation's record, retries, the queue's bound,
 * and the queue dropped when the webhook changes. `fetch` and DNS are
 * faked; the database and the record are real.
 */

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }))

const PROJECT = 'b6c1f0b4-6f63-4c43-8d3c-0f5b8d2b5f10'
const WS = 'ws-hooks'
/** A workspace a routine's run launched from the queue. */
const ROUTINE_WS = 'ws-routine'
const CONVERSATION = 'acp-1'
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0)

interface Call {
  url: string
  init: RequestInit
  headers: Record<string, string>
  payload: WebhookEvent
}

let tmpDir: string
let owner: Actor
let agent: Actor
let secret: string
let launch: { queuedId: string; routineId?: string }
let calls: Call[]
/** How the fake receiver answers each call; 204 by default. */
let answer: (call: Call) => Promise<Response>

const turnEnded = (over: Partial<AcpConversationEvent> = {}): AcpConversationEvent => ({
  projectId: PROJECT, workspaceId: WS, sessionId: 'session-1', conversationId: CONVERSATION,
  event: { type: 'turn-end', stopReason: 'end_turn' }, ...over,
})
const failed = (message: string): AcpConversationEvent => ({
  projectId: PROJECT, workspaceId: WS, sessionId: 'session-1', event: { type: 'error', message },
})

/** Let the sender's database reads, record reads and fetches run, without
 *  moving the faked clock. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 20_000 && !check(); i++) await new Promise((r) => setImmediate(r))
  expect(check()).toBe(true)
}

/** A little more than nothing: lets anything that would happen next run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r))
}

const update = (u: Record<string, unknown>): unknown => ({
  jsonrpc: '2.0', method: 'session/update', params: { sessionId: CONVERSATION, update: u },
})
const chunk = (kind: string, text: string, thread?: string): unknown => update({
  sessionUpdate: kind,
  content: { type: 'text', text },
  ...(thread !== undefined ? { _meta: { claudeCode: { parentToolUseId: thread } } } : {}),
})

/** Write the record acpd would have, as it relays. */
async function record(lines: unknown[]): Promise<void> {
  const dir = acpLogDir(PROJECT, WS)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, `${CONVERSATION}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}

function verify(call: Call, key: string): boolean {
  const [t, v1] = call.headers['x-yaac-signature'].split(',').map((p) => p.slice(p.indexOf('=') + 1))
  return createHmac('sha256', key).update(`${t}.${call.init.body as string}`).digest('hex') === v1
}

/** Which error event a call sent. */
const said = (call: Call): string | undefined => (call.payload.event === 'error' ? call.payload.message : undefined)

const signedAt = (call: Call): number => Number(/^t=(\d+),/.exec(call.headers['x-yaac-signature'])?.[1])

beforeAll(async () => {
  tmpDir = await createTempDataDir()
  await recordAccessMode('tailnet', { admins: ['admin@example.com'] })
  const ownerId = await seeTailnetUser('owner@example.com', 'Owner')
  owner = { kind: 'tailnet', userId: ownerId, login: 'owner@example.com', name: 'Owner' }
  agent = workspaceDelegate(ownerId, WS, { projectId: PROJECT })
  await recordTestProject(PROJECT, { owner: ownerId })
  await recordWorkspaceCreated({ projectId: PROJECT, workspaceId: WS, title: 'Fix the flaky test' })
  await recordWorkspaceCreated({ projectId: PROJECT, workspaceId: ROUTINE_WS })
  launch = await recordQueuedLaunch(PROJECT, ROUTINE_WS, { routine: true })
  // As the composition root wires it.
  onWebhookChanged(dropWebhookQueue)
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await closeDb()
  await cleanupTempDir(tmpDir)
})

beforeEach(async () => {
  // The record is read through the driver's sandbox confinement.
  installFakeWorkspaceDriver()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW })
  calls = []
  answer = () => Promise.resolve(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    const call: Call = {
      url,
      init,
      headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      payload: JSON.parse(init.body as string) as WebhookEvent,
    }
    calls.push(call)
    return answer(call)
  }))
  vi.mocked(lookup).mockReset()
  vi.mocked(lookup).mockRejectedValue(new Error('no name resolves in a unit test'))
  dropWebhookQueue(PROJECT)
  await (await getDb()).delete(projectWebhooks)
  await fs.rm(acpLogDir(PROJECT, WS), { recursive: true, force: true })
  secret = (await setWebhook(owner, PROJECT, { url: 'https://hooks.example.com/yaac' })).secret!
})

afterEach(() => {
  vi.useRealTimers()
})

describe('sendWebhookEvent', () => {
  it("posts a signed turn.ended carrying the start of the turn's final main-thread message", async () => {
    const long = 'é'.repeat(600)
    await record([
      { jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: CONVERSATION, prompt: [{ type: 'text', text: 'fix it' }] } },
      chunk('agent_message_chunk', 'Looking at the test first.'),
      update({ sessionUpdate: 'tool_call', toolCallId: 'toolu_sub', title: 'Explore', kind: 'other', status: 'in_progress' }),
      chunk('agent_message_chunk', 'a subagent thinking aloud', 'toolu_sub'),
      update({ sessionUpdate: 'tool_call', toolCallId: 'toolu_run', title: 'pnpm test', kind: 'execute', status: 'completed' }),
      chunk('agent_thought_chunk', 'it passes now'),
      chunk('agent_message_chunk', 'Fixed: '),
      // A subagent still talking, and bookkeeping, between the final
      // message's chunks, neither of which breaks it.
      chunk('agent_message_chunk', 'the subagent again', 'toolu_sub'),
      update({ sessionUpdate: 'usage_update', used: 100, size: 1000 }),
      chunk('agent_message_chunk', long),
      { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } },
    ])
    sendWebhookEvent(turnEnded())
    await until(() => calls.length === 1)

    const [call] = calls
    expect(call.url).toBe('https://hooks.example.com/yaac')
    expect(call.init).toMatchObject({ method: 'POST', redirect: 'manual' })
    expect(call.payload).toEqual({
      id: expect.any(String) as string,
      at: NOW,
      event: 'turn.ended',
      projectId: PROJECT,
      workspaceId: WS,
      title: 'Fix the flaky test',
      sessionId: 'session-1',
      conversationId: CONVERSATION,
      stopReason: 'end_turn',
      excerpt: `Fixed: ${'é'.repeat(493)}`,
    })
    expect(call.headers).toMatchObject({
      'content-type': 'application/json',
      'x-yaac-event': 'turn.ended',
      'x-yaac-delivery': call.payload.id,
      'x-yaac-signature': expect.stringMatching(new RegExp(`^t=${String(NOW / 1000)},v1=[0-9a-f]{64}$`)) as string,
    })
    expect(verify(call, secret)).toBe(true)
    expect(verify(call, 'not the secret')).toBe(false)
    await settle()
    expect((await readWebhook(owner, PROJECT)).webhook?.lastDelivery).toEqual({ at: NOW, status: 204 })
  })

  it('sends no excerpt when the turn ended on anything but agent text, and an error with its message and launch', async () => {
    await record([
      chunk('user_message_chunk', 'run the build'),
      chunk('agent_message_chunk', 'Running it.'),
      update({ sessionUpdate: 'tool_call', toolCallId: 'toolu_run', title: 'pnpm build', kind: 'execute', status: 'completed' }),
    ])
    sendWebhookEvent(turnEnded({ event: { type: 'turn-end', stopReason: 'cancelled' } }))
    // A failed handshake has no conversation yet.
    sendWebhookEvent({ ...failed('ACP handshake failed: boom'), workspaceId: ROUTINE_WS })
    await until(() => calls.length === 2)
    expect(calls[0].payload).toMatchObject({ event: 'turn.ended', stopReason: 'cancelled' })
    expect(calls[0].payload).not.toHaveProperty('excerpt')
    expect(calls[1].headers['x-yaac-event']).toBe('error')
    // A routine's run names its queue entry and routine, and has no title.
    expect(calls[1].payload).toEqual({
      id: expect.any(String) as string,
      at: NOW,
      event: 'error',
      projectId: PROJECT,
      workspaceId: ROUTINE_WS,
      queuedId: launch.queuedId,
      routineId: launch.routineId,
      sessionId: 'session-1',
      message: 'ACP handshake failed: boom',
    })
    expect(launch.routineId).toBeDefined()
    expect(calls[1].payload.id).not.toBe(calls[0].payload.id)
  })

  it('sends nothing for a project with no webhook', async () => {
    await removeWebhook(owner, PROJECT)
    sendWebhookEvent(failed('ignored'))
    await settle()
    expect(calls).toEqual([])
  })

  it('retries a 5xx, a 429, a network error or a timeout ~1 s and ~5 s apart, signing each attempt afresh', async () => {
    const answers = [
      () => Promise.resolve(new Response('busy', { status: 503 })),
      () => Promise.resolve(new Response(null, { status: 429 })),
      () => Promise.reject(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.9:443') })),
    ]
    answer = () => answers[calls.length - 1]?.() ?? Promise.resolve(new Response(null, { status: 204 }))
    sendWebhookEvent(failed('first'))
    sendWebhookEvent(failed('second'))
    await until(() => calls.length === 1)
    await vi.advanceTimersByTimeAsync(999)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await until(() => calls.length === 2)
    await vi.advanceTimersByTimeAsync(5_000)
    await until(() => calls.length === 3)
    // Three attempts in all: the next call is the next event's.
    expect(calls.map(said)).toEqual(['first', 'first', 'first'])
    expect(new Set(calls.map((c) => c.payload.id)).size).toBe(1)
    expect(calls.map(signedAt)).toEqual([NOW / 1000, NOW / 1000 + 1, NOW / 1000 + 6])
    for (const call of calls) expect(verify(call, secret)).toBe(true)
    await until(() => calls.length === 4)
    expect(said(calls[3])).toBe('second')

    // An attempt with no answer is abandoned after 10 s and retried.
    answer = (call) => new Promise((_resolve, reject) => {
      call.init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })
    sendWebhookEvent(failed('third'))
    await until(() => calls.length === 5)
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect((await readWebhook(owner, PROJECT)).webhook?.lastDelivery).toEqual({ at: NOW + 16_000, error: 'no answer within 10 s' })
    await vi.advanceTimersByTimeAsync(1_000)
    await until(() => calls.length === 6)
  })

  it('ends an event on any other status, and never follows a redirect', async () => {
    answer = () => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }))
    sendWebhookEvent(failed('moved'))
    await until(() => calls.length === 1)
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0].init.redirect).toBe('manual')
    expect((await readWebhook(owner, PROJECT)).webhook?.lastDelivery).toEqual({ at: NOW, status: 302 })
  })

  it('holds at most QUEUE_LIMIT events behind the one being sent, dropping the oldest, in order', async () => {
    let release!: () => void
    answer = () => new Promise((resolve) => { release = () => resolve(new Response(null, { status: 200 })) })
    sendWebhookEvent(failed('0'))
    await until(() => calls.length === 1)
    for (let i = 1; i <= QUEUE_LIMIT + 1; i++) sendWebhookEvent(failed(String(i)))
    answer = () => Promise.resolve(new Response(null, { status: 200 }))
    release()
    await until(() => calls.length === QUEUE_LIMIT + 1)
    await settle()
    expect(calls.map(said)).toEqual(
      ['0', ...Array.from({ length: QUEUE_LIMIT }, (_, i) => String(i + 2))],
    )
  })

  it('dials an http URL only at a loopback address it resolved itself, at every attempt', async () => {
    await setWebhook(owner, PROJECT, { url: 'http://localhost:8080/hook' })
    // A name answering elsewhere is refused before anything is sent; the
    // retry resolves it again.
    vi.mocked(lookup)
      .mockResolvedValueOnce({ address: '10.0.0.5', family: 4 })
      .mockResolvedValueOnce({ address: '::1', family: 6 })
    sendWebhookEvent(failed('local'))
    await until(() => vi.mocked(lookup).mock.calls.length === 1)
    await settle()
    expect(calls).toEqual([])
    expect((await readWebhook(owner, PROJECT)).webhook?.lastDelivery).toEqual({
      at: NOW, error: 'localhost resolves to 10.0.0.5, which is not a loopback address',
    })
    await vi.advanceTimersByTimeAsync(1_000)
    await until(() => calls.length === 1)
    expect(calls[0].url).toBe('http://[::1]:8080/hook')
    expect(vi.mocked(lookup)).toHaveBeenCalledWith('localhost')
  })
})

describe('dropWebhookQueue', () => {
  it('drops the queue and abandons a retry on a rotate, and an attempt in flight on a removal', async () => {
    answer = () => Promise.resolve(new Response(null, { status: 500 }))
    sendWebhookEvent(failed('old 1'))
    sendWebhookEvent(failed('old 2'))
    await until(() => calls.length === 1)
    // A delegate cannot rotate it, so nothing is dropped.
    expect(await setWebhook(agent, PROJECT, { rotateSecret: true }).catch((err: ServerError) => err.code)).toBe('FORBIDDEN')
    await vi.advanceTimersByTimeAsync(1_000)
    await until(() => calls.length === 2)

    const rotated = (await setWebhook(owner, PROJECT, { rotateSecret: true })).secret!
    expect((await readWebhook(owner, PROJECT)).webhook?.lastDelivery).toBeNull()
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(calls.map(said)).toEqual(['old 1', 'old 1'])

    // What comes after is signed with the new secret.
    let attempt!: Call
    answer = (call) => {
      attempt = call
      return new Promise((_resolve, reject) => {
        call.init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }
    sendWebhookEvent(failed('new'))
    await until(() => calls.length === 3)
    expect(verify(attempt, rotated)).toBe(true)
    expect(attempt.init.signal?.aborted).toBe(false)
    await removeWebhook(owner, PROJECT)
    expect(attempt.init.signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(calls).toHaveLength(3)
  })

  it('drops the queue when the URL changes', async () => {
    let release!: () => void
    answer = () => new Promise((resolve) => { release = () => resolve(new Response(null, { status: 503 })) })
    sendWebhookEvent(failed('to the old URL'))
    sendWebhookEvent(failed('queued for it'))
    await until(() => calls.length === 1)
    await setWebhook(owner, PROJECT, { url: 'https://hooks.example.com/moved' })
    answer = () => Promise.resolve(new Response(null, { status: 200 }))
    release()
    sendWebhookEvent(failed('to the new URL'))
    await until(() => calls.length === 2)
    await settle()
    expect(calls.map((c) => [c.url, said(c)])).toEqual([
      ['https://hooks.example.com/yaac', 'to the old URL'],
      ['https://hooks.example.com/moved', 'to the new URL'],
    ])
    // The abandoned attempt's answer is not its outcome.
    expect((await readWebhook(owner, PROJECT)).webhook?.lastDelivery).toEqual({ at: NOW, status: 200 })
  })
})
