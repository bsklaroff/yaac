/**
 * The `acp` driver: a coding agent speaking the Agent Client Protocol
 * (JSON-RPC over stdio) instead of rendering a TUI (docs/agent-modes.md).
 *
 * The agent still runs in a tmux window so it survives a closed tab, a
 * dropped relay or a server restart. A streamd `ctrl` stream would kill its
 * child on disconnect, and a PTY would corrupt the protocol, so the window
 * runs `acpd`, which owns the agent's stdio and republishes it on a UNIX
 * socket that can be attached and detached freely:
 *
 *     tmux window                                   this driver
 *     ┌─────────────────────────────┐               ┌──────────────────┐
 *     │ acpd ── stdio ── ACP agent  │               │ AcpConversation  │
 *     │   └── /tmp/yaac-acp/<w>.sock│◄─socket dial──┤ (JSON-RPC peer)  │
 *     └─────────────────────────────┘               └──────────────────┘
 *
 * Because a conversation is still a tmux window, launch, restart,
 * window-close teardown and session GC work unchanged; the webapp just
 * renders a chat pane instead of attaching a PTY.
 *
 * Status is `running` while a `session/prompt` is in flight or the adapter
 * reports itself working (which covers turns it starts on its own, except
 * under opencode), `waiting` otherwise. Across reconnects acpd's record tells whether the old
 * connection's turn is still running.
 */

import { StringDecoder } from 'node:string_decoder'
import type { StreamChild, WorkspacePaths } from '#drivers/contract'
import { workspaceDriver } from '#drivers/driver'
import fs from 'node:fs/promises'
import path from 'node:path'
import { acpLogDir } from '@yaac/shared/project-paths'
import { serverLog } from '#lib/log'
import { shellQuote } from '#lib/shell'
import { AcpConversation } from './acp-client'
import { readAcpRecovery, readRecordedSessionNew } from './acp-log'
import { type JsonRpcTransport } from './acp-jsonrpc'
import { ControlModeConnection } from './control-mode'
import { TurnTracker, type TrackedTurn } from './acp-turn-tracker'
import {
  acpHandshakeHold,
  acpRefusal,
  dropAcpQueues,
  parkAcpQueue,
  refuseAcpHandle,
  registerAcpConversation,
  takeAcpQueue,
  unregisterAcpConversation,
  whenAcpConversation,
} from './acp-registry'
import { acpAdapterFor, acpModelIsProtocol } from './acp-adapters'
import { assertLaunchableModel } from './agent-command'
import type {
  AgentConnectDeps,
  AgentConnection,
  AgentDriver,
  AgentLaunchSpec,
  AgentObservation,
  DrivenWorkspace,
  LiveAgent,
  WatchedSession,
} from './drivers'
import { conversationIdSchema, type AgentTool, type PermissionMode } from '@yaac/shared/types'
import type { AcpEventInit } from '@yaac/shared/acp'

/**
 * One session's acpd socket inside the workspace, named for its tmux window
 * so a reattach can find it from the window list. The directory comes from the driver (`WorkspacePaths.acpSockDir`)
 * because one fixed path is safe per pod but not shared by host processes.
 */
function acpSockPath(paths: Pick<WorkspacePaths, 'acpSockDir'>, handle: string): string {
  return `${paths.acpSockDir}/${handle}.sock`
}

/** One conversation's ACP log inside the workspace, named for the
 *  conversation rather than its window (see `launchCmd`). */
function acpLogPath(paths: Pick<WorkspacePaths, 'acpLogDir'>, name: string): string {
  return `${paths.acpLogDir}/${name}.jsonl`
}

/**
 * Delay before re-dialing a window whose acpd dropped the dial or never
 * bound its socket while the dial waited for it. Until a dial lands there is no
 * handshake, conversation id, row or chat pane, and session create waits on
 * it to deliver the initial prompt.
 */
const ATTACH_RETRY_MS = 1_000

/**
 * Re-dials of one window before it waits for the heartbeat's re-list. A
 * window failing this often is broken (acpd crashed, socket gone).
 *
 * Generous because giving up early delays a real conversation by a whole
 * heartbeat, while ten extra dials are cheap. A healthy window is
 * attachable in milliseconds; this is headroom for a loaded gVisor node.
 */
