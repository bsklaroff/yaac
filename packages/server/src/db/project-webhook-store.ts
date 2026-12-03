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
  return { ...toRow(row), secret }
}

/** A row's plain fields; the caller fills in the secret. */
function toRow(row: typeof projectWebhooks.$inferSelect): ProjectWebhookRow {
  return { projectId: row.projectId, url: row.url, secret: undefined, createdAt: row.createdAt }
}

/**
 * Store a project's webhook URL, and its secret when one is given, in one
 * statement, answering the row it wrote. Without a secret only an existing
 * row's URL changes, answered without its secret, and undefined means there
 * was no row.
 */
export async function saveProjectWebhook(projectId: string, url: string, secret?: string): Promise<ProjectWebhookRow | undefined> {
  const db = await getDb()
  if (secret === undefined) {
    const [row] = await db.update(projectWebhooks).set({ url })
      .where(eq(projectWebhooks.projectId, projectId)).returning()
    return row && toRow(row)
  }
  const sealedSecret = await symmetricEncrypt({ key: await secretConfig(), data: secret })
  const [row] = await db.insert(projectWebhooks).values({ projectId, url, sealedSecret })
    .onConflictDoUpdate({ target: projectWebhooks.projectId, set: { url, sealedSecret } })
    .returning()
  return { ...toRow(row), secret }
}

/** Remove a project's webhook. False when it had none. */
export async function deleteProjectWebhook(projectId: string): Promise<boolean> {
  const db = await getDb()
  const rows = await db.delete(projectWebhooks).where(eq(projectWebhooks.projectId, projectId))
    .returning({ projectId: projectWebhooks.projectId })
  return rows.length > 0
}
