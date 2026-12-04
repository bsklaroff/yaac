/**
 * The start of the final agent message of an `acp` conversation's turn,
 * followed live from the lines a connection sends and receives, for the
 * project webhook's `turn.ended` (docs/webhooks.md "The excerpt").
 *
 * It is taken from the stream rather than acpd's record: the record may
 * already hold the next prompt by the time a reader gets to it, may not
 * yet show the final chunks where it is read over NFS, and is costly to
 * read from the start. The stream is in order, so what came before a
 * turn's end is exactly that turn's.
 */

import { RecordProjection } from './acp-log'
import { ACP } from './acp-protocol'
import type { AcpEvent } from '@yaac/shared/acp'

/** How much of the message is kept, in code points. */
const TURN_EXCERPT_CHARS = 500

/** Content kinds that end the agent's message before them, and the start
 *  of a run the agent began by itself. */
const MESSAGE_BREAKS = new Set<AcpEvent['type']>(['user', 'thought', 'tool', 'plan', 'agent-turn'])

/** An unfinished line longer than this is skipped. */
const MAX_LINE_CHARS = 32 * 1024 * 1024

export class TurnExcerpt {
  private readonly projection = new RecordProjection()
  private residual = ''
  /** The main thread's agent text since its last other content, kept to a
   *  little past what the excerpt takes. */
  private message = ''
  /** Ids of the prompts sent and not yet answered. */
  private readonly prompts = new Set<string | number>()
  /**
   * The message as the last prompt's reply found it. That reply ends the
   * turn, but the conversation says so only after the rest of its chunk
   * has been read, which may already hold more.
   */
  private atReply: string | undefined

  /** A line this connection wrote, which is always whole. */
  sent(data: string): void {
    for (const line of data.split('\n')) if (line !== '') this.line(line, 'sent')
  }

  /** Data as it was received, in pieces of any size. */
  received(chunk: string): void {
    const lines = (this.residual + chunk).split('\n')
    const rest = lines.pop() ?? ''
    this.residual = rest.length > MAX_LINE_CHARS ? '' : rest
    for (const line of lines) if (line !== '') this.line(line, 'received')
  }

  /** The excerpt of the turn that just ended, undefined when it ended on
   *  anything but agent text. */
  get excerpt(): string | undefined {
    const text = (this.atReply ?? this.message).trim()
    return text === '' ? undefined : [...text].slice(0, TURN_EXCERPT_CHARS).join('')
  }

  private line(line: string, direction: 'sent' | 'received'): void {
    let msg: { id?: unknown; method?: unknown } | undefined
    try {
      msg = JSON.parse(line) as typeof msg
    } catch {
      return
    }
    const id = typeof msg?.id === 'string' || typeof msg?.id === 'number' ? msg.id : undefined
    if (direction === 'sent' && msg?.method === ACP.sessionPrompt && id !== undefined) {
      this.prompts.add(id)
      this.atReply = undefined
    }
    for (const e of this.projection.line(line)) this.follow(e)
    if (direction === 'received' && msg?.method === undefined && id !== undefined && this.prompts.delete(id)) {
      this.atReply = this.message
    }
  }

  private follow(e: AcpEvent): void {
    if ('thread' in e && e.thread !== undefined) return
    if (e.type === 'agent') {
      for (const c of e.content) {
        if (c.type === 'text' && this.message.length < TURN_EXCERPT_CHARS * 4) this.message += c.text
      }
    } else if (MESSAGE_BREAKS.has(e.type)) {
      this.message = ''
      if (e.type === 'agent-turn') this.atReply = undefined
    }
  }
}
