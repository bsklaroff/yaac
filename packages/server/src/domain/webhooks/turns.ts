import { listWorkspaceConversations } from '#db'
import { readAcpTurns } from '#runtime/agents'
import { ServerError } from '@yaac/shared/errors'
import type { ConversationTurns } from '@yaac/shared/types'
import { finishedTurn } from './delivery'
import { TURNS_PAGE } from './limits'

/*
 * The turns route (docs/webhooks.md "Reconciling"): the way a webhook
 * receiver catches up on turns whose `turn.ended` it never got.
 */

/**
 * The finished turns of an `acp` conversation's current agent life, oldest
 * first, read from acpd's record through the tracker the webhook follows
 * live, each numbered by its place in the life (`seq`). With `after`, only
 * those past it, when the conversation is still in that life; a cursor of
 * an earlier life lists the current one from its first turn, which the
 * answer's `life` tells the caller. At most `TURNS_PAGE` at once.
 *
 * Earlier lives are rebuilt from the tool's own history, which keeps no
 * ids, so they are not answered. A `tui` conversation has no record of its
 * turns, and a record past the scan cap is never read; both are refused
 * rather than answered empty, since an empty list would read as no turn
 * having finished.
 */
export async function getConversationTurns(
  projectId: string,
  workspaceId: string,
  conversationId: string,
  after?: { life: string; seq: number },
): Promise<ConversationTurns> {
  const link = (await listWorkspaceConversations(projectId, workspaceId)).find((l) => l.conversationId === conversationId)
  if (link === undefined) throw new ServerError('NOT_FOUND', `conversation ${conversationId} not found`)
  if (link.mode === 'tui') {
    throw new ServerError('NOT_SUPPORTED', `conversation ${conversationId} runs in a terminal, whose turns are not recorded; only a chat (acp) conversation's are`)
  }
  const read = await readAcpTurns({ projectId, workspaceId, conversationId }, { ...(after !== undefined ? { after } : {}), limit: TURNS_PAGE })
  if (read === 'too-large') {
    throw new ServerError('TOO_LARGE', `conversation ${conversationId}'s record is too large to read its turns`)
  }
  return {
    ...(read.life !== undefined ? { life: read.life.id } : {}),
    turns: read.turns.map((t) => ({ seq: t.seq, ...finishedTurn(t), ...(t.at !== undefined ? { at: t.at } : {}) })),
    ...(read.more ? { more: true as const } : {}),
  }
}