export const MAX_FAST_ATTACH_ATTEMPTS = 10

/** How long `deliverPrompt` waits for a conversation to finish its handshake
 *  before refusing the message. Generous: it covers an adapter's cold start. */
const PROMPT_ATTACH_TIMEOUT_MS = 60_000

/**
 * Pane option holding `<pane pid>:<session id>` once a fresh conversation's
 * `session/new` answers. A reattach needs the id, which a conversation not
 * yet recorded has no row to recover from after a server restart; the pane
 * outlives the server.
 */
const SESSION_PANE_OPTION = '@yaac-acp-session'

/**
 * What the window of an agent whose tool is not signed in prints as it is
 * stopped, so its log, which its pane offers once the agent exits, says why.
 * Fixed text, since it is passed through a shell.
 */
const SIGNED_OUT_NOTICE = '[yaac] the agent stopped: its tool is not signed in. '
  + 'Sign it in (yaac auth update), then resume this session.'

/** Every open connection, so a recorded posture change reaches the one
 *  driving that session. */
const openConnections = new Set<AcpConnection>()

/**
 * A turn ending or an error in an `acp` conversation, with the session it
 * belongs to. `conversationId` is absent until the handshake has given
 * one. A turn's end carries what `TurnTracker` followed of it: its ids
 * and its final agent message.
 */
export interface AcpConversationEvent {
  projectId: string
  workspaceId: string
  sessionId: string
  conversationId?: string
  event: Extract<AcpEventInit, { type: 'turn-end' | 'error' }>
  turn?: TrackedTurn
}

let conversationEventListener: ((event: AcpConversationEvent) => void) | undefined

/**
 * Register the handler fired as any `acp` conversation this server drives
 * ends a turn or reports an error, including the notices a refused model,
 * mode or effort switch raises. Single listener.
 */
export function onAcpConversationEvent(fn: (event: AcpConversationEvent) => void): void {
  conversationEventListener = fn
}

/**
 * Wrap a streamd `ctrl` stream as the JSON-RPC peer's transport. `ctrl`
 * carries newline-delimited JSON with no framing of its own. `turn`
 * follows every line in both directions, each received line before the
 * peer takes it, so a turn's end has been seen there by the time the
 * conversation says so; a fault there is logged and never reaches the
 * stream.
 */
function ctrlTransport(child: StreamChild, turn: TurnTracker): JsonRpcTransport {
  const follow = (step: () => void): void => {
    try {
      step()
    } catch (err) {
      serverLog(`[server] acp-driver: the turn tracker could not follow a line: ${String(err)}`)
    }
  }
  // Chunks split on TCP boundaries, possibly mid-character. Decoding each
  // chunk alone would silently corrupt multi-byte characters inside JSON
  // strings; StringDecoder holds the incomplete tail.
  const decoder = new StringDecoder('utf8')
  return {
    write: (data) => {
      follow(() => turn.sent(data))
      child.stdin?.write(data)
    },
    onData: (cb) => child.stdout?.on('data', (chunk) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
      for (const piece of text.split(/(?<=\n)/)) {
        follow(() => turn.received(piece))
        cb(piece)
      }
    }),
    onClose: (cb) => {
      child.on('exit', () => cb('ctrl stream closed'))
      child.on('error', (err) => cb(`ctrl stream error: ${String(err)}`))
    },
    close: () => {
      child.kill('SIGTERM')
    },
  }
}

/** One live conversation this connection is driving. */
interface Attached {
  handle: string
  tool: AgentTool
  /** Its session as last read. */
  session: WatchedSession
  /**
   * Its posture: the session's, then followed through
   * `setAcpPermissionMode`. Read synchronously when an ask arrives.
   */
  posture: PermissionMode
  /** The window's process when attached; a respawn replaces it. */
  panePid: string
  /** Undefined only briefly, between registration and construction (see
   *  `attach`). */
  conversation?: AcpConversation
  child: StreamChild
  conversationId?: string
  model?: string
  modelName?: string
  modeId?: string
  effort?: string
}

/**
 * One workspace's `acp` sessions, tracked through a tmux control-mode client
 * of its own (`ControlModeConnection`): a window added or closed, or an
 * agent exiting, is pushed as a notification.
 */
