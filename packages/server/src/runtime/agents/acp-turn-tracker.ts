/**
 * Follows an `acp` conversation's turns from the JSON-RPC lines between the
 * server and the agent, for the project webhook's `turn.ended`
 * (docs/webhooks.md): where each turn ends, its final agent message (its
 * reply), and the ids that pair it with the messages that went into it.
 *
 * The ACP driver feeds it the stream live. The stream rather than acpd's
 * record: the record may already hold the next prompt by the time a reader
 * gets to it, may not yet show the final chunks where it is read over NFS,
 * and is costly to read from the start. The stream is in order, so what
 * came before a turn's end is exactly that turn's.
 *
 * The turns route feeds it a whole record instead (`recorded`). The record
 * holds each direction in the same order as the stream, but not the two
 * against each other: the stream has a line the server writes when it is
 * written, and the record when acpd reads it, so what the agent sends in
 * between comes after it on one and before it on the other. Where a turn's
 * boundary crosses such a line the two can name and split it differently
 * (docs/webhooks.md "Reconciling").
 *
 * It reads each message on its own and keeps only the message so far, the
 * requests awaiting replies and a few flags, so following every connection
 * costs little.
 */

import type { AcpStopReason } from '@yaac/shared/acp'
import { ACP, ACPD, agentRunningReport, fromOtherSession, messageIdOf, toStopReason, translateSessionUpdate } from './acp-protocol'
import { MAX_REPLY_UNITS } from './acp-limits'
import { asRecord, asString } from '#lib/narrow'
import { serverLog } from '#lib/log'

/**
 * A finished turn. `messageIds` are the server's ids (`messageMeta`) of the
 * prompt that opened it and of every steer the agent took into it, in the
 * order sent. `turnId` is the id of the message that opened it, or for a
 * run claude started by itself `run:` and the `runId` of the first task
 * notification that closed a run in it; absent when neither is known
 * (docs/webhooks.md "Pairing replies"). The prefix keeps a run's id, which
 * the agent chooses, from ever equalling a message's. `reply` is absent
 * when it ended on anything but agent text, and `truncated` says text past
 * `MAX_REPLY_UNITS` was dropped.
 */
export interface TrackedTurn {
  turnId?: string
  messageIds: string[]
  stopReason: AcpStopReason
  reply?: { text: string; truncated: boolean }
}

/** Updates that end the agent's message before them: the user's, a
 *  thought, a tool call and a plan. */
const MESSAGE_BREAKS = new Set([
  'user_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan',
])

/** Updates only a run's own output starts with; see `runEnded`. */
const RUN_STARTS = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'plan'])

/** The requests of the server's that move a turn, as a record holds them. */
const SENT_METHODS: ReadonlySet<string> = new Set([
  ACP.sessionNew, ACP.sessionLoad, ACP.sessionPrompt, ACP.sessionSteer, ACP.sessionCancel,
])

/** An unfinished line longer than this is skipped. */
const MAX_LINE_CHARS = 32 * 1024 * 1024

type RequestId = string | number

export class TurnTracker {
  private residual = ''
  /** The conversation's own session, as its handshake names it, so a
   *  subagent's session can be told apart. */
  private named: string | undefined
  /** The `session/new` awaiting its reply, which names the session. */
  private sessionNew: RequestId | undefined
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
  /** The steers sent and not yet answered, with their message ids. */
  private readonly steers = new Map<RequestId, string | undefined>()
  /** The prompts sent and not yet answered, with their message ids. */
  private readonly prompts = new Map<RequestId, string | undefined>()
  /**
   * The message as the last prompt's reply found it. That reply ends the
   * turn, but the agent may report itself idle only after more lines.
   */
  private atReply: { text: string; cut: boolean } | undefined
  /** The running turn's ids; see `TrackedTurn`. */
  private messageIds: string[] = []
  private openedBy: string | undefined
  private runId: string | undefined
  /** How the turn ended: its prompt's reply, as `AcpConversation.endTurn`
   *  reads it, or `cancelled` when the agent exited. */
  private stopReason: AcpStopReason = 'end_turn'
  /** The turns this tracker closed since `takeEnded` last took them. */
  private closed: TrackedTurn[] = []

