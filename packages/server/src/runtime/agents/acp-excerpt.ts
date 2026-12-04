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
 *
 * It reads each message on its own and keeps no conversation state beyond
 * the message so far, so following every connection costs little.
 */

import { ACP, agentRunningReport, fromOtherSession, translateSessionUpdate } from './acp-protocol'
import { asRecord, asString } from '#lib/narrow'

/** How much of the message is kept, in code points. */
const TURN_EXCERPT_CHARS = 500

/** Updates that end the agent's message before them: the user's, a
 *  thought, a tool call and a plan. */
const MESSAGE_BREAKS = new Set([
  'user_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan',
])

/** An unfinished line longer than this is skipped. */
const MAX_LINE_CHARS = 32 * 1024 * 1024

export class TurnExcerpt {
  private residual = ''
  /** The main thread's agent text since its last other content, kept to a
   *  little past what the excerpt takes. */
  private message = ''
  /** Whether the agent last reported itself running. */
  private running = false
  /** Ids of the prompts sent and not yet answered. */
  private readonly prompts = new Set<string | number>()
  /**
   * The message as the last prompt's reply found it. That reply ends the
   * turn, but the conversation says so only after the rest of its chunk
   * has been read, which may already hold more.
   */
  private atReply: string | undefined

  /** `sessionId` answers the conversation's own session once known, so a
   *  subagent's session can be told apart. */
  constructor(private readonly sessionId: () => string | undefined) {}

  /** A line this connection wrote, which is always whole. */
  sent(data: string): void {
    for (const line of data.split('\n')) {
      const msg = parse(line)
      if (msg === undefined) continue
      if (msg.method !== ACP.sessionPrompt && msg.method !== ACP.sessionSteer) continue
      // A message to the agent ends what it was saying.
      this.message = ''
      if (msg.method !== ACP.sessionPrompt) continue
      this.atReply = undefined
      if (typeof msg.id === 'string' || typeof msg.id === 'number') this.prompts.add(msg.id)
    }
  }

  /** Data as it was received, in pieces of any size. */
  received(chunk: string): void {
    const lines = (this.residual + chunk).split('\n')
    const rest = lines.pop() ?? ''
    this.residual = rest.length > MAX_LINE_CHARS ? '' : rest
    for (const line of lines) {
      const msg = parse(line)
      if (msg !== undefined) this.receive(msg)
    }
  }

  /** The excerpt of the turn that just ended, undefined when it ended on
   *  anything but agent text. */
  get excerpt(): string | undefined {
    const text = (this.atReply ?? this.message).trim()
    return text === '' ? undefined : [...text].slice(0, TURN_EXCERPT_CHARS).join('')
  }

  private receive(msg: Record<string, unknown>): void {
    if (msg.method === undefined) {
      if ((typeof msg.id === 'string' || typeof msg.id === 'number') && this.prompts.delete(msg.id)) {
        this.atReply = this.message
      }
      return
    }
    // A subagent's session, or a claude subagent's update in this one,
    // says nothing of the main thread.
    if (fromOtherSession(msg.params, this.sessionId())) return
    const running = agentRunningReport(msg.method, msg.params)
    if (running !== undefined) {
      // A run the agent starts by itself is a new message.
      if (running && !this.running) {
        this.message = ''
        this.atReply = undefined
      }
      this.running = running
    }
    if (msg.method !== ACP.sessionUpdate) return
    const update = asRecord(asRecord(msg.params)?.update)
    if (asString(asRecord(asRecord(update?._meta)?.claudeCode)?.parentToolUseId) !== undefined) return
    const kind = asString(update?.sessionUpdate)
    if (kind === 'agent_message_chunk') {
      const translated = translateSessionUpdate(msg.params)
      if (translated?.kind !== 'event' || translated.event.type !== 'agent') return
      for (const c of translated.event.content) {
        if (c.type === 'text' && this.message.length < TURN_EXCERPT_CHARS * 4) this.message += c.text
      }
    } else if (kind !== undefined && MESSAGE_BREAKS.has(kind)) {
      this.message = ''
    }
  }
}

function parse(line: string): Record<string, unknown> | undefined {
  if (line.trim() === '') return undefined
  try {
    return asRecord(JSON.parse(line))
  } catch {
    return undefined
  }
}
