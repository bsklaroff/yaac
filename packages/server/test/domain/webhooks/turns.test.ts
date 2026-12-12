import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createTempDataDir, cleanupTempDir } from '@yaac/test-utils/setup'
import { recordWorkspaceCreated } from '#db/workspace-store'
import { recordConversations } from '#db/conversation-store'
import { closeDb } from '#db/client'
import { acpLogDir } from '@yaac/shared/project-paths'
import { getConversationTurns } from '#domain/webhooks'
import { installFakeWorkspaceDriver } from '#test/support/fake-driver'
import { MAX_ACP_SCAN_BYTES } from '#runtime/agents/acp-log'

/**
 * The turns route's answer, read from a real record on disk: the turns
 * `turn.ended` reported, capped as the webhook caps them, a page at a time,
 * and a refusal for a conversation with no record of its turns.
 */

vi.mock('#domain/webhooks/limits', async (importOriginal) => ({
  ...await importOriginal<object>(),
  TURN_REPLY_BYTES: 20,
  TURNS_PAGE: 2,
}))

const PROJECT = '5a0c2b7e-3d41-4f6a-9b8c-2e1d0f3a4b5c'
const WORKSPACE = 'wt-turns'

let tmpDir: string

beforeEach(async () => {
  installFakeWorkspaceDriver()
  tmpDir = await createTempDataDir()
  await recordWorkspaceCreated({ projectId: PROJECT, workspaceId: WORKSPACE })
  await recordConversations(PROJECT, WORKSPACE, [
    { tool: 'claude', conversationId: 'acp-1', mode: 'acp' },
    { tool: 'claude', conversationId: 'acp-fresh', mode: 'acp' },
    { tool: 'claude', conversationId: 'tui-1', mode: 'tui' },
  ])
})

afterEach(async () => {
  await closeDb()
  await cleanupTempDir(tmpDir)
})

const line = (msg: unknown): string => JSON.stringify(msg)
const prompt = (n: number, text: string, reply: string): string[] => [
  line({ jsonrpc: '2.0', id: `c-${String(n)}`, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text }], _meta: { yaac: { messageId: `m-${String(n)}` } } } }),
  line({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } }),
  line({ jsonrpc: '2.0', id: `c-${String(n)}`, result: { stopReason: 'end_turn' } }),
]

describe('getConversationTurns', () => {
  it('answers the current life\'s finished turns a page at a time, replies capped as the webhook caps them', async () => {
    const dir = acpLogDir(PROJECT, WORKSPACE)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'acp-1.jsonl'), [
      line({ jsonrpc: '2.0', method: '_acpd/life', params: { id: 'life-2', startedAt: '2026-12-01T00:00:00.000Z' } }),
      line({ jsonrpc: '2.0', method: '_acpd/time', params: { at: 5_000 } }),
      ...prompt(1, 'first', 'Done.'),
      ...prompt(2, 'second', 'A reply longer than the twenty bytes a reply may carry.'),
      ...prompt(3, 'third', 'Also done.'),
    ].join('\n') + '\n')

    expect(await getConversationTurns(PROJECT, WORKSPACE, 'acp-1')).toEqual({
      life: 'life-2',
      turns: [
        { seq: 1, turnId: 'm-1', messageIds: ['m-1'], stopReason: 'end_turn', reply: 'Done.', at: 5_000 },
        { seq: 2, turnId: 'm-2', messageIds: ['m-2'], stopReason: 'end_turn', reply: 'A reply longer than ', truncated: true, at: 5_000 },
      ],
      more: true,
    })
    expect(await getConversationTurns(PROJECT, WORKSPACE, 'acp-1', { life: 'life-2', seq: 2 })).toEqual({
      life: 'life-2',
      turns: [{ seq: 3, turnId: 'm-3', messageIds: ['m-3'], stopReason: 'end_turn', reply: 'Also done.', at: 5_000 }],
    })
    // A conversation whose agent has yet to record anything has none.
    expect(await getConversationTurns(PROJECT, WORKSPACE, 'acp-fresh')).toEqual({ turns: [] })
  })

  it('refuses a terminal conversation, one of another workspace, one it does not know, and a record too large to read', async () => {
    await expect(getConversationTurns(PROJECT, WORKSPACE, 'tui-1')).rejects.toMatchObject({ code: 'NOT_SUPPORTED' })
    await expect(getConversationTurns(PROJECT, WORKSPACE, 'nope')).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Another workspace's conversation, record and all, is not this one's:
    // the lookup scopes it, not the path.
    await recordWorkspaceCreated({ projectId: PROJECT, workspaceId: 'wt-other' })
    await recordConversations(PROJECT, 'wt-other', [{ tool: 'claude', conversationId: 'acp-other', mode: 'acp' }])
    const other = acpLogDir(PROJECT, 'wt-other')
    await fs.mkdir(other, { recursive: true })
    await fs.writeFile(path.join(other, 'acp-other.jsonl'), prompt(1, 'first', 'Done.').join('\n') + '\n')
    expect((await getConversationTurns(PROJECT, 'wt-other', 'acp-other')).turns).toHaveLength(1)
    await expect(getConversationTurns(PROJECT, WORKSPACE, 'acp-other')).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // Sparse, so the cap costs no disk.
    const dir = acpLogDir(PROJECT, WORKSPACE)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, 'acp-1.jsonl'), '')
    await fs.truncate(path.join(dir, 'acp-1.jsonl'), MAX_ACP_SCAN_BYTES + 1)
    await expect(getConversationTurns(PROJECT, WORKSPACE, 'acp-1')).rejects.toMatchObject({ code: 'TOO_LARGE' })
  })
})