  /** `sessionId` answers the conversation's session where no handshake
   *  passes by, as on a reattach. */
  constructor(private readonly sessionId: () => string | undefined = () => undefined) {}

  /** A line this connection wrote, which is always whole. */
  sent(data: string): void {
    for (const line of data.split('\n')) {
      const msg = parse(line)
      if (msg !== undefined) this.step(() => this.send(msg))
    }
  }

  /** Data as it was received, in pieces of any size. */
  received(chunk: string): void {
    const lines = (this.residual + chunk).split('\n')
    const rest = lines.pop() ?? ''
    this.residual = rest.length > MAX_LINE_CHARS ? '' : rest
    for (const line of lines) {
      const msg = parse(line)
      if (msg !== undefined) this.step(() => this.receive(msg))
    }
  }

  /**
   * A message of acpd's record, which holds both directions: what the
   * server sends is told by its method, and every reply is read as one to
   * the server's requests, whose ids never collide with the agent's (the
   * server's carry a prefix). Answers the turn it ended, if any.
   */
  recorded(msg: Record<string, unknown>): TrackedTurn | undefined {
    const sent = typeof msg.method === 'string' && SENT_METHODS.has(msg.method)
    const closed = this.closed.length
    this.step(() => (sent ? this.send(msg) : this.receive(msg)))
    return this.closed.length > closed ? this.closed.pop() : undefined
  }

  /**
   * The turn the conversation just ended, for its `turn-end`. The
   * conversation decides where a turn ends, and can see fewer ends than
   * this tracker: it ends a prompt's turn only once the read holding the
   * reply has been handled, so a run the agent starts later in that read
   * joins the turn. So every turn closed since the last call is merged into
   * one: all their message ids, the first id known to name one, and the last
   * reply. A turn still running is the next one, which the conversation is
   * about to start, and stays out. Ids gathered while idle (a steer taken
   * just after a close) join the merged turn, and with nothing closed the
   * turn as it stands is the one (a turn already running when this
   * connection attached, whose prompt it never saw).
   */
  takeEnded(): TrackedTurn {
    const parts = this.closed
    this.closed = []
    if (parts.length === 0 || (!this.working && (this.messageIds.length > 0 || this.runId !== undefined))) {
      parts.push(this.snapshot())
      this.resetTurn()
    }
    const turnId = parts.find((p) => p.turnId !== undefined)?.turnId
    const last = parts[parts.length - 1]
    return {
      ...(turnId !== undefined ? { turnId } : {}),
      messageIds: parts.flatMap((p) => p.messageIds),
      stopReason: last.stopReason,
      ...(last.reply !== undefined ? { reply: last.reply } : {}),
    }
  }

  /** Whether a prompt of ours is unanswered or the agent reports itself
   *  running, as `AcpConversation.isBusy` decides it. */
  private get working(): boolean {
    return this.prompts.size > 0 || this.running
  }

  /**
   * Apply one line, and close the turn if it ended it. A fault is logged
   * and costs only this line, never the lines after it in the same read.
   */
  private step(apply: () => void): void {
    const was = this.working
    try {
      apply()
    } catch (err) {
      serverLog(`[server] turn tracker: could not follow a line: ${String(err)}`)
    }
    if (!was || this.working) return
    this.closed.push(this.snapshot())
    this.resetTurn()
  }

  private snapshot(): TrackedTurn {
    const turnId = this.openedBy ?? (this.runId !== undefined ? `run:${this.runId}` : undefined)
    const reply = this.reply
    return {
      ...(turnId !== undefined ? { turnId } : {}),
      messageIds: [...this.messageIds],
      stopReason: this.stopReason,
      ...(reply !== undefined ? { reply } : {}),
    }
  }