class AcpConnection extends ControlModeConnection {
  private readonly attached = new Map<string, Attached>()
  /** Pending re-dials, by handle; see `ATTACH_RETRY_MS`. */
  private readonly retries = new Map<string, NodeJS.Timeout>()
  /** Consecutive attaches per handle that did not survive until the next
   *  re-list; see `MAX_FAST_ATTACH_ATTEMPTS`. */
  private readonly attachFailures = new Map<string, number>()
  /** Windows whose agent is not signed in (`stopSignedOut`), by handle, with
   *  the pane process that refused, so the window is not dialed again. */
  private readonly signedOut = new Map<string, string>()
  private syncing: Promise<void> | null = null
  private syncAgain = false
  private readonly readSessions: () => Promise<WatchedSession[]>
  /** The `acp` sessions by window, as last read. */
  private sessions = new Map<string, WatchedSession>()

  constructor(session: DrivenWorkspace, sink: (obs: AgentObservation) => void, deps: AgentConnectDeps) {
    super(session, sink, deps, 'acp-driver')
    this.readSessions = deps.sessions ?? (() => Promise.resolve([]))
    openConnections.add(this)
    this.start()
  }

  /** acp panes carry only death subscriptions. */
  protected onSubscription(): void {}

  /** Follow a session's recorded posture (`setAcpPermissionMode`). */
  setPosture(window: string, posture: PermissionMode): void {
    const entry = this.attached.get(window)
    if (entry !== undefined) entry.posture = posture
  }

  /**
   * Reconcile held conversations against the workspace's `acp` session
   * windows: attach new ones and drop those whose window is gone or whose
   * agent exited.
   *
   * Serialized: overlapping passes would dial a window twice, and acpd
   * would displace whichever client held the live handshake. A call during
   * a pass runs one more after it.
   */
  protected sync(): Promise<void> {
    if (this.syncing) {
      this.syncAgain = true
      return this.syncing
    }
    this.syncing = (async () => {
      try {
        do {
          this.syncAgain = false
          await this.syncOnce()
        } while (this.syncAgain && !this.done)
      } finally {
        this.syncing = null
      }
    })()
    return this.syncing
  }

  private async syncOnce(): Promise<void> {
    const [listed, sessions] = await Promise.all([
      this.send(`list-windows -t yaac -F '#{window_name}\t#{pane_id}\t#{pane_dead}`
        + `\t#{pane_pid}\t#{${SESSION_PANE_OPTION}}'`),
      this.readSessions().catch(() => undefined),
    ])
    if (this.done) return
    if (sessions !== undefined) {
      this.sessions = new Map(sessions.filter((s) => s.mode === 'acp').map((s) => [s.window, s]))
    }
    const windows = listed.split('\n').flatMap((line) => {
      const [handle = '', paneId = '', dead, pid = '', live = ''] = line.split('\t')
      const session = this.sessions.get(handle)
      // Only session windows run acpd; terminals do not.
      if (session === undefined) return []
      // Only a conversation minted by the pane's current process; a respawn
      // keeps the option but replaces the process.
      const livePid = live.slice(0, live.indexOf(':'))
      const liveSession = livePid !== '' && livePid === pid ? live.slice(livePid.length + 1) : undefined
      return [{ handle, session, paneId, pid, dead: dead === '1', liveSession }]
    })

    // Still attached at a re-list means the attach held, not a dial that
    // bounced before acpd bound its socket.
    for (const handle of this.attached.keys()) this.attachFailures.delete(handle)
    const live = new Map(windows.map((w) => [w.handle, w]))
    for (const [handle, entry] of [...this.attached]) {
      const w = live.get(handle)
      if (w === undefined) this.detach(entry, 'window closed')
      else if (w.dead) this.detach(entry, 'agent exited')
      // A respawned agent's old stream normally closes and says so, but one
      // that died silently would hold the window's name forever, so the new
      // acpd would never be dialed. Handled like that close.
      else if (w.pid !== entry.panePid) this.detach(entry, 'agent respawned', { keepQueue: true })
      else entry.session = w.session
    }
    // A resumed window runs a new agent, which may since have been signed in.
    for (const [handle, pid] of [...this.signedOut]) {
      if (live.get(handle)?.pid === pid) continue
      this.signedOut.delete(handle)
      refuseAcpHandle(this.session.projectId, this.session.workspaceId, handle, undefined)
    }
    // A new window with a vanished one's name is a new conversation.
    for (const handle of [...this.attachFailures.keys()]) {
      if (live.has(handle)) continue
      this.attachFailures.delete(handle)
      clearTimeout(this.retries.get(handle))
      this.retries.delete(handle)
    }

    for (const w of windows) {
      await this.watchPaneDeath(w.paneId)
      if (this.done) return
    }

    // A queue parked for a conversation whose window is gone has no taker.
    // Without the sessions that cannot be told, so nothing is dropped.
    if (sessions !== undefined) {
      dropAcpQueues(this.session.projectId, this.session.workspaceId, new Set(
        windows.flatMap((w) => (w.session.conversationId === undefined ? [] : [w.session.conversationId])),
      ))
    }
    for (const w of windows) {
      if (w.dead || this.attached.has(w.handle) || this.retries.has(w.handle) || this.signedOut.has(w.handle)) continue
      this.attach(w.handle, w.session, w.session.conversationId ?? w.liveSession, { paneId: w.paneId, pid: w.pid })
    }
    this.publishAgents()
  }

