import { createHmac, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { conversationTitle, getProjectConversations, getProjectWebhook, getWorkspaceRow, queuedLaunchesOf } from '#db'
import { readAcpPage, type AcpConversationEvent } from '#runtime/agents'
import { errorText, serverLog } from '#lib/log'
import type { AcpEvent } from '@yaac/shared/acp'
import type { WebhookDelivery, WebhookEvent } from '@yaac/shared/types'

/*
 * Sends a project's webhook its agents' events (docs/webhooks.md
 * "Delivery"): one in-memory queue per project, sent in order, each event
 * signed afresh at every attempt and retried a few times. Nothing survives
 * a restart.
 */

/** Events a project's queue holds beyond the one being sent. */
export const QUEUE_LIMIT = 100
/** How long one attempt may take, headers and all. */
const ATTEMPT_TIMEOUT_MS = 10_000
/** The waits before the second and third attempts. */
const RETRY_DELAYS_MS = [1_000, 5_000]
const EXCERPT_CHARS = 500

interface ProjectQueue {
  /** Each payload is built as its event arrives, so it reads the record
   *  then rather than once the agent has moved on, and is awaited in
   *  order. Undefined when there is nothing to send. */
  pending: Promise<WebhookEvent | undefined>[]
  sending: boolean
  /** Aborted when the queue is dropped, which abandons the attempt in
   *  flight and any retry waiting. */
  dropped: AbortController
}

const queues = new Map<string, ProjectQueue>()
const lastDeliveries = new Map<string, WebhookDelivery>()

/** How the last attempt at a project's webhook ended, null before one has
 *  since the server started or the webhook last changed. */
export function lastWebhookDelivery(projectId: string): WebhookDelivery | null {
  return lastDeliveries.get(projectId) ?? null
}

/**
 * Queue a conversation's turn end or error for its project's webhook, if
 * the project has one. Never throws: what fails is logged.
 */
export function sendWebhookEvent(event: AcpConversationEvent): void {
  const at = Date.now()
  const payload = getProjectWebhook(event.projectId).then(
    (row) => (row === undefined ? undefined : buildPayload(event, at)),
  ).catch((err: unknown) => {
    serverLog(`[webhooks] could not build the event for project ${event.projectId}: ${errorText(err)}`)
    return undefined
  })
  let queue = queues.get(event.projectId)
  if (queue === undefined) {
    queue = { pending: [], sending: false, dropped: new AbortController() }
    queues.set(event.projectId, queue)
  }
  queue.pending.push(payload)
  if (queue.pending.length > QUEUE_LIMIT) void queue.pending.shift()
  if (!queue.sending) void drain(event.projectId, queue)
}

/**
 * Forget a project's queued events and abandon the one being sent, for a
 * webhook removed, pointed elsewhere or given a new secret: its owner
 * expects nothing more to go to the old target, and the old secret's
 * signatures would no longer verify.
 */
export function dropWebhookQueue(projectId: string): void {
  queues.get(projectId)?.dropped.abort()
  queues.delete(projectId)
  lastDeliveries.delete(projectId)
}

async function buildPayload(e: AcpConversationEvent, at: number): Promise<WebhookEvent> {
  const [title, launches, excerpt] = await Promise.all([
    workspaceTitle(e.projectId, e.workspaceId),
    queuedLaunchesOf([e.workspaceId]),
    e.event.type === 'turn-end' && e.conversationId !== undefined
      ? turnExcerpt({ projectId: e.projectId, workspaceId: e.workspaceId, conversationId: e.conversationId })
      : undefined,
  ])
  return {
    id: randomUUID(),
    at,
    projectId: e.projectId,
    workspaceId: e.workspaceId,
    ...(title !== undefined ? { title } : {}),
    ...launches.get(e.workspaceId),
    sessionId: e.sessionId,
    ...(e.conversationId !== undefined ? { conversationId: e.conversationId } : {}),
    ...(e.event.type === 'turn-end'
      ? { event: 'turn.ended' as const, stopReason: e.event.stopReason, ...(excerpt !== undefined ? { excerpt } : {}) }
      : { event: 'error' as const, message: e.event.message }),
  }
}

/** The title the workspace shows: the user's, its agent's, or the one
 *  generated for it. */
async function workspaceTitle(projectId: string, workspaceId: string): Promise<string | undefined> {
  const row = await getWorkspaceRow(projectId, workspaceId)
  if (row === undefined) return undefined
  const links = (await getProjectConversations(projectId, [workspaceId])).get(workspaceId) ?? []
  return row.title ?? conversationTitle(links) ?? row.generatedTitle
}

/** Content kinds that end the agent's message before them. */
const MESSAGE_BREAKS = new Set<AcpEvent['type']>(['user', 'thought', 'tool', 'plan'])

/**
 * The start of the turn's final agent message (docs/webhooks.md "The
 * excerpt"), read from the last page of the conversation's record: the
 * main thread's last run of agent text after its last other content.
 */
async function turnExcerpt(record: { projectId: string; workspaceId: string; conversationId: string }): Promise<string | undefined> {
  const { events } = await readAcpPage(record)
  let message = ''
  for (const e of events) {
    if ('thread' in e && e.thread !== undefined) continue
    if (e.type === 'agent') {
      for (const c of e.content) if (c.type === 'text') message += c.text
    } else if (MESSAGE_BREAKS.has(e.type)) {
      message = ''
    }
  }
  const trimmed = message.trim()
  // By code point, so a character outside the BMP is never cut in half.
  return trimmed === '' ? undefined : [...trimmed].slice(0, EXCERPT_CHARS).join('')
}

async function drain(projectId: string, queue: ProjectQueue): Promise<void> {
  queue.sending = true
  try {
    for (let next = queue.pending.shift(); next !== undefined; next = queue.pending.shift()) {
      const payload = await next
      if (queue.dropped.signal.aborted) return
      if (payload !== undefined) await deliver(projectId, payload, queue.dropped.signal)
    }
  } catch (err) {
    serverLog(`[webhooks] delivery for project ${projectId} failed: ${errorText(err)}`)
  } finally {
    queue.sending = false
    // So a project whose agents run with no webhook keeps no queue.
    if (queue.pending.length === 0 && queues.get(projectId) === queue) queues.delete(projectId)
  }
}

/** Send one event, retrying a network error, a 5xx or a 429. */
async function deliver(projectId: string, payload: WebhookEvent, dropped: AbortSignal): Promise<void> {
  const body = JSON.stringify(payload)
  for (let attempt = 0; ; attempt++) {
    // Read at each attempt rather than held, so a project deleted under its
    // queue (which fires no change) stops here.
    const row = await getProjectWebhook(projectId)
    if (dropped.aborted || row === undefined) return
    if (row.secret === undefined) {
      lastDeliveries.set(projectId, { at: Date.now(), error: 'the webhook secret could not be decrypted; rotate it' })
      return
    }
    const outcome = await post(row.url, row.secret, payload, body, dropped)
    if (dropped.aborted) return
    lastDeliveries.set(projectId, { at: Date.now(), ...outcome })
    const retryable = 'error' in outcome || outcome.status >= 500 || outcome.status === 429
    const delay = RETRY_DELAYS_MS[attempt]
    if (retryable && delay !== undefined) {
      await sleep(delay, dropped)
      continue
    }
    if ('error' in outcome || outcome.status >= 300) {
      serverLog(`[webhooks] project ${projectId} did not deliver ${payload.event} ${payload.id}: ${
        'error' in outcome ? outcome.error : `HTTP ${String(outcome.status)}`}`)
    }
    return
  }
}

/** One POST of `body`, signed now. Never follows a redirect. */
async function post(
  url: string,
  secret: string,
  payload: WebhookEvent,
  body: string,
  dropped: AbortSignal,
): Promise<{ status: number } | { error: string }> {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), ATTEMPT_TIMEOUT_MS)
  try {
    const t = String(Math.floor(Date.now() / 1000))
    const signature = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')
    const res = await fetch(await dialUrl(url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Yaac-Event': payload.event,
        'X-Yaac-Delivery': payload.id,
        'X-Yaac-Signature': `t=${t},v1=${signature}`,
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.any([dropped, timeout.signal]),
    })
    await res.body?.cancel()
    return { status: res.status }
  } catch (err) {
    if (timeout.signal.aborted) return { error: `no answer within ${String(ATTEMPT_TIMEOUT_MS / 1000)} s` }
    // fetch says only "fetch failed"; its cause says why.
    const reason = err instanceof Error && err.cause instanceof Error ? err.cause : err
    return { error: reason instanceof Error ? reason.message : String(reason) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The URL to dial. An `http` one may go only to loopback, so its host is
 * resolved here at every attempt and the address checked is the one
 * dialed: `fetch` resolving the name itself could reach somewhere else.
 */
async function dialUrl(raw: string): Promise<string> {
  const url = new URL(raw)
  if (url.protocol !== 'http:') return raw
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
  const { address } = await lookup(host)
  if (!isLoopbackAddress(address)) {
    throw new Error(`${host} resolves to ${address}, which is not a loopback address`)
  }
  url.hostname = isIP(address) === 6 ? `[${address}]` : address
  return url.href
}

function isLoopbackAddress(address: string): boolean {
  return address === '::1' || (isIP(address) === 4 && address.startsWith('127.'))
}

function sleep(ms: number, dropped: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    dropped.addEventListener('abort', done, { once: true })
    function done(): void {
      clearTimeout(timer)
      dropped.removeEventListener('abort', done)
      resolve()
    }
  })
}
