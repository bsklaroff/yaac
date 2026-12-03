import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTempDataDir, cleanupTempDir } from '@yaac/test-utils/setup'
import { recordTestProject } from '@yaac/test-utils/project-fixture'
import type { ServerError } from '@yaac/shared/errors'
import { closeDb, getDb } from '#db/client'
import { projectWebhooks } from '#db/schema'
import { getProjectWebhook, recordAccessMode, seeTailnetUser } from '#db'
import type { Actor } from '#domain/access'
import { onWebhookChanged, readWebhook, removeWebhook, setWebhook } from '#domain/webhooks'
import { workspaceDelegate } from '#test/support/delegate'

/**
 * A project's webhook setting: who may read, set, rotate and remove it,
 * which URLs it takes, and when it tells the sender its target changed.
 */

const PROJECT = '4dc844ab-ccfc-4d13-8d08-7c1c7fcec557'
const MISSING = '795f3202-b17c-46bc-8d4b-771d8c6c9eaf'

function user(userId: string): Actor {
  return { kind: 'tailnet', userId, login: `${userId}@example.com`, name: userId }
}

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  return p.then(() => undefined, (err: unknown) => (err as ServerError).code)
}

let tmpDir: string
let owner: Actor
let admin: Actor
let member: Actor
let agent: Actor
let changed: string[]

beforeAll(async () => {
  tmpDir = await createTempDataDir()
  await recordAccessMode('tailnet', { admins: ['admin@example.com'] })
  const ownerId = await seeTailnetUser('owner@example.com', 'Owner')
  owner = user(ownerId)
  admin = user(await seeTailnetUser('admin@example.com', 'Admin'))
  member = user(await seeTailnetUser('member@example.com', 'Member'))
  agent = workspaceDelegate(ownerId, 'w1', { projectId: PROJECT })
  await recordTestProject(PROJECT, { owner: ownerId })
  onWebhookChanged((projectId) => { changed.push(projectId) })
})

afterAll(async () => {
  await closeDb()
  await cleanupTempDir(tmpDir)
})

beforeEach(async () => {
  changed = []
  await (await getDb()).delete(projectWebhooks)
})

describe('readWebhook', () => {
  it('answers the URL, never the secret, to the owner and an admin only', async () => {
    expect(await readWebhook(owner, PROJECT)).toEqual({ webhook: null })
    const { secret } = await setWebhook(owner, PROJECT, { url: 'https://example.com/hook' })
    const read = await readWebhook(admin, PROJECT)
    expect(read).toEqual({ webhook: { url: 'https://example.com/hook', createdAt: expect.any(Number) as number, lastDelivery: null } })
    expect(JSON.stringify(read)).not.toContain(secret)
    expect(await codeOf(readWebhook(member, PROJECT))).toBe('FORBIDDEN')
    expect(await codeOf(readWebhook(agent, PROJECT))).toBe('FORBIDDEN')
    expect(await codeOf(readWebhook(owner, MISSING))).toBe('NOT_FOUND')
  })
})

