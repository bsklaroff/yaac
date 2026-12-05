import { listWorkspaceConversations } from '#db'
import { readAcpLife, readAcpTurns } from '#runtime/agents'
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
 * first, as `turn.ended` reported them: read from acpd's record through the
 * tracker the webhook follows live. With `after`, only those after the turn
 * it names; a cursor the life does not hold (one from an earlier life)
 * starts from the life's first turn, and `life` tells the caller so. At
 * most `TURNS_PAGE` at once.
 *
 * Earlier lives are rebuilt from the tool's own history, which keeps no
 * ids, so they are not answered. A `tui` conversation has no record and no
 * turns to report, which is refused as unsupported rather than answered
 * empty, since an empty list would read as no turn having finished.
 */
export async function getConversationTurns(
  projectId: string,
  workspaceId: string,
  conversationId: string,
  after?: string,
): Promise<ConversationTurns> {
  const link = (await listWorkspaceConversations(projectId, workspaceId)).find((l) => l.conversationId === conversationId)
  if (link === undefined) throw new ServerError('NOT_FOUND', `conversation ${conversationId} not found`)
  if (link.mode === 'tui') {
    throw new ServerError('NOT_SUPPORTED', `conversation ${conversationId} runs in a terminal, whose turns are not recorded; only a chat (acp) conversation's are`)
  }
  const ref = { projectId, workspaceId, conversationId }
  const [life, { turns, more }] = await Promise.all([
    readAcpLife(ref),
    readAcpTurns(ref, { ...(after !== undefined ? { after } : {}), limit: TURNS_PAGE }),
  ])
  return {
    ...(life !== undefined ? { life: life.id } : {}),
    turns: turns.map((t) => ({ ...finishedTurn(t), ...(t.at !== undefined ? { at: t.at } : {}) })),
    ...(more ? { more: true as const } : {}),
  }
}
