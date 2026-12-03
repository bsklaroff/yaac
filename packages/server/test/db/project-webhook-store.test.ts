import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTempDataDir, cleanupTempDir } from '@yaac/test-utils/setup'
import { recordTestProject } from '@yaac/test-utils/project-fixture'
import { getDb, closeDb } from '#db/client'
import { projectWebhooks, projects } from '#db/schema'
import { deleteProjectWebhook, getProjectWebhook, saveProjectWebhook } from '#db'
import { forgetSecretConfig } from '#db/secret-key'

const PROJ = '4dc844ab-ccfc-4d13-8d08-7c1c7fcec557'

/**
 * Webhook rows: one per project, the secret sealed at rest and opened on
 * the way out, gone with the project.
 */

let tmpDir: string

beforeAll(async () => {
  tmpDir = await createTempDataDir()
})

afterAll(async () => {
  await closeDb()
  await cleanupTempDir(tmpDir)
})

beforeEach(async () => {
  await (await getDb()).delete(projects)
  await recordTestProject(PROJ, { repo: false })
  forgetSecretConfig()
})

describe('saveProjectWebhook', () => {
  it('seals the secret, changes the URL alone when given none, and answers what it wrote', async () => {
    expect(await saveProjectWebhook(PROJ, 'https://a.example/')).toBeUndefined()
    expect(await saveProjectWebhook(PROJ, 'https://a.example/', 'secret-1')).toMatchObject({ url: 'https://a.example/', secret: 'secret-1' })
    const [stored] = await (await getDb()).select().from(projectWebhooks).where(eq(projectWebhooks.projectId, PROJ))
    expect(stored.sealedSecret).not.toContain('secret-1')

    expect(await saveProjectWebhook(PROJ, 'https://b.example/')).toMatchObject({ url: 'https://b.example/', secret: undefined })
    expect(await getProjectWebhook(PROJ)).toMatchObject({ url: 'https://b.example/', secret: 'secret-1', createdAt: stored.createdAt })
    await saveProjectWebhook(PROJ, 'https://b.example/', 'secret-2')
    expect((await getProjectWebhook(PROJ))?.secret).toBe('secret-2')
  })
})

describe('getProjectWebhook', () => {
  it('reads none as undefined, a secret that will not open as absent, and none once the project is gone', async () => {
    expect(await getProjectWebhook(PROJ)).toBeUndefined()
    await saveProjectWebhook(PROJ, 'https://a.example/', 'secret-1')
    await (await getDb()).update(projectWebhooks).set({ sealedSecret: 'garbage' })
    expect(await getProjectWebhook(PROJ)).toMatchObject({ url: 'https://a.example/', secret: undefined })
    await (await getDb()).delete(projects).where(eq(projects.id, PROJ))
    expect(await getProjectWebhook(PROJ)).toBeUndefined()
  })
})

describe('deleteProjectWebhook', () => {
  it('answers whether there was one', async () => {
    await saveProjectWebhook(PROJ, 'https://a.example/', 'secret-1')
    expect(await deleteProjectWebhook(PROJ)).toBe(true)
    expect(await deleteProjectWebhook(PROJ)).toBe(false)
  })
})
