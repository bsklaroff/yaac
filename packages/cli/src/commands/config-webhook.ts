import type { WebhookDelivery } from '@yaac/shared/types'
import { api, resolveProject } from '#commands/api'

/**
 * `yaac config webhook <project> [url] [--rotate-secret] [--unset]`: show
 * where the project's agents' events are posted and how the last delivery
 * went, point them at a URL, give the webhook a new signing secret, or
 * remove it (docs/plans/webhooks.md). The secret is printed alone on its
 * own line, and only by the call that made it: the first set, or a rotate.
 */
export async function configWebhook(
  project: string,
  url: string | undefined,
  opts: { rotateSecret?: boolean; unset?: boolean },
): Promise<void> {
  if (opts.unset === true && (url !== undefined || opts.rotateSecret === true)) {
    throw new Error('Pass --unset on its own, with no URL or --rotate-secret.')
  }
  const { id: projectId, name } = await resolveProject(project)
  const webhook = api.project[':projectId'].webhook

  if (opts.unset === true) {
    await webhook.$delete({ param: { projectId } })
    console.log(`${name} no longer posts its agents' events anywhere.`)
    return
  }
  if (url === undefined && opts.rotateSecret !== true) {
    const { webhook: current } = await webhook.$get({ param: { projectId } })
    if (current === null) {
      console.log(`${name} has no webhook.`)
      return
    }
    console.log(`${name} posts its agents' events to ${current.url}.`)
    console.log(`Last delivery: ${formatDelivery(current.lastDelivery)}`)
    return
  }
  const { webhook: set, secret } = await webhook.$put({
    param: { projectId },
    json: { ...(url !== undefined ? { url } : {}), ...(opts.rotateSecret === true ? { rotateSecret: true } : {}) },
  })
  console.log(`${name} now posts its agents' events to ${set.url}.`)
  if (secret !== undefined) {
    console.log('Its new signing secret, shown only this once:')
    console.log(secret)
  }
}

/** The last delivery's outcome: the receiver's status, or why none came. */
function formatDelivery(delivery: WebhookDelivery | null): string {
  if (delivery === null) return 'none since the server started'
  const at = new Date(delivery.at).toISOString().slice(0, 19).replace('T', ' ')
  return 'status' in delivery ? `HTTP ${delivery.status} at ${at} UTC` : `failed at ${at} UTC: ${delivery.error}`
}
