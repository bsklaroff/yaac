import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest'
import { createHmac } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { createTempDataDir, cleanupTempDir } from '@yaac/test-utils/setup'
import { recordTestProject } from '@yaac/test-utils/project-fixture'
import type { WebhookEvent } from '@yaac/shared/types'
import type { ServerError } from '@yaac/shared/errors'
import { closeDb, getDb } from '#db/client'
import { projectWebhooks } from '#db/schema'
import { recordWorkspaceCreated } from '#db/workspace-store'
import { applyWorkspaceEvent, onWorkspaceStopped, recordAccessMode, seeTailnetUser } from '#db'
import type { Actor } from '#domain/access'
import type { AcpConversationEvent } from '#runtime/agents'
import {
  dropWebhookQueue, onWebhookChanged, readWebhook, removeWebhook, sendWebhookEvent, sendWorkspaceStopped, setWebhook,
} from '#domain/webhooks'
import { QUEUE_LIMIT } from '#domain/webhooks/limits'
import { workspaceDelegate } from '#test/support/delegate'
import { recordQueuedLaunch } from '#test/support/queued-launch'

/**
 * Delivering a project's webhook: what is sent and how it is signed,
 * retries, the queue's bound, and the queue dropped when the webhook
 * changes. `fetch` and DNS are faked; the database is real. The turn's
 * reply is the tap's (drivers.test.ts, `onAcpConversationEvent`).
 */

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }))
vi.mock('#domain/webhooks/limits', async (importOriginal) => ({
  ...await importOriginal<object>(),
  QUEUE_LIMIT: 3,
  TURN_REPLY_BYTES: 20,
}))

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
  onWorkspaceStopped(sendWorkspaceStopped)
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await closeDb()
  await cleanupTempDir(tmpDir)
})

beforeEach(async () => {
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
  secret = (await setWebhook(owner, PROJECT, { url: 'https://hooks.example.com/yaac' })).secret!
})

afterEach(() => {
  vi.useRealTimers()
})