  /** Forget a closed turn's ids and reply, so none leak into the next. */
  private resetTurn(): void {
    this.messageIds = []
    this.openedBy = undefined
    this.runId = undefined
    this.atReply = undefined
    this.stopReason = 'end_turn'
  }

  /** The reply as it stands: the message as the last prompt's reply found
   *  it, or else the message so far. */
  private get reply(): { text: string; truncated: boolean } | undefined {
    const { text, cut } = this.atReply ?? { text: this.text, cut: this.cut }
    const trimmed = text.trim()
    return trimmed === '' ? undefined : { text: trimmed, truncated: cut }
  }

  private send(msg: Record<string, unknown>): void {
    const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : undefined
    switch (msg.method) {
      case ACP.sessionNew:
        this.sessionNew = id
        return
      case ACP.sessionLoad:
        this.named = asString(asRecord(msg.params)?.sessionId) ?? this.named
        return
      case ACP.sessionCancel:
        // As `AcpConversation.cancel`: with no prompt running, the
        // adapter's report is dropped.
        if (this.prompts.size === 0) this.running = false
        return
      case ACP.sessionSteer:
        // A message to the agent ends what it was saying.
        this.clearText()
        if (id !== undefined) this.steers.set(id, messageIdOf(msg.params))
        return
      case ACP.sessionPrompt: {
        this.clearText()
        this.atReply = undefined
        this.runEnded = false
        const messageId = messageIdOf(msg.params)
        if (messageId !== undefined) {
          this.messageIds.push(messageId)
          // A prompt sent while the agent runs on its own joins that turn;
          // the turn is still named for a message, which pairs better than
          // a run the client never saw begin.
          this.openedBy ??= messageId
        }
        if (id !== undefined) this.prompts.set(id, messageId)
        return
      }
    }
  }

  private receive(msg: Record<string, unknown>): void {
    if (msg.method === undefined) {
      if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return
      if (msg.id === this.sessionNew) {
        this.sessionNew = undefined
        this.named = asString(asRecord(msg.result)?.sessionId) ?? this.named
      }
      if (this.prompts.delete(msg.id)) {
        this.atReply = { text: this.text, cut: this.cut }
        // As `AcpConversation.runTurn`: a refused prompt drops the adapter's
        // report, and keeps the stop reason the turn had.
        if (msg.error !== undefined) this.running = false
        else this.stopReason = toStopReason(asRecord(msg.result)?.stopReason)
      }
      if (this.steers.has(msg.id)) {
        const messageId = this.steers.get(msg.id)
        this.steers.delete(msg.id)
        const outcome = asRecord(msg.result)?.outcome
        if (outcome === 'injected') {
          this.steered = true
          if (messageId !== undefined) this.messageIds.push(messageId)
        } else if (outcome === 'startedNewTurn') {
          // The agent began a turn for it, as `AcpConversation.steer` reads
          // it, which is a new message as any run it starts itself is.
          if (!this.running) this.newRun()
          this.running = true
          if (messageId !== undefined) {
            this.messageIds.push(messageId)
            this.openedBy ??= messageId
          }
        }
      }
      return
    }
    if (msg.method === ACPD.exit) {
      // The agent exited, and its turn with it.
      this.prompts.clear()
      this.steers.clear()
      this.running = false
      this.stopReason = 'cancelled'
      return
    }
    // A subagent's session, or a claude subagent's update in this one,
    // says nothing of the main thread.
    if (fromOtherSession(msg.params, this.named ?? this.sessionId())) return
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
    const origin = asRecord(asRecord(update?._meta)?.['_claude/origin'])
    if (kind === 'usage_update' && origin?.kind !== undefined) {
      // A run a background task woke closes naming it; the first such run
      // names a turn no message opened.
      const runId = origin.kind === 'task-notification' ? asString(origin.runId) : undefined
      if (runId !== undefined && this.working) this.runId ??= runId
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
