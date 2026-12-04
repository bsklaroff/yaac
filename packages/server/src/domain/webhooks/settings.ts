import { randomBytes } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { deleteProjectWebhook, getProjectWebhook, saveProjectWebhook, type ProjectWebhookRow } from '#db'
import { ServerError } from '@yaac/shared/errors'
import type { ProjectWebhook, ProjectWebhookResponse, ProjectWebhookSet } from '@yaac/shared/types'
import { authorizeProject, requireAdmin, type Actor } from '#domain/access'
import { createKeyedMutex } from '#lib/keyed-mutex'
import { lastWebhookDelivery } from './delivery'

/*
 * A project's webhook setting (docs/webhooks.md "Trust"). Only the
 * project's owner, in person, sets or rotates it, since a delegate that
 * could would have the server post its conversation anywhere. An admin
 * may read and remove any project's, so a departed user's feed can be cut
 * off without them.
 */

/** Runs each project's changes one at a time, so a change decided on a
 *  read is written before the next one reads. */
const serially = createKeyedMutex()

/** Fired after a webhook is removed, sent somewhere else or given a new
 *  secret, so events queued for the old target are dropped. */
let changeListener: ((projectId: string) => void) | undefined

/**
 * Register the handler fired when a project's webhook stops being the one
 * events were queued for: removed, its URL changed, or its secret rotated.
 * Not fired when the project itself is removed and its row cascades.
 * Single listener.
 */
export function onWebhookChanged(fn: (projectId: string) => void): void {
  changeListener = fn
}

/** The webhook's owner in person, or else an admin in person. */
async function authorizeOwnerOrAdmin(actor: Actor, projectId: string): Promise<void> {
  try {
    await authorizeProject(actor, projectId)
  } catch (err) {
    if (!(err instanceof ServerError) || err.code !== 'FORBIDDEN') throw err
    await requireAdmin(actor).catch(() => { throw err })
  }
}

function toWire(row: ProjectWebhookRow): ProjectWebhook {
  return { url: row.url, createdAt: row.createdAt.getTime(), lastDelivery: lastWebhookDelivery(row.projectId) }
}

/**
 * `localhost` or a literal loopback address. The URL parser has already
 * lowercased the host and normalized IP literals (`127.1`, `[0::1]`).
 */
function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || (isIPv4(hostname) && hostname.startsWith('127.'))
}

/** The longest URL kept, as stored: the parser percent-encodes what it
 *  is given, so the input can grow several times over. */
const MAX_URL_LENGTH = 2048

/**
 * Check a webhook URL: `https` to anywhere, `http` only to loopback, and
 * no userinfo, since the URL is shown to admins and quoted in delivery
 * errors. Answers it normalized.
 */
function checkUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ServerError('VALIDATION', `"${raw}" is not a URL`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new ServerError('VALIDATION', 'a webhook URL cannot carry a user name or password')
  }
  if (url.href.length > MAX_URL_LENGTH) {
    throw new ServerError('VALIDATION', `a webhook URL is at most ${MAX_URL_LENGTH.toString()} characters once encoded`)
  }
  if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))) return url.href
  throw new ServerError('VALIDATION', 'a webhook URL must be https, or http to localhost or a loopback address')
}

/** A project's webhook, or null when it has none: its owner's to read, or
 *  an admin's. */
export async function readWebhook(actor: Actor, projectId: string): Promise<ProjectWebhookResponse> {
  await authorizeOwnerOrAdmin(actor, projectId)
  const row = await getProjectWebhook(projectId)
  return { webhook: row ? toWire(row) : null }
}

/**
 * Set a project's webhook URL, rotate its secret, or both, as its owner
 * in person. A project's first webhook needs a URL, and gets a secret,
 * answered this once, as a rotate's is.
 */
export async function setWebhook(
  actor: Actor,
  projectId: string,
  change: { url?: string; rotateSecret?: boolean },
): Promise<ProjectWebhookSet> {
  await authorizeProject(actor, projectId)
  const url = change.url === undefined ? undefined : checkUrl(change.url)
  return serially(projectId, async () => {
    const existing = await getProjectWebhook(projectId)
    if (!existing && url === undefined) {
      throw new ServerError('VALIDATION', 'this project has no webhook yet: give it a URL')
    }
    if (url === undefined && change.rotateSecret !== true) {
      throw new ServerError('VALIDATION', 'give the webhook a URL, or ask for a new secret')
    }
    const secret = !existing || change.rotateSecret === true ? randomBytes(32).toString('hex') : undefined
    const target = url ?? (existing as ProjectWebhookRow).url
    const row = await saveProjectWebhook(projectId, target, secret)
    if (!row) throw new ServerError('NOT_FOUND', `project ${projectId} has no webhook`)
    if (existing && (secret !== undefined || target !== existing.url)) changeListener?.(projectId)
    return { webhook: toWire(row), ...(secret !== undefined ? { secret } : {}) }
  })
}

/** Remove a project's webhook, as its owner or an admin. */
export async function removeWebhook(actor: Actor, projectId: string): Promise<void> {
  await authorizeOwnerOrAdmin(actor, projectId)
  await serially(projectId, async () => {
    if (!await deleteProjectWebhook(projectId)) {
      throw new ServerError('NOT_FOUND', `project ${projectId} has no webhook`)
    }
    changeListener?.(projectId)
  })
}