describe('sendWebhookEvent', () => {
  it("posts a signed turn.ended carrying the turn's reply", async () => {
    sendWebhookEvent(turnEnded({
      turn: { turnId: 'msg-1', messageIds: ['msg-1', 'msg-2'], stopReason: 'end_turn', reply: { text: 'Fixed the parser.', truncated: false } },
    }))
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
      turnId: 'msg-1',
      messageIds: ['msg-1', 'msg-2'],
      stopReason: 'end_turn',
      reply: 'Fixed the parser.',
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

  it('cuts a reply to its JSON-escaped byte cap on a code point, flagging it truncated', async () => {
    const reply = (text: string): AcpConversationEvent => turnEnded({ turn: { messageIds: [], stopReason: 'end_turn', reply: { text, truncated: false } } })
    // The cap of 20 counts JSON-escaped UTF-8: an emoji is 4 bytes and never
    // cut in half, a quote 2 (`\"`), a control character 6 (`\u0001`).
    sendWebhookEvent(reply(`Fixed: ${'😀'.repeat(4)}`))
    sendWebhookEvent(reply('"'.repeat(15)))
    sendWebhookEvent(reply('\x01'.repeat(5)))
    await until(() => calls.length === 3)
    expect(calls.map((c) => c.payload)).toMatchObject([
      { event: 'turn.ended', reply: `Fixed: ${'😀'.repeat(3)}`, truncated: true },
      { reply: '"'.repeat(10), truncated: true },
      { reply: '\x01'.repeat(3), truncated: true },
    ])
  })

  it('sends a turn.ended without a reply, one the driver cut, and an error with its message, capped, and its launch', async () => {
    sendWebhookEvent(turnEnded({ event: { type: 'turn-end', stopReason: 'cancelled' } }))
    // One the driver already cut is reported cut though it fits.
    sendWebhookEvent(turnEnded({ turn: { messageIds: [], stopReason: 'end_turn', reply: { text: 'Fits.', truncated: true } } }))
    // A failed handshake has no conversation yet.
    sendWebhookEvent({ ...failed(`ACP handshake failed: ${'é'.repeat(600)}`), workspaceId: ROUTINE_WS })
    await until(() => calls.length === 3)
    // One the driver followed nothing of has no ids.
    expect(calls[0].payload).toMatchObject({ event: 'turn.ended', messageIds: [], stopReason: 'cancelled' })
    expect(calls[0].payload).not.toHaveProperty('turnId')
    expect(calls[0].payload).not.toHaveProperty('reply')
    expect(calls[0].payload).not.toHaveProperty('truncated')
    expect(calls[1].payload).toMatchObject({ reply: 'Fits.', truncated: true })
    const errored = calls[2]
    expect(errored.headers['x-yaac-event']).toBe('error')
    // A routine's run names its queue entry and routine, and has no title.
    expect(errored.payload).toEqual({
      id: expect.any(String) as string,
      at: NOW,
      event: 'error',
      projectId: PROJECT,
      workspaceId: ROUTINE_WS,
      queuedId: launch.queuedId,
      routineId: launch.routineId,
      sessionId: 'session-1',
      message: `ACP handshake failed: ${'é'.repeat(478)}`,
    })
    expect(launch.routineId).toBeDefined()
    expect(errored.payload.id).not.toBe(calls[0].payload.id)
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

  it('dials an http URL only at loopback addresses it resolved itself, each in turn, at every attempt', async () => {
    await setWebhook(owner, PROJECT, { url: 'http://localhost:8080/hook' })
    // A name with any answer elsewhere is refused before anything is sent;
    // the retry resolves it again. A receiver bound to one address family
    // is reached at the other.
    vi.mocked(lookup)
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.5', family: 4 }] as never)
      .mockResolvedValueOnce([{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }] as never)
    answer = (call) => call.url.includes('[::1]')
      ? Promise.reject(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED ::1:8080') }))
      : Promise.resolve(new Response(null, { status: 204 }))
    sendWebhookEvent(failed('local'))
    await until(() => vi.mocked(lookup).mock.calls.length === 1)
    await settle()
    expect(calls).toEqual([])
    expect((await readWebhook(owner, PROJECT)).webhook?.lastDelivery).toEqual({
      at: NOW, error: 'localhost resolves to 10.0.0.5, which is not a loopback address',
    })
    await vi.advanceTimersByTimeAsync(1_000)
    await until(() => calls.length === 2)
    await settle()
    expect(calls.map((c) => c.url)).toEqual(['http://[::1]:8080/hook', 'http://127.0.0.1:8080/hook'])
    expect(calls[0].headers['x-yaac-signature']).toBe(calls[1].headers['x-yaac-signature'])
    expect(vi.mocked(lookup)).toHaveBeenCalledWith('localhost', { all: true })
    expect((await readWebhook(owner, PROJECT)).webhook?.lastDelivery).toEqual({ at: NOW + 1_000, status: 204 })
  })
})

describe('sendWorkspaceStopped', () => {
  it('sends workspace.stopped once per recorded stop, with the reaper\'s cause when there is one', async () => {
    await applyWorkspaceEvent({
      type: 'workspace-stopped', projectId: PROJECT, workspaceId: ROUTINE_WS,
      cause: { reason: 'oom', detail: 'exit 137' },
    })
    // A second report of the same stop is not a new stop.
    await applyWorkspaceEvent({ type: 'workspace-stopped', projectId: PROJECT, workspaceId: ROUTINE_WS })
    await applyWorkspaceEvent({ type: 'workspace-stopped', projectId: PROJECT, workspaceId: WS })
    await until(() => calls.length === 2)
    await settle()
    expect(calls).toHaveLength(2)
    expect(calls[0].headers['x-yaac-event']).toBe('workspace.stopped')
    expect(calls[0].payload).toEqual({
      id: expect.any(String) as string,
      at: NOW,
      event: 'workspace.stopped',
      projectId: PROJECT,
      workspaceId: ROUTINE_WS,
      queuedId: launch.queuedId,
      routineId: launch.routineId,
      stoppedAt: NOW,
      deathReason: 'oom',
      deathDetail: 'exit 137',
    })
    expect(calls[1].payload).toEqual({
      id: expect.any(String) as string,
      at: NOW,
      event: 'workspace.stopped',
      projectId: PROJECT,
      workspaceId: WS,
      title: 'Fix the flaky test',
      stoppedAt: NOW,
    })
  })

  it('sends one event for concurrent reports of a stop, and one again for the next life\'s stop', async () => {
    const stops = 'ws-stops'
    await recordWorkspaceCreated({ projectId: PROJECT, workspaceId: stops })
    const stop = { type: 'workspace-stopped' as const, projectId: PROJECT, workspaceId: stops }
    // A user's stop racing the reaper's report of the same death.
    await Promise.all([
      applyWorkspaceEvent(stop),
      applyWorkspaceEvent({ ...stop, cause: { reason: 'orphaned' } }),
    ])
    await until(() => calls.length === 1)
    await settle()
    expect(calls).toHaveLength(1)
    // A restart is a new life, whose stop is its own.
    vi.setSystemTime(NOW + 60_000)
    await applyWorkspaceEvent({
      type: 'workspace-life-started', projectId: PROJECT, workspaceId: stops, at: new Date(NOW + 60_000), startSteps: [],
    })
    vi.setSystemTime(NOW + 120_000)
    await applyWorkspaceEvent(stop)
    await until(() => calls.length === 2)
    await settle()
    expect(calls.map((c) => (c.payload.event === 'workspace.stopped' ? c.payload.stoppedAt : undefined)))
      .toEqual([NOW, NOW + 120_000])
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