describe('setWebhook', () => {
  it('makes a secret on the first set and on a rotate, keeps it across a URL change, and stores it sealed', async () => {
    const first = await setWebhook(owner, PROJECT, { url: 'https://example.com/a' })
    expect(first.secret).toMatch(/^[0-9a-f]{64}$/)
    const [stored] = await (await getDb()).select().from(projectWebhooks).where(eq(projectWebhooks.projectId, PROJECT))
    expect(stored.sealedSecret).not.toContain(first.secret)
    expect(changed).toEqual([])

    // The same URL again changes nothing the sender holds.
    expect(await setWebhook(owner, PROJECT, { url: 'https://example.com/a' })).not.toHaveProperty('secret')
    expect(changed).toEqual([])

    const moved = await setWebhook(owner, PROJECT, { url: 'https://example.com/b' })
    expect(moved).toEqual({ webhook: expect.objectContaining({ url: 'https://example.com/b' }) as unknown })
    expect((await getProjectWebhook(PROJECT))?.secret).toBe(first.secret)
    expect(changed).toEqual([PROJECT])

    const rotated = await setWebhook(owner, PROJECT, { rotateSecret: true })
    expect(rotated.secret).toMatch(/^[0-9a-f]{64}$/)
    expect(rotated.secret).not.toBe(first.secret)
    expect(rotated.webhook.url).toBe('https://example.com/b')
    expect((await getProjectWebhook(PROJECT))?.secret).toBe(rotated.secret)
    expect(changed).toEqual([PROJECT, PROJECT])
  })

  it('takes https anywhere and http only to loopback, with no userinfo', async () => {
    for (const url of ['https://10.0.0.5:8443/hook', 'http://localhost:9000/x', 'http://127.1/x', 'http://[0::1]/x']) {
      expect(await codeOf(setWebhook(owner, PROJECT, { url })), url).toBeUndefined()
    }
    expect((await readWebhook(owner, PROJECT)).webhook?.url).toBe('http://[::1]/x')
    for (const url of [
      'http://example.com/x', 'http://10.0.0.5/x', 'http://localhost.example.com/x', 'http://[::ffff:127.0.0.1]/x',
      'https://user:pass@example.com/x', 'https://user@example.com/x', 'ftp://example.com/x', 'not a url',
      // Under 2048 characters as typed, over it once percent-encoded.
      `https://example.com/${'é'.repeat(400)}`,
    ]) {
      expect(await codeOf(setWebhook(owner, PROJECT, { url })), url).toBe('VALIDATION')
    }
  })

  it('keeps what it answers when two changes race', async () => {
    const both = await Promise.all([
      setWebhook(owner, PROJECT, { url: 'https://example.com/a' }),
      setWebhook(owner, PROJECT, { url: 'https://example.com/b' }),
    ])
    // Whichever ran first made the secret; the other only moved it.
    const first = both.find((r) => r.secret !== undefined)
    const second = both.find((r) => r.secret === undefined)
    expect(first?.secret).toMatch(/^[0-9a-f]{64}$/)
    expect(await getProjectWebhook(PROJECT)).toMatchObject({ url: second?.webhook.url, secret: first?.secret })

    const [rotated, moved] = await Promise.all([
      setWebhook(owner, PROJECT, { rotateSecret: true }),
      setWebhook(owner, PROJECT, { url: 'https://example.com/c' }),
    ])
    expect(moved.webhook.url).toBe('https://example.com/c')
    expect(await getProjectWebhook(PROJECT)).toMatchObject({ url: 'https://example.com/c', secret: rotated.secret })

    // A URL change racing a remove either lands first, or finds no row and
    // starts a new webhook with a secret of its own.
    const [, set] = await Promise.all([
      removeWebhook(owner, PROJECT),
      setWebhook(owner, PROJECT, { url: 'https://example.com/d' }),
    ])
    expect((await getProjectWebhook(PROJECT))?.secret).toBe(set.secret)
  })

  it('refuses everyone but the owner in person, and a change that names nothing', async () => {
    expect(await codeOf(setWebhook(owner, PROJECT, { rotateSecret: true }))).toBe('VALIDATION')
    await setWebhook(owner, PROJECT, { url: 'https://example.com/a' })
    expect(await codeOf(setWebhook(owner, PROJECT, {}))).toBe('VALIDATION')
    for (const actor of [admin, member, agent]) {
      expect(await codeOf(setWebhook(actor, PROJECT, { url: 'https://evil.example/' }))).toBe('FORBIDDEN')
      expect(await codeOf(setWebhook(actor, PROJECT, { rotateSecret: true }))).toBe('FORBIDDEN')
    }
    expect((await readWebhook(owner, PROJECT)).webhook?.url).toBe('https://example.com/a')
    expect(changed).toEqual([])
  })
})

describe('removeWebhook', () => {
  it('lets the owner or an admin remove it, telling the sender', async () => {
    await setWebhook(owner, PROJECT, { url: 'https://example.com/a' })
    expect(await codeOf(removeWebhook(member, PROJECT))).toBe('FORBIDDEN')
    expect(await codeOf(removeWebhook(agent, PROJECT))).toBe('FORBIDDEN')
    await removeWebhook(admin, PROJECT)
    expect(changed).toEqual([PROJECT])
    expect(await codeOf(removeWebhook(owner, PROJECT))).toBe('NOT_FOUND')

    await setWebhook(owner, PROJECT, { url: 'https://example.com/a' })
    await removeWebhook(owner, PROJECT)
    expect(await readWebhook(owner, PROJECT)).toEqual({ webhook: null })
  })
})

describe('onWebhookChanged', () => {
  it('replaces the one listener', async () => {
    const other: string[] = []
    onWebhookChanged((projectId) => { other.push(projectId) })
    try {
      await setWebhook(owner, PROJECT, { url: 'https://example.com/a' })
      await removeWebhook(owner, PROJECT)
      expect(other).toEqual([PROJECT])
      expect(changed).toEqual([])
    } finally {
      onWebhookChanged((projectId) => { changed.push(projectId) })
    }
  })
})
