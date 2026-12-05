/**
 * The final agent message of an `acp` conversation's turn (its reply),
 * followed live from the lines a connection sends and receives, for the
 * project webhook's `turn.ended` (docs/webhooks.md "The reply").
 *
 * It is taken from the stream rather than acpd's record: the record may
 * already hold the next prompt by the time a reader gets to it, may not
 * yet show the final chunks where it is read over NFS, and is costly to
 * read from the start. The stream is in order, so what came before a
 * turn's end is exactly that turn's.
 *
 * It reads each message on its own and keeps only the message so far and
 * a few flags, so following every connection costs little.
 */

import { ACP, agentRunningReport, fromOtherSession, translateSessionUpdate } from './acp-protocol'
import { MAX_REPLY_UNITS } from './acp-limits'
import { asRecord, asString } from '#lib/narrow'

/** Updates that end the agent's message before them: the user's, a
 *  thought, a tool call and a plan. */
const MESSAGE_BREAKS = new Set([
  'user_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan',
])

/** Updates only a run's own output starts with; see `runEnded`. */
const RUN_STARTS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'plan'])

/** An unfinished line longer than this is skipped. */
const MAX_LINE_CHARS = 32 * 1024 * 1024

export class TurnReply {
  private residual = ''
  /** The main thread's agent text since its last other content, up to
   *  `MAX_REPLY_UNITS`, and whether more was dropped. */
  private text = ''
  private cut = false
  /** Whether the agent last reported itself running. */
  private running = false
  /**
   * claude closes each run with a `usage_update` naming its origin, and
   * may begin another (a background subagent finishing) while it still
   * reports itself running; that run's first output starts a new message,
   * as `AcpProjection` reads it.
   */
  private runEnded = false
  /** A steer the agent took into the running turn, whose run end is not
   *  the turn's. */
  private steered = false
  /** Ids of the steers sent and not yet answered. */
  private readonly steers = new Set<string | number>()
  /** Ids of the prompts sent and not yet answered. */
  private readonly prompts = new Set<string | number>()
  /**
   * The message as the last prompt's reply found it. That reply ends the
   * turn, but the conversation says so only after the rest of its chunk
   * has been read, which may already hold more.
   */
  private atReply: { text: string; cut: boolean } | undefined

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
      this.clearText()
      const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : undefined
      if (msg.method === ACP.sessionSteer) {
        if (id !== undefined) this.steers.add(id)
        continue
      }
      this.atReply = undefined
      this.runEnded = false
      if (id !== undefined) this.prompts.add(id)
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

  /** The reply of the turn that just ended, undefined when it ended on
   *  anything but agent text. `truncated` says text past
   *  `MAX_REPLY_UNITS` was dropped. */
  get reply(): { text: string; truncated: boolean } | undefined {
    const { text, cut } = this.atReply ?? { text: this.text, cut: this.cut }
    const trimmed = text.trim()
    return trimmed === '' ? undefined : { text: trimmed, truncated: cut }
  }

  private receive(msg: Record<string, unknown>): void {
    if (msg.method === undefined) {
      if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return
      if (this.prompts.delete(msg.id)) this.atReply = { text: this.text, cut: this.cut }
      if (this.steers.delete(msg.id) && asRecord(msg.result)?.outcome === 'injected') this.steered = true
      return
    }
    // A subagent's session, or a claude subagent's update in this one,
    // says nothing of the main thread.
    if (fromOtherSession(msg.params, this.sessionId())) return
    const running = agentRunningReport(msg.method, msg.params)
    if (running !== undefined) {
      // A run the agent starts by itself is a new message.
      if (running && !this.running) this.newRun()
      this.running = running
    }
    if (msg.method !== ACP.sessionUpdate) return
    const update = asRecord(asRecord(msg.params)?.update)
    if (asString(asRecord(asRecord(update?._meta)?.claudeCode)?.parentToolUseId) !== undefined) return
    const kind = asString(update?.sessionUpdate)
    if (kind === 'usage_update' && asRecord(asRecord(update?._meta)?.['_claude/origin'])?.kind !== undefined) {
      if (this.steered) this.steered = false
      else this.runEnded = true
      return
    }
    if (kind !== undefined && RUN_STARTS.has(kind) && this.runEnded && this.running) this.newRun()
    if (kind === 'agent_message_chunk') {
      const translated = translateSessionUpdate(msg.params)
      if (translated?.kind !== 'event' || translated.event.type !== 'agent') return
      for (const c of translated.event.content) {
        if (c.type !== 'text') continue
        const room = MAX_REPLY_UNITS - this.text.length
        if (c.text.length <= room) {
          this.text += c.text
          continue
        }
        // Never keep half of a surrogate pair: trimming could free room for
        // the webhook to send it, and a lone surrogate is not valid UTF-8.
        const end = isHighSurrogate(c.text.charCodeAt(room - 1)) ? room - 1 : room
        this.text += c.text.slice(0, end)
        this.cut = true
      }
    } else if (kind !== undefined && MESSAGE_BREAKS.has(kind)) {
      this.clearText()
    }
  }

  /** A run the agent starts by itself is a new message. */
  private newRun(): void {
    this.clearText()
    this.atReply = undefined
    this.runEnded = false
  }

  private clearText(): void {
    this.text = ''
    this.cut = false
  }
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff
}

function parse(line: string): Record<string, unknown> | undefined {
  if (line.trim() === '') return undefined
  try {
    return asRecord(JSON.parse(line))
  } catch {
    return undefined
  }
}
