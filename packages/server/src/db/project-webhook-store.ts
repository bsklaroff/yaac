import { eq } from 'drizzle-orm'
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto'
import { getDb } from './client'
import { projectWebhooks } from './schema'
import { secretConfig } from './secret-key'
import { serverLog } from '#lib/log'

/**
 * Each project's webhook row, its secret sealed like a run secret. Who may
 * read or change one is decided in `#domain/webhooks`. A secret that will
 * not open is logged and read as undefined, so the webhook still shows and
 * its owner can rotate it.
 */

export interface ProjectWebhookRow {
  projectId: string
  url: string
  /** Undefined when the sealed secret will not open. */
  secret: string | undefined
  createdAt: Date
}

/** A project's webhook, or undefined when it has none. */
export async function getProjectWebhook(projectId: string): Promise<ProjectWebhookRow | undefined> {
  const db = await getDb()
  const [row] = await db.select().from(projectWebhooks).where(eq(projectWebhooks.projectId, projectId))
  if (!row) return undefined
  let secret: string | undefined
  try {
    secret = await symmetricDecrypt({ key: await secretConfig(), data: row.sealedSecret })
  } catch (err) {
    serverLog(`[secrets] the webhook secret of project ${projectId} could not be decrypted `
      + `(${err instanceof Error ? err.message : String(err)}); rotate it in project settings`)
  }
  return { projectId, url: row.url, secret, createdAt: row.createdAt }
}

/**
 * Store a project's webhook URL, and its secret when one is given. A
 * project with no webhook yet must be given a secret.
 */
export async function saveProjectWebhook(projectId: string, url: string, secret?: string): Promise<void> {
  const db = await getDb()
  if (secret === undefined) {
    const rows = await db.update(projectWebhooks).set({ url })
      .where(eq(projectWebhooks.projectId, projectId)).returning({ projectId: projectWebhooks.projectId })
    if (!rows[0]) throw new Error(`project ${projectId} has no webhook to change`)
    return
  }
  const sealedSecret = await symmetricEncrypt({ key: await secretConfig(), data: secret })
  await db.insert(projectWebhooks).values({ projectId, url, sealedSecret })
    .onConflictDoUpdate({ target: projectWebhooks.projectId, set: { url, sealedSecret } })
}

/** Remove a project's webhook. False when it had none. */
export async function deleteProjectWebhook(projectId: string): Promise<boolean> {
  const db = await getDb()
  const rows = await db.delete(projectWebhooks).where(eq(projectWebhooks.projectId, projectId))
    .returning({ projectId: projectWebhooks.projectId })
  return rows.length > 0
}