  /** Re-dial a window after `ATTACH_RETRY_MS`, up to the fast-attempt cap. */
  private retry(handle: string): void {
    if (this.done || this.retries.has(handle)) return
    const failures = (this.attachFailures.get(handle) ?? 0) + 1
    this.attachFailures.set(handle, failures)
    if (failures >= MAX_FAST_ATTACH_ATTEMPTS) return
    this.retries.set(handle, setTimeout(() => {
      this.retries.delete(handle)
      void this.resync()
    }, ATTACH_RETRY_MS))
  }

  /**
   * Stop an agent whose adapter answered its handshake that its tool must be
   * signed in first. It would answer every re-dial the same, so its acpd is
   * stopped instead: the pane stays dead and the session lists as exited,
   * which alerts the user, and its Resume starts a new agent once the tool
   * is signed in. Whoever waits for its conversation is told why at once.
   */
  private stopSignedOut(handle: string, tool: AgentTool, pane: { paneId: string; pid: string }, reason: string): void {
    this.signedOut.set(handle, pane.pid)
    refuseAcpHandle(this.session.projectId, this.session.workspaceId, handle,
      `${tool} is not signed in: its ACP adapter refused to start a conversation (${reason.slice(0, 200)}). `
      + 'Sign it in with `yaac auth update`, then start it again.')
    if (!/^\d+$/.test(pane.pid)) return
    void this.send(`run-shell -t ${pane.paneId} 'echo "${SIGNED_OUT_NOTICE}" >#{pane_tty}; kill ${pane.pid}'`)
      .catch((err: unknown) => {
        this.log(`[server] acp-driver ${this.session.workspaceId}/${handle}: could not stop the signed-out agent: ${String(err)}`)
      })
  }

