import { createHmac, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { conversationTitle, getProjectConversations, getProjectWebhook, getWorkspaceRow, queuedLaunchesOf } from '#db'
import type { WorkspaceStop } from '#db'
import type { AcpConversationEvent, TrackedTurn } from '#runtime/agents'
import { errorText, serverLog } from '#lib/log'
import type { FinishedTurn, WebhookDelivery, WebhookEvent } from '@yaac/shared/types'
import { ATTEMPT_TIMEOUT_MS, MESSAGE_CHARS, QUEUE_LIMIT, RETRY_DELAYS_MS, TURN_REPLY_BYTES } from './limits'

/*
 * Sends a project's webhook its agents' events (docs/webhooks.md
 * "Delivery"): one in-memory queue per project, sent in order, each event
 * signed afresh at every attempt and retried a few times. Nothing survives
 * a restart.
 */

interface ProjectQueue {
  /** Each payload is built as its event arrives, so it names the
   *  workspace as it was then, and is awaited in order. Undefined when
   *  there is nothing to send. */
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
  enqueue(event.projectId, (at) => buildPayload(event, at))
}

/** Queue a workspace's recorded stop for its project's webhook, if it has
 *  one. Never throws. */
export function sendWorkspaceStopped(stop: WorkspaceStop): void {
  enqueue(stop.projectId, async (at) => ({
    ...await identity(stop.projectId, stop.workspaceId, at),
    event: 'workspace.stopped',
    stoppedAt: stop.stoppedAt.getTime(),
    ...(stop.cause !== undefined
      ? {
        deathReason: stop.cause.reason,
        ...(stop.cause.detail !== undefined ? { deathDetail: [...stop.cause.detail].slice(0, MESSAGE_CHARS).join('') } : {}),
      }
      : {}),
  }))
}

function enqueue(projectId: string, build: (at: number) => Promise<WebhookEvent>): void {
  const at = Date.now()
  const payload = getProjectWebhook(projectId).then(
    (row) => (row === undefined ? undefined : build(at)),
  ).catch((err: unknown) => {
    serverLog(`[webhooks] could not build the event for project ${projectId}: ${errorText(err)}`)
    return undefined
  })
  let queue = queues.get(projectId)
  if (queue === undefined) {
    queue = { pending: [], sending: false, dropped: new AbortController() }
    queues.set(projectId, queue)
  }
  queue.pending.push(payload)
  if (queue.pending.length > QUEUE_LIMIT) void queue.pending.shift()
  if (!queue.sending) void drain(projectId, queue)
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

/** The fields every event carries: its id, time and the workspace as it is now. */
async function identity(projectId: string, workspaceId: string, at: number) {
  const [title, launches] = await Promise.all([
    workspaceTitle(projectId, workspaceId),
    queuedLaunchesOf([workspaceId]),
  ])
  return {
    id: randomUUID(),
    at,
    projectId,
    workspaceId,
    ...(title !== undefined ? { title } : {}),
    ...launches.get(workspaceId),
  }
}

async function buildPayload(e: AcpConversationEvent, at: number): Promise<WebhookEvent> {
  return {
    ...await identity(e.projectId, e.workspaceId, at),
    sessionId: e.sessionId,
    ...(e.conversationId !== undefined ? { conversationId: e.conversationId } : {}),
    ...(e.event.type === 'turn-end'
      ? { event: 'turn.ended' as const, ...finishedTurn({ messageIds: [], ...e.turn, stopReason: e.event.stopReason }) }
      // By code point, so a character outside the BMP is never cut in half.
      : { event: 'error' as const, message: [...e.event.message].slice(0, MESSAGE_CHARS).join('') }),
  }
}

/** A turn as the webhook and the turns route report it, its reply capped
 *  (`capReply`). */
export function finishedTurn(turn: TrackedTurn): FinishedTurn {
  return {
    ...(turn.turnId !== undefined ? { turnId: turn.turnId } : {}),
    messageIds: turn.messageIds,
    stopReason: turn.stopReason,
    ...(turn.reply !== undefined ? capReply(turn.reply) : {}),
  }
}

/**
 * A turn's reply, cut on a code point so its JSON-escaped form fits
 * `TURN_REPLY_BYTES`: a quote or newline costs two bytes there and other
 * control characters six, so counting raw UTF-8 would not bound the body.
 * `truncated` is set when this or the driver cut it.
 */
function capReply(reply: { text: string; truncated: boolean }): { reply: string; truncated?: true } {
  let bytes = 0
  let end = 0
  for (const ch of reply.text) {
    bytes += Buffer.byteLength(JSON.stringify(ch)) - 2
    if (bytes > TURN_REPLY_BYTES) break
    end += ch.length
  }
  const cut = reply.truncated || end < reply.text.length
  return { reply: reply.text.slice(0, end), ...(cut ? { truncated: true as const } : {}) }
}

/** The title the workspace shows: the user's, its agent's, or the one
 *  generated for it. */
async function workspaceTitle(projectId: string, workspaceId: string): Promise<string | undefined> {
  const row = await getWorkspaceRow(projectId, workspaceId)
  if (row === undefined) return undefined
  const links = (await getProjectConversations(projectId, [workspaceId])).get(workspaceId) ?? []
  return row.title ?? conversationTitle(links) ?? row.generatedTitle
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
    if (dropped.aborted) return
    if (row === undefined) {
      lastDeliveries.delete(projectId)
      return
    }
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
    const targets = await dialUrls(url)
    for (const [i, target] of targets.entries()) {
      try {
        const res = await fetch(target, {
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
        // The next address, as `fetch` itself falls back across them.
        if (i === targets.length - 1 || timeout.signal.aborted || dropped.aborted) throw err
      }
    }
    throw new Error('no address to dial')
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
 * The URLs to try in turn. An `http` one may go only to loopback, so its
 * host is resolved here at every attempt, refused if any address it has is
 * outside loopback, and dialed at each checked address: `fetch` resolving
 * the name itself could reach somewhere else.
 */
async function dialUrls(raw: string): Promise<string[]> {
  const url = new URL(raw)
  if (url.protocol !== 'http:') return [raw]
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
  const addresses = (await lookup(host, { all: true })).map((a) => a.address)
  const outside = addresses.find((a) => !isLoopbackAddress(a))
  if (outside !== undefined) throw new Error(`${host} resolves to ${outside}, which is not a loopback address`)
  return addresses.map((address) => {
    url.hostname = isIP(address) === 6 ? `[${address}]` : address
    return url.href
  })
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