  private attach(
    handle: string,
    session: WatchedSession,
    resumeSessionId: string | undefined,
    pane: { paneId: string; pid: string },
  ): void {
    const { tool } = session
    let child: StreamChild
    try {
      // A raw duplex to the socket, which waits for acpd to bind it, so a
      // new window's dial connects as soon as acpd listens rather than after
      // `ATTACH_RETRY_MS`. The endpoint is a UNIX socket so it stays out of
      // the auto-forward port scan.
      const paths = workspaceDriver().workspacePaths(this.session.jobName)
      child = this.dial(this.session, { socket: acpSockPath(paths, handle) })
    } catch (err) {
      this.log(`[server] acp-driver ${this.session.workspaceId}/${handle}: dial failed: ${String(err)}`)
      this.retry(handle)
      return
    }

    // Register the entry before constructing the conversation: a transport
    // failing during construction calls `onDown` synchronously, and `detach`
    // must find the entry.
    const entry: Attached = { handle, tool, session, posture: session.permissionMode, panePid: pane.pid, child }
    const panePid = pane.pid !== '' ? { panePid: pane.pid } : {}
    this.attached.set(handle, entry)
    const turn = new TurnTracker(() => entry.conversationId)
    const profile = acpAdapterFor(tool)
    // Messages the previous connection to this conversation still had queued.
    const queue = resumeSessionId === undefined
      ? []
      : takeAcpQueue(this.session.projectId, this.session.workspaceId, resumeSessionId)
    entry.conversation = new AcpConversation({
      transport: ctrlTransport(child, turn),
      setupHold: () => acpHandshakeHold(this.session.projectId, this.session.workspaceId),
      queue,
      cwd: path.posix.join(workspaceDriver().workspacePaths(this.session.jobName).workspaceDir, session.cwd),
      sessionCwd: session.cwd,
      tailFile: async (file, bytes) => (await workspaceDriver().exec(
        this.session.jobName,
        `tail -c ${String(bytes)} -- ${shellQuote(file)}`,
        { maxAttempts: 1, timeout: this.commandTimeoutMs },
      )).stdout,
      permissionMode: () => entry.posture,
      onEvent: (event) => {
        if (event.type !== 'turn-end' && event.type !== 'error') return
        const ended = event.type === 'turn-end' ? turn.takeEnded() : undefined
        conversationEventListener?.({
          projectId: this.session.projectId,
          workspaceId: this.session.workspaceId,
          sessionId: entry.session.sessionId,
          ...(entry.conversationId !== undefined ? { conversationId: entry.conversationId } : {}),
          event,
          ...(ended !== undefined ? { turn: ended } : {}),
        })
      },
      // Read at each handshake, from the session as last listed.
      effort: () => Promise.resolve(entry.session.effort),
      profile,
      // Without one the adapter runs its own default, for pi possibly a
      // provider whose key the proxy does not swap.
      ...(acpModelIsProtocol(profile) ? { launchModel: () => Promise.resolve(entry.session.model) } : {}),
      // A handshake an earlier connection began may have opened the session
      // already; its record is still under the name acpd was launched with.
      ...(resumeSessionId === undefined ? {
        recordedSessionNew: () => readRecordedSessionNew({
          projectId: this.session.projectId, workspaceId: this.session.workspaceId, conversationId: session.sessionId,
        }),
      } : {}),
      ...(resumeSessionId !== undefined ? {
        resumeSessionId,
        // Only a recorded conversation can be mid-turn on attach, and only
        // it has a record to read.
        recover: () => readAcpRecovery({
          projectId: this.session.projectId, workspaceId: this.session.workspaceId, conversationId: resumeSessionId,
        }),
      } : {}),
      onSessionId: (conversationId) => {
        // The agent mints the id, and it is later joined into paths and a
        // launch line, so a malformed one is not recorded.
        if (!conversationIdSchema.safeParse(conversationId).success) {
          this.log(`[server] acp-driver ${this.session.workspaceId}/${handle}: not recording malformed id ${JSON.stringify(conversationId.slice(0, 200))}`)
          return
        }
        entry.conversationId = conversationId
        // acpd opened the record before the id existed; rename it.
        void adoptLog(this.session, resumeSessionId ?? session.sessionId, conversationId, this.log)
        void this.send(`set-option -p -t ${pane.paneId} ${SESSION_PANE_OPTION} '${pane.pid}:${conversationId}'`)
          .catch((err: unknown) => {
            this.log(`[server] acp-driver ${this.session.workspaceId}/${handle}: could not note the session on its pane: ${String(err)}`)
          })
        if (entry.conversation) {
          registerAcpConversation(this.session.projectId, this.session.workspaceId, { handle, conversationId, ...panePid }, entry.conversation)
        }
        // The registry reconciler turns this into the conversation's row.
        this.publishAgents()
      },
      onModel: (model, name) => {
        entry.model = model
        entry.modelName = name
        this.publishAgents()
      },
      onModeId: (modeId) => {
        entry.modeId = modeId
        this.publishAgents()
      },
      onEffort: (effort) => {
        entry.effort = effort
        this.publishAgents()
      },
      onStatus: () => {
        const status = entry.conversation?.status
        if (status !== undefined) this.sink({ kind: 'status', handle, status })
      },
      onDown: (reason, { signedOut = false } = {}) => {
        // Unless the adapter refused, only this conversation's stream
        // dropped, and acpd still holds its agent (or has yet to bind). A
        // re-dial attaches without a handshake.
        this.log(`[server] acp-driver ${this.session.workspaceId}/${handle}: ${reason}`)
        this.detach(entry, reason, { keepQueue: true })
        if (signedOut) this.stopSignedOut(handle, tool, pane, reason)
        else this.retry(handle)
      },
    })
    // A synchronous failure above already detached; do not re-publish it.
    if (!this.attached.has(handle)) return
    entry.conversationId = resumeSessionId
    registerAcpConversation(this.session.projectId, this.session.workspaceId, {
      handle,
      ...(resumeSessionId !== undefined ? { conversationId: resumeSessionId } : {}),
      ...panePid,
    }, entry.conversation)
  }

  /**
   * `keepQueue` is for a dropped connection: acpd keeps the agent, so the
   * conversation that replaces this one sends what was queued. A closed
   * window ends the conversation, and its queue with it. A workspace stop
   * parks too; the status watcher retiring it discards what was parked
   * (`dropAcpQueues`).
   */
  private detach(entry: Attached, reason: string, { keepQueue = false } = {}): void {
    if (!this.attached.has(entry.handle)) return
    this.attached.delete(entry.handle)
    unregisterAcpConversation(this.session.projectId, this.session.workspaceId, {
      handle: entry.handle,
      ...(entry.conversationId !== undefined ? { conversationId: entry.conversationId } : {}),
    })
    if (keepQueue && entry.conversation !== undefined && entry.conversationId !== undefined) {
      parkAcpQueue(this.session.projectId, this.session.workspaceId, entry.conversationId, entry.conversation.takeQueue())
    }
    entry.conversation?.close()
    this.log(`[server] acp-driver ${this.session.workspaceId}/${entry.handle}: detached (${reason})`)
  }

  private publishAgents(): void {
    if (this.done) return
    const agents: LiveAgent[] = [...this.attached.values()].map((e) => ({
      handle: e.handle,
      tool: e.tool,
      ...(e.conversationId !== undefined ? { conversationId: e.conversationId } : {}),
      ...(e.model !== undefined ? { model: e.model } : {}),
      ...(e.modelName !== undefined ? { modelName: e.modelName } : {}),
      ...(e.modeId !== undefined ? { reportedMode: e.modeId } : {}),
      ...(e.effort !== undefined ? { reportedEffort: e.effort } : {}),
    }))
    this.sink({ kind: 'live-agents', agents })
    // A newly attached conversation has had no turn boundary yet, so publish
    // its status. Skip unclassified ones (handshaking or recovering):
    // guessing `waiting` would mark a working agent as wanting attention.
    // They publish through `onStatus` once known.
    for (const e of this.attached.values()) {
      const status = e.conversation?.status
      if (status === undefined) continue
      this.sink({ kind: 'status', handle: e.handle, status })
    }
  }

  protected cleanup(): void {
    openConnections.delete(this)
    for (const timer of this.retries.values()) clearTimeout(timer)
    this.retries.clear()
    for (const handle of this.signedOut.keys()) refuseAcpHandle(this.session.projectId, this.session.workspaceId, handle, undefined)
    // The watcher reconnects after a `down`, so this parks like a dropped
    // conversation; only the watcher knows whether the workspace stopped.
    for (const entry of [...this.attached.values()]) this.detach(entry, 'connection closed', { keepQueue: true })
  }
}

/**
 * Rename a fresh conversation's record from its launch name (its session's
 * id) to the id the agent minted. A rename keeps acpd's open descriptor
 * writing to the same file; a no-op on a resume. The id was validated by
 * `onSessionId`, and `rename` never follows its last segment, so a planted
 * link is moved or replaced, never written through.
 */
async function adoptLog(
  session: DrivenWorkspace,
  provisional: string,
  conversationId: string,
  log: (msg: string) => void,
): Promise<void> {
  if (provisional === conversationId) return
  const dir = acpLogDir(session.projectId, session.workspaceId)
  try {
    await fs.rename(path.join(dir, `${provisional}.jsonl`), path.join(dir, `${conversationId}.jsonl`))
  } catch (err) {
    // Only costs this conversation its history on the next attach.
    log(`[server] acp-driver ${session.workspaceId}: could not adopt log for ${conversationId}: ${String(err)}`)
  }
}

/**
 * Follow a session's recorded posture change (`session-reported`) in the
 * connection driving it, which decides from it who answers an ask.
 */
export function setAcpPermissionMode(
  projectId: string,
  workspaceId: string,
  window: string,
  permissionMode: PermissionMode,
): void {
  for (const c of openConnections) {
    if (c.session.projectId === projectId && c.session.workspaceId === workspaceId) c.setPosture(window, permissionMode)
  }
}

export const acpDriver: AgentDriver = {
  mode: 'acp',

  /**
   * The tmux window's command: acpd supervising the tool's ACP adapter, with
   * the socket named for the window. Per-adapter argv and env come from the
   * adapter profile. The string is embedded in a single-quoted
   * `respawn-window '<cmd>'`, so it has no quotes beyond those escaped
   * inside env JSON values.
   *
   * No `--resume`: resuming is a `session/load` call after connecting. No
   * posture either (except opencode's env and omp's approval mode, which no
   * session mode carries): the adapter is told it with `session/set_mode`
   * after the handshake, which avoids two sources for one answer across
   * reconnects.
   */
  launchCmd(spec: AgentLaunchSpec): string {
    assertLaunchableModel(spec.tool, spec.model)
    const adapter = acpAdapterFor(spec.tool)
    // Name the record for the conversation, not the window, since a session
    // holds several conversations over its life. A fresh one starts under its
    // session's id and is renamed once `session/new` answers (see
    // `adoptLog`). `--cwd` is
    // passed because acpd cannot know where the session runs. The conversation,
    // model and posture come over the protocol, so the pane reporters the
    // tool's hooks run are told to skip (`YAAC_NO_PANE_REPORT`), since claude
    // waits on its hooks at startup and around every turn.
    return [
      ...adapter.env(spec),
      'YAAC_NO_PANE_REPORT=1',
      `exec ${spec.paths.acpd}`,
      `--sock ${acpSockPath(spec.paths, spec.windowName)}`,
      `--log ${acpLogPath(spec.paths, spec.conversationId)}`,
      `--cwd ${spec.cwd}`,
      '--',
      ...adapter.argv(spec),
    ].join(' ')
  },

  connect(session, sink, deps = {}): AgentConnection {
    return new AcpConnection(session, sink, deps)
  },

  /**
   * Deliver a user message. Resolves once a conversation on `handle` has
   * finished its handshake and been handed the message, with the id it
   * gave the message, not when the agent answers, so a send does not block for a turn. A connection that drops
   * before its handshake ends is replaced by a re-dial, so its replacement
   * is waited for too. Rejects if none is ready within
   * `PROMPT_ATTACH_TIMEOUT_MS`: such a message would never be taken. Rejects
   * at once, saying why, when the agent there is not signed in.
   */
  async deliverPrompt(session: DrivenWorkspace, handle: string, text: string): Promise<{ messageId: string }> {
    const deadline = Date.now() + PROMPT_ATTACH_TIMEOUT_MS
    let failed: AcpConversation | undefined
    let why = 'no chat connection attached'
    for (;;) {
      const conversation = await whenAcpConversation(
        session.projectId, session.workspaceId, handle, Math.max(deadline - Date.now(), 0),
      )
      const refused = acpRefusal(session.projectId, session.workspaceId, handle)
      if (refused !== undefined) throw new Error(refused)
      if (conversation === undefined || conversation === failed) {
        throw new Error(`its chat connection did not come up within ${String(PROMPT_ATTACH_TIMEOUT_MS / 1000)}s (${why})`)
      }
      try {
        await conversation.whenReady(Math.max(deadline - Date.now(), 0))
      } catch (err) {
        failed = conversation
        why = err instanceof Error ? err.message : String(err)
        continue
      }
      const { messageId, done } = conversation.prompt(text)
      void done.catch((err: unknown) => {
        serverLog(`[server] acp-driver ${session.workspaceId}/${handle}: prompt failed: ${String(err)}`)
      })
      return { messageId }
    }
  },
}
