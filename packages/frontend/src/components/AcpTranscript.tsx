import {
  memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode, type RefObject,
} from 'react'
import { replaceEqualDeep } from '@tanstack/react-query'
import clsx from 'clsx'
import { CodeView, DiffView } from '#components/DiffView'
import { FileLink, FileLinksContext, Linked, Markdown } from '#components/Markdown'
import { PathLabel } from '#components/PathLabel'
import { formatModel } from '#lib/agentLabel'
import { useImageSrc } from '#lib/attachments'
import { codeLines, unfence } from '#lib/code'
import type * as CodeTools from '#lib/codeTools'
import type { DiffLine } from '#lib/diff'
import { fileLinksIn, resolveFilePath, type CheckoutFiles, type FileRef } from '#lib/files'
import { languageForFence, languageForPath } from '#lib/highlight'
import { fullTime, messageTime, useTimeZone } from '#lib/time'
import { useLater } from '#lib/later'
import { codeTools } from '#lib/useCodeTools'
import {
  ChevronIcon, CompactionIcon, DeleteIcon, DoneIcon, ExecuteIcon, FailedIcon, FileTextIcon, ForkIcon, InProgressIcon, LoadingIcon,
  InterruptedIcon, MonitorIcon, MoreIcon, MoveIcon, PendingIcon, PlanIcon, PreviewIcon, RenameIcon, SearchIcon, SubagentIcon,
  ThinkingIcon, ToolIcon, WarningIcon, WorkflowIcon, type Icon,
} from '#lib/icons'
import { YAsk, YButton, YStatus } from '#ui'
import { stripAnsi } from '@yaac/shared/ansi'

import type {
  AcpCompaction, AcpDiff, AcpEvent, AcpImage, AcpStoredImage, AcpPermissionOption, AcpPlanEntry, AcpSubagent, AcpTask, AcpToolCall,
  AcpToolContent, AcpToolKind, AcpWake,
} from '@yaac/shared/acp'

/**
 * Renders an ACP conversation: messages, thinking, tool calls, plans,
 * permission asks, and cards for the subagents and background tasks the
 * agent started. Shared by the live chat pane and a stopped workspace's
 * transcript, so it depends only on the events it is given, the workspace
 * they belong to, for loading stored images, and the viewer's time zone
 * setting (no socket or store).
 *
 * The agent streams text in small chunks, one event each; consecutive
 * same-kind chunks are merged into one bubble at render time so a live pane
 * updates as text arrives.
 */

/** An image in a message or a tool result, inline or stored apart from the
 *  record. */
type MessageImage = AcpImage | AcpStoredImage

/** One rendered unit of a conversation. Text groups keep images separate so
 *  they can be drawn rather than named. `turn` marks the first group of a run
 *  the agent started by itself (`agent-turn`), which ends the turn before it,
 *  and `woken` what woke the agent into that run, when known. `at` is when a
 *  user message was sent or the agent was woken, when the history says. */
export type Group = ({ turn?: true; woken?: AcpWake[]; at?: number } & (
  /** `steered` marks a message added to a running turn, which it does not end. */
  | { kind: 'user'; seq: number; text: string; images: MessageImage[]; steered?: true }
  | { kind: 'agent'; seq: number; text: string; images: MessageImage[] }
  | { kind: 'thought'; seq: number; text: string; images: MessageImage[] }
  /** `interrupted` marks a call whose turn is over though it never finished;
   *  `background` one that runs on as a task (codex's background shell);
   *  `output` is the terminal output it streamed (raw text, not Markdown). */
  | { kind: 'tool'; seq: number; call: AcpToolCall; output?: string; interrupted?: true; background?: true }
  | { kind: 'plan'; seq: number; entries: AcpPlanEntry[] }
  /** A subagent or task, at the point it started, with its latest state. */
  | { kind: 'subagent'; seq: number; subagent: AcpSubagent }
  | { kind: 'task'; seq: number; task: AcpTask }
  /** A compaction, where it started, with its latest state. */
  | { kind: 'compaction'; seq: number; compaction: AcpCompaction }
  /** The model changed here; `label` is the model as shown. */
  | { kind: 'model-switch'; seq: number; label: string }
  | { kind: 'error'; seq: number; message: string }
  | { kind: 'turn-end'; seq: number; stopReason: string }
  /** A permission ask, merged with its answer once one arrives. `toolCall`
   *  and `output` follow the call's later updates, which may run in a
   *  subagent's thread this one does not show; `inView` marks a call that
   *  has its own row in this one. */
  | {
    kind: 'permission'
    seq: number
    requestId: string
    toolCall?: AcpToolCall
    output?: string
    inView?: true
    options: AcpPermissionOption[]
    decided?: { outcome: 'selected' | 'cancelled'; optionId?: string }
  }
))

/** A tool call's text output. Its images are drawn under its row instead
 *  (`ToolRow`). */
function toolTextOf(content: AcpToolContent[] | undefined): string {
  return (content ?? []).map((c) => (c.type === 'text' ? c.text : '')).join('')
}

/** Whether a call has yet to complete or fail. claude's adapter keeps a
 *  running call `pending` until it finishes, so `pending` counts too. */
function unfinished(call: AcpToolCall): boolean {
  return call.status === 'pending' || call.status === 'in_progress'
}

/** The events that belong to one thread; the rest concern the whole
 *  conversation. */
const THREADED = ['user', 'agent', 'thought', 'tool', 'tool-output', 'plan', 'permission-request'] as const

/** A user message, as plain text rather than markdown. */
export const USER_BUBBLE = 'max-w-[85%] whitespace-pre-wrap rounded-md bg-selected px-3.5 py-2.5 '
  + 'text-text'

/** How much streamed output a call keeps: its end, as a terminal shows. */
export const MAX_TOOL_OUTPUT_CHARS = 64 * 1024
type ThreadedEvent = Extract<AcpEvent, { type: typeof THREADED[number] }>

function isThreaded(e: AcpEvent): e is ThreadedEvent {
  return (THREADED as readonly string[]).includes(e.type)
}

/** Whether a subagent or task is still going. */
export function active(item: AcpSubagent | AcpTask): boolean {
  return item.state === 'running' || item.state === 'paused'
}

/**
 * Fold one thread of the event stream into renderable groups. `thread` is a
 * subagent's id, or undefined for the main conversation:
 * - only that thread's content is kept, except that the main conversation
 *   also keeps every subagent's permission asks, since an unanswered one
 *   blocks the whole turn;
 * - a subagent's card goes in the thread that spawned it, in place of the
 *   call that spawned it when that is in the stream (claude's Agent call),
 *   and again in place of each call that resumed it (claude's SendMessage);
 *   its final report, once it has finished, ends its own thread. A task's
 *   card goes in the thread that started it too. Either goes in the main
 *   conversation when its parent is not in `events`, as do compactions and
 *   turn outcomes;
 * - a call's streamed output is appended to it, keeping the end;
 * - a call that started a task still running is not interrupted by its turn
 *   ending: it runs on in the background;
 * - consecutive agent or thought chunks merge into one group. Each user
 *   message stands alone, so two prompts with no reply between them stay
 *   two; only a chunk that `continues` one joins it;
 * - a tool call's, subagent's, task's or compaction's updates replace its
 *   group in place, keeping the latest, and so does an ask repeated by a
 *   later page (which opens with what is still unanswered);
 * - a tool call still unfinished when its turn ends is marked interrupted. A
 *   replayed history has no turn boundaries, so the next `user` message also
 *   ends the turn before it, unless it was steered into that turn;
 * - a permission answer replaces its ask in place (an answer with no ask in
 *   the stream, i.e. a truncated record, is dropped), and the ask keeps its
 *   call's latest state and output from whichever thread ran it, marking a
 *   call this thread shows itself;
 * - `turn-end` is kept only for an unusual stop reason, and `turn-start`
 *   and the session's `commands` and `models` are dropped (a model switch
 *   is its own event, kept in the main conversation);
 * - `agent-turn` (a run the agent may have started itself) keeps the text
 *   after it from joining the text before, and marks the group after it as
 *   a turn's first. `woken` marks that same group, whenever it arrives.
 */
export function groupEvents(events: AcpEvent[], thread?: string): Group[] {
  const groups: Group[] = []
  const toolIndex = new Map<string, number>()
  const permissionIndex = new Map<string, number>()
  /** Asks by the call they are about. */
  const askIndex = new Map<string, number>()
  let split = false
  /** Where the run an `agent-turn` reported begins, until a group lands there. */
  let turnAt: number | undefined
  /** That run's first group, once one has landed. */
  let turnFirst: number | undefined
  /** What woke the agent into that run, until its first group lands. */
  let woken: Extract<AcpEvent, { type: 'woken' }> | undefined
  const startTurn = (): void => {
    if (turnAt === undefined || groups.length <= turnAt) return
    groups[turnAt] = { ...groups[turnAt], turn: true, ...(woken !== undefined ? wokenBy(woken) : {}) }
    turnFirst = turnAt
    turnAt = undefined
    woken = undefined
  }
  const cardIndex = new Map<string, number>()
  /** Calls a subagent's card stands in for. */
  const absorbed = new Set<string>()
  /** The subagent this thread is, at its latest state. */
  let self: AcpSubagent | undefined
  const main = thread === undefined
  /** The thread a card goes in: its parent's, or the main conversation's
   *  when no loaded page holds the parent, whose thread could not be opened
   *  (a later page opens with a task still running, not its finished
   *  subagent). */
  const subagentIds = new Set(events.flatMap((e) => (e.type === 'subagent' ? [e.subagent.id] : [])))
  const home = (parent: string | undefined): string | undefined =>
    (parent !== undefined && subagentIds.has(parent) ? parent : undefined)
  /** Add a card, or replace it in place once it exists. */
  const card = (key: string, group: Extract<Group, { kind: 'subagent' | 'task' | 'compaction' }>): void => {
    const at = cardIndex.get(key)
    if (at !== undefined) {
      const { turn, woken: wake, at: time } = groups[at]
      groups[at] = {
        ...group, seq: groups[at].seq, ...(turn ? { turn } : {}), ...(wake !== undefined ? { woken: wake } : {}),
        ...(time !== undefined ? { at: time } : {}),
      }
      return
    }
    cardIndex.set(key, groups.length)
    groups.push(group)
  }
  const interruptOpenCalls = (): void => {
    for (const at of toolIndex.values()) {
      const g = groups[at]
      if (g.kind === 'tool' && unfinished(g.call)) groups[at] = { ...g, interrupted: true }
    }
  }
  for (const e of events) {
    startTurn()
    if (e.type === 'tool' || e.type === 'tool-output') {
      const at = askIndex.get(e.type === 'tool' ? e.call.toolCallId : e.toolCallId)
      const ask = at === undefined ? undefined : groups[at]
      if (at !== undefined && ask?.kind === 'permission') {
        groups[at] = e.type === 'tool'
          ? { ...ask, toolCall: e.call }
          : { ...ask, output: ((ask.output ?? '') + e.data).slice(-MAX_TOOL_OUTPUT_CHARS) }
      }
    }
    if (e.type === 'subagent' && e.subagent.id === thread) self = e.subagent
    if (e.type === 'subagent') {
      if (home(e.subagent.parent) !== thread) continue
      for (const id of [e.subagent.id, ...e.subagent.resumedBy ?? []]) {
        const key = `s:${id}`
        const call = toolIndex.get(id)
        if (call !== undefined && !cardIndex.has(key)) {
          toolIndex.delete(id)
          absorbed.add(id)
          cardIndex.set(key, call)
        }
        card(key, { kind: 'subagent', seq: e.seq, subagent: e.subagent })
      }
      continue
    }
    if (e.type === 'task') {
      if (home(e.task.parent) === thread) card(`t:${e.task.id}`, { kind: 'task', seq: e.seq, task: e.task })
      continue
    }
    if (e.type === 'compaction') {
      if (main) card(`c:${e.compaction.id}`, { kind: 'compaction', seq: e.seq, compaction: e.compaction })
      continue
    }
    if (isThreaded(e) && e.thread !== thread && !(main && e.type === 'permission-request')) continue
    if (!main && (e.type === 'turn-end' || e.type === 'error')) continue
    if (e.type === 'turn-start' || (e.type === 'user' && e.steered !== true)) interruptOpenCalls()
    if (e.type === 'agent-turn') {
      split = true
      turnAt = groups.length
      turnFirst = undefined
      woken = undefined
    }
    if (e.type === 'woken') {
      if (!main) continue
      if (turnFirst !== undefined) groups[turnFirst] = { ...groups[turnFirst], ...wokenBy(e) }
      else if (turnAt !== undefined) woken = e
      continue
    }
    if (e.type === 'commands' || e.type === 'models' || e.type === 'usage' || e.type === 'turn-start' || e.type === 'agent-turn') continue
    if (e.type === 'permission-request') {
      if (permissionIndex.has(e.requestId)) continue
      permissionIndex.set(e.requestId, groups.length)
      if (e.toolCall !== undefined) askIndex.set(e.toolCall.toolCallId, groups.length)
      groups.push({
        kind: 'permission',
        seq: e.seq,
        requestId: e.requestId,
        ...(e.toolCall !== undefined ? { toolCall: e.toolCall } : {}),
        options: e.options,
      })
      continue
    }
    if (e.type === 'permission-resolved') {
      const at = permissionIndex.get(e.requestId)
      if (at === undefined) continue
      const asked = groups[at]
      if (asked.kind !== 'permission') continue
      groups[at] = {
        ...asked,
        decided: {
          outcome: e.outcome,
          ...(e.optionId !== undefined ? { optionId: e.optionId } : {}),
        },
      }
      continue
    }
    if (e.type === 'turn-end') {
      interruptOpenCalls()
      if (e.stopReason !== 'end_turn') {
        groups.push({ kind: 'turn-end', seq: e.seq, stopReason: e.stopReason })
      }
      continue
    }
    if (e.type === 'error') {
      groups.push({ kind: 'error', seq: e.seq, message: e.message })
      continue
    }
    if (e.type === 'model-switch') {
      if (main) groups.push({ kind: 'model-switch', seq: e.seq, label: e.name ?? formatModel(e.model) })
      continue
    }
    if (e.type === 'plan') {
      groups.push({ kind: 'plan', seq: e.seq, entries: e.entries })
      continue
    }
    if (e.type === 'tool-output') {
      const at = toolIndex.get(e.toolCallId)
      const g = at === undefined ? undefined : groups[at]
      if (at === undefined || g?.kind !== 'tool') continue
      groups[at] = { ...g, output: ((g.output ?? '') + e.data).slice(-MAX_TOOL_OUTPUT_CHARS) }
      continue
    }
    if (e.type === 'tool') {
      if (absorbed.has(e.call.toolCallId)) continue
      const at = toolIndex.get(e.call.toolCallId)
      if (at !== undefined) {
        groups[at] = { ...(groups[at] as Extract<Group, { kind: 'tool' }>), call: e.call }
        continue
      }
      toolIndex.set(e.call.toolCallId, groups.length)
      groups.push({ kind: 'tool', seq: e.seq, call: e.call })
      continue
    }
    // An event type this build does not know (a server newer than the
    // loaded page) is skipped rather than read as text.
    if (!('content' in e)) continue
    const last = groups[groups.length - 1]
    const text = e.content.map((c) => (c.type === 'text' ? c.text : '')).join('')
    const images = e.content.filter((c) => c.type === 'image')
    const joins = e.type === 'user' ? e.continues === true : !split
    if (last !== undefined && last.kind === e.type && joins) {
      groups[groups.length - 1] = {
        ...last, kind: e.type, text: last.text + text, images: [...last.images, ...images],
      }
      continue
    }
    split = false
    groups.push({
      kind: e.type, seq: e.seq, text, images,
      ...(e.type === 'user' && e.steered === true ? { steered: true } : {}),
      ...(e.type === 'user' && e.at !== undefined ? { at: e.at } : {}),
    })
  }
  startTurn()
  for (const [id, at] of askIndex) {
    const g = groups[at]
    if (toolIndex.has(id) && g.kind === 'permission') groups[at] = { ...g, inView: true }
  }
  const tasks = new Map<string, AcpTask>()
  for (const e of events) if (e.type === 'task') tasks.set(e.task.id, e.task)
  for (const task of tasks.values()) {
    const at = task.toolCallId === undefined || !active(task) ? undefined : toolIndex.get(task.toolCallId)
    const g = at === undefined ? undefined : groups[at]
    if (at !== undefined && g?.kind === 'tool') groups[at] = { ...g, background: true }
  }
  // A final report the thread already ends with is not shown twice.
  const last = groups[groups.length - 1]
  if (self?.summary !== undefined && !active(self) && !(last?.kind === 'agent' && last.text.trim() === self.summary.trim())) {
    groups.push({ kind: 'agent', seq: (events[events.length - 1]?.seq ?? 0) + 1, text: self.summary, images: [] })
  }
  return groups
}

/** A `woken` event as the group it marks keeps it. */
function wokenBy(e: Extract<AcpEvent, { type: 'woken' }>): Pick<Group, 'woken' | 'at'> {
  return { woken: e.causes, ...(e.at !== undefined ? { at: e.at } : {}) }
}

/** The groups a find bar matched (see `useConversationFind`), by seq. */
export interface Found {
  /** Groups with a match anywhere, whose folded run a condensed view opens. */
  any: ReadonlySet<number>
  /** Groups with a match in what their row hides until opened. */
  hidden: ReadonlySet<number>
}

/** A tool call's text as [what its row shows, what opening it shows]. */
function toolFindText(call: AcpToolCall, output = ''): [string, string] {
  const diffs = (call.content ?? []).flatMap((c) => (c.type === 'diff' ? [c.oldText ?? '', c.newText] : []))
  return [
    call.description ?? call.title,
    // A described call's title is drawn only for a shell call, as its command.
    [call.description !== undefined && call.shell === true ? call.title : '', toolTextOf(call.content), ...diffs,
      stripAnsi(output)].join('\n'),
  ]
}

/** A group's searchable text as [what its row shows, what opening it shows].
 *  Messages are their markdown source, not the rendered text, so this only
 *  approximates what a find will highlight: it decides which rows to open. */
export function groupFindText(g: Group): [string, string] {
  switch (g.kind) {
    case 'user': case 'agent': return [g.text, '']
    case 'thought': return ['', g.text]
    case 'tool': return toolFindText(g.call, g.output)
    case 'plan': return [g.entries.map((e) => e.content).join('\n'), '']
    case 'subagent': return [`${g.subagent.name}\n${g.subagent.task}`, '']
    case 'task': return [`${g.task.name}\n${g.task.summary ?? ''}`, '']
    case 'compaction': return [compactionLabel(g.compaction, true), g.compaction.summary ?? '']
    case 'model-switch': return [modelSwitchLabel(g.label), '']
    case 'error': return [g.message, '']
    case 'turn-end': return [g.stopReason, '']
    case 'permission': {
      if (g.toolCall === undefined) return ['', '']
      const [shown, hidden] = toolFindText(g.toolCall, g.output)
      return g.decided === undefined ? [`${shown}\n${hidden}`, ''] : [g.toolCall.title, hidden]
    }
  }
}

/** A run of groups the condensed view hides behind one row. Keyed by its
 *  first group's seq, which stays put as a live run grows, so the row keeps
 *  its open state. */
interface Folded {
  kind: 'folded'
  seq: number
  groups: Group[]
}

/** Groups the condensed view never hides: the user's prompts, what woke the
 *  agent into a run, compactions and model switches, subagent and task cards
 *  (the way into their own views), and what the user must see or answer. */
function alwaysShown(g: Group): boolean {
  return g.kind === 'user' || g.kind === 'error' || g.kind === 'turn-end' || g.kind === 'compaction'
    || g.kind === 'model-switch' || g.woken !== undefined
    || g.kind === 'subagent' || g.kind === 'task' || (g.kind === 'permission' && g.decided === undefined)
}

/**
 * The condensed view of a conversation: each user prompt and the last agent
 * message of each turn. A turn starts at a prompt that is not steered into a
 * running one, or where the agent started a run itself. While the last turn
 * is running (`busy`), its latest message and every step after it stay shown
 * too, or all of the turn if the agent has not written yet. Each run of
 * hidden groups becomes one `Folded`.
 */
function condense(groups: Group[], busy: boolean): (Group | Folded)[] {
  const shown = new Set<number>()
  let start = 0
  const endTurn = (end: number): void => {
    let lastAgent = -1
    for (let i = start; i < end; i++) if (groups[i].kind === 'agent') lastAgent = i
    if (busy && end === groups.length) {
      for (let i = Math.max(lastAgent, start); i < end; i++) shown.add(i)
    } else if (lastAgent !== -1) {
      shown.add(lastAgent)
    }
    start = end
  }
  groups.forEach((g, i) => {
    if ((g.kind === 'user' && g.steered === undefined) || g.turn !== undefined) endTurn(i)
  })
  endTurn(groups.length)
  const out: (Group | Folded)[] = []
  groups.forEach((g, i) => {
    if (shown.has(i) || alwaysShown(g)) {
      out.push(g)
      return
    }
    const last = out[out.length - 1]
    if (last?.kind === 'folded') last.groups.push(g)
    else out.push({ kind: 'folded', seq: g.seq, groups: [g] })
  })
  return out
}

/** How a folded run's groups are counted, in the order they are listed. */
const FOLDED_NOUNS: [Group['kind'], string, string][] = [
  ['agent', 'message', 'messages'],
  ['tool', 'tool call', 'tool calls'],
  ['thought', 'thought', 'thoughts'],
  ['plan', 'plan update', 'plan updates'],
  ['permission', 'answered ask', 'answered asks'],
]

/** What a folded run hides, e.g. "5 messages, 20 tool calls". */
function foldedLabel(groups: Group[]): string {
  return FOLDED_NOUNS.flatMap(([kind, one, many]) => {
    const n = groups.filter((g) => g.kind === kind).length
    return n === 0 ? [] : [`${String(n)} ${n === 1 ? one : many}`]
  }).join(', ')
}

/** A message's or tool call's images, each a thumbnail that opens to the
 *  column's width. */
function MessageImages({ images, workspaceId }: { images: MessageImage[]; workspaceId: string }): JSX.Element | null {
  if (images.length === 0) return null
  return (
    <div className="my-1 flex flex-wrap gap-1.5">
      {images.map((image, i) => <MessageImageView key={i} image={image} workspaceId={workspaceId} />)}
    </div>
  )
}

function MessageImageView({ image, workspaceId }: { image: MessageImage; workspaceId: string }): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <YButton variant="bare" onClick={() => setOpen((o) => !o)} className="max-w-full">
      <img
        src={useImageSrc(image, workspaceId)}
        alt=""
        loading="lazy"
        decoding="async"
        className={clsx('max-w-full rounded border border-line', !open && 'max-h-48')}
      />
    </YButton>
  )
}

/** One file's edit. Agents send one diff block per hunk, so consecutive
 *  blocks for the same path are gathered into one group. */
interface EditGroup {
  path: string
  hunks: DiffLine[][]
}

/** An edit as its whole old text and its whole new one. */
function undiffed({ oldText = '', newText }: AcpDiff): DiffLine[] {
  const lines = (kind: 'del' | 'add', text: string): DiffLine[] =>
    (text === '' ? [] : text.replace(/\n$/, '').split('\n')).map((line) => ({ kind, text: line, oldNo: null, newNo: null }))
  return [...lines('del', oldText), ...lines('add', newText)]
}

/** While the diff code (`codeTools`) loads, each hunk has no lines. If it
 *  cannot be loaded, each shows its two texts whole. */
function groupDiffs(diffs: AcpDiff[], { module: tools, failed }: ReturnType<typeof useLater<typeof CodeTools>>): EditGroup[] {
  const groups: EditGroup[] = []
  for (const d of diffs) {
    const lines = tools?.diffTextPair(d.oldText, d.newText) ?? (failed ? undiffed(d) : [])
    const last = groups[groups.length - 1]
    if (last !== undefined && last.path === d.path) last.hunks.push(lines)
    else groups.push({ path: d.path, hunks: [lines] })
  }
  return groups
}

/** The checkout file a call's location names, at its line. */
function locatedFile(
  location: { path: string; line?: number } | undefined,
  files: CheckoutFiles | null,
): FileRef | undefined {
  const file = location && files ? resolveFilePath(location.path, files) : undefined
  return file && location?.line !== undefined ? { path: file.path, line: location.line } : file
}

/** `location` is the call's for this file, which says where its first hunk
 *  starts once the edit is done. `showPath` is set when the row does not
 *  name the file: several files, or a call with no locations (codex titles
 *  every edit "Editing files"). */
function EditGroupView({ group, showPath, location }: {
  group: EditGroup
  showPath: boolean
  location: { path: string; line?: number } | undefined
}): JSX.Element {
  const language = languageForPath(group.path)
  const file = locatedFile(location ?? { path: group.path }, useContext(FileLinksContext))
  return (
    <div>
      {showPath && (
        <div className="border-b border-line px-2.5 py-1 font-mono text-xs">
          {file === undefined
            ? <PathLabel path={group.path} emphasis="dim" />
            : <FileLink file={file}><PathLabel path={group.path} emphasis="dim" /></FileLink>}
        </div>
      )}
      {group.hunks.map((lines, i) => (
        <div key={i} className={clsx(i > 0 && 'border-t border-line')}>
          {/* No line numbers: they would count from the hunk, not the file. */}
          <DiffView lines={lines} language={language} showLineNumbers={false} />
        </div>
      ))}
    </div>
  )
}

/**
 * A file read's output shown as highlighted source rather than markdown,
 * which would mangle it (`#` becomes a heading, `_` italicizes).
 *
 * Some adapters wrap the output in a markdown fence; it is unwrapped, and its
 * info string names the language when the path doesn't. A `.md` file is left
 * as is, since a fence there is part of the document.
 */
function ReadView({ path, text }: { path?: string; text: string }): JSX.Element {
  const { lines, language } = useMemo(() => {
    const byPath = path !== undefined ? languageForPath(path) : null
    const body = byPath === 'md' ? { text, fence: '' } : unfence(text)
    return {
      lines: codeLines(body.text),
      language: byPath ?? languageForFence(body.fence),
    }
  }, [path, text])
  return <CodeView lines={lines} language={language} className="px-2.5 py-1.5" />
}

/** The icon drawn beside a tool call, by its ACP kind. */
const KIND_ICON: Record<AcpToolKind, Icon> = {
  read: FileTextIcon,
  edit: RenameIcon,
  delete: DeleteIcon,
  move: MoveIcon,
  search: SearchIcon,
  execute: ExecuteIcon,
  think: ThinkingIcon,
  fetch: PreviewIcon,
  switch_mode: ToolIcon,
  other: ToolIcon,
}

/**
 * Whether a one-line label is cut off at its end, re-checked when its text
 * changes or it is resized, so a row can offer to show it in full.
 */
function useClipped(text: string): [RefObject<HTMLSpanElement | null>, boolean] {
  const ref = useRef<HTMLSpanElement>(null)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    const check = (): void => setClipped(el.scrollWidth > el.clientWidth)
    check()
    const observer = new ResizeObserver(check)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text])
  return [ref, clipped]
}

/**
 * A collapsible row's open state. While `reveal` (it holds a find match) the
 * row is open unless the reader closes it then; otherwise it is the reader's
 * own choice, else `byDefault`. A reveal never changes that choice, so the
 * row goes back to it when the reveal ends.
 */
function useOpen(reveal: boolean, byDefault: boolean): [boolean, (open: boolean) => void] {
  const [choice, setChoice] = useState<boolean | null>(null)
  const [shut, setShut] = useState(false)
  useEffect(() => {
    if (!reveal) setShut(false)
  }, [reveal])
  return [
    reveal ? !shut : choice ?? byDefault,
    (open) => (reveal ? setShut(!open) : setChoice(open)),
  ]
}

/**
 * The header line shared by tool calls, thinking and answered asks: a
 * disclosure caret on the left, then an icon and label. Rows with nothing to
 * expand keep the caret's space so their icons line up with their
 * neighbours'. A `busy` row shows a spinner in the icon's place; `tint`
 * colors the icon instead of the faint default.
 *
 * A row with nothing to expand is `aria-disabled` rather than `disabled`:
 * a browser delivers no click inside a disabled button, so the links in its
 * label would go dead.
 */
function DisclosureRow({
  open,
  onToggle,
  expandable,
  icon: Icon,
  busy = false,
  tint,
  children,
}: {
  open: boolean
  onToggle: () => void
  expandable: boolean
  icon: Icon
  busy?: boolean
  tint?: string
  children: ReactNode
}): JSX.Element {
  return (
    <YButton
      variant="bare"
      onClick={expandable ? onToggle : undefined}
      aria-disabled={!expandable || undefined}
      aria-expanded={expandable ? open : undefined}
      className={clsx(
        'group -mx-1.5 flex w-[calc(100%+0.75rem)] items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-md text-muted',
        expandable ? 'hover:bg-hover hover:text-text' : 'cursor-default',
      )}
    >
      <ChevronIcon
        size={12}
        className={clsx(
          'shrink-0 text-subtle transition-transform',
          open && 'rotate-90',
          !expandable && 'invisible',
        )}
      />
      {busy
        ? <LoadingIcon size={13} aria-label="running" className="shrink-0 animate-spin text-subtle" />
        : <Icon size={13} className={clsx('shrink-0', tint ?? clsx('text-subtle', expandable && 'group-hover:text-muted'))} />}
      {children}
    </YButton>
  )
}

/**
 * One tool call. `progress` is how to mark an unfinished call: `running`
 * spins, `interrupted` says its turn ended first. Omitted (a call awaiting
 * permission) it gets no mark.
 *
 * The row's label is one line, so whatever it cuts off is repeated in full
 * at the top of the expanded panel: a shell call's command, or any label too
 * long for the row.
 *
 * Images the call returned (a screenshot, a Read of a PNG) show under the
 * row whether or not it is open, since its label rarely says what they show.
 */
export function ToolRow({
  workspaceId,
  call,
  output = '',
  progress,
  asked = false,
  defaultOpen = false,
  reveal = false,
}: {
  /** The workspace the call ran in, for loading its stored images. */
  workspaceId: string
  call: AcpToolCall
  /** Terminal output the call streamed, shown verbatim. */
  output?: string
  progress?: 'running' | 'interrupted'
  /** The call is awaiting permission, so the row is labelled with the command
   *  itself: a description is the model's own words, and approving on it
   *  alone would trust them. */
  asked?: boolean
  /** Expanded until the user collapses it; edits always are. */
  defaultOpen?: boolean
  /** Holds a find match; see `useOpen`. */
  reveal?: boolean
}): JSX.Element {
  const diffs = useMemo(
    () => (call.content ?? []).filter((c): c is AcpDiff => c.type === 'diff'),
    [call.content],
  )
  const { module: tools, failed } = useLater(codeTools)
  const edits = useMemo(() => groupDiffs(diffs, { module: tools, failed }), [diffs, tools, failed])
  const images = useMemo(
    () => (call.content ?? []).filter((c): c is MessageImage => c.type === 'image'),
    [call.content],
  )
  const description = asked ? undefined : call.description
  const text = toolTextOf(call.content)
  /** claude's adapter also sends a shell call's description as its content,
   *  which would repeat the row's label. */
  const body = description !== undefined && text.trim() === description.trim() ? '' : text
  const isRead = call.kind === 'read'
  const label = description ?? call.title
  /** The file the call reads or edits, at its line: a Read's offset, or a
   *  finished Edit's first hunk. pi and opencode label a call with the bare
   *  tool name (`read`), so a label that does not name the file is followed
   *  by it. */
  const files = useContext(FileLinksContext)
  const located = locatedFile(call.locations?.[0], files)
  const unnamed = files !== null && located !== undefined && !fileLinksIn(label, files).some((l) => l.path === located.path)
  const [labelRef, clipped] = useClipped(label)
  /** A label the panel must spell out, unless it is the command the panel
   *  shows anyway. */
  const fullLabel = clipped && !(call.shell === true && description === undefined)
  /** A shell call always expands, to show its command above any output. */
  const hasContent = call.shell === true || fullLabel || body !== '' || output !== '' || edits.length > 0
  /** Edits default open. The default is derived each render because a call
   *  arrives empty and gains content in later updates. */
  const [expanded, setExpanded] = useOpen(reveal, defaultOpen || edits.length > 0)
  const open = expanded && hasContent
  const stats = useMemo(() => {
    // Whole texts are not a count of what changed.
    const lines = tools ? edits.flatMap((g) => g.hunks.flat()) : []
    return {
      additions: lines.filter((l) => l.kind === 'add').length,
      deletions: lines.filter((l) => l.kind === 'del').length,
    }
  }, [edits, tools])
  return (
    <div>
      <DisclosureRow
        open={open}
        onToggle={() => setExpanded(!open)}
        expandable={hasContent}
        icon={KIND_ICON[call.kind]}
        busy={unfinished(call) && progress === 'running'}
      >
        <span
          ref={labelRef}
          className={clsx('truncate', description === undefined && call.kind === 'execute' && 'font-mono text-sm')}
        >
          <Linked web {...(located ? { about: located } : {})}>{label}</Linked>
        </span>
        {unnamed && (
          <span className="min-w-0 truncate font-mono text-sm">
            <FileLink file={located}><PathLabel path={located.path} emphasis="dim" /></FileLink>
          </span>
        )}
        {edits.length > 0 && (
          <span className="shrink-0 font-mono text-xs">
            {stats.additions > 0 && <span className="text-success">+{stats.additions}</span>}
            {stats.additions > 0 && stats.deletions > 0 && ' '}
            {stats.deletions > 0 && <span className="text-danger">−{stats.deletions}</span>}
          </span>
        )}
        {unfinished(call) && progress === 'interrupted' && (
          <span className="flex shrink-0 items-center gap-1 text-sm text-subtle">
            <InterruptedIcon size={12} />
            interrupted
          </span>
        )}
        {call.status === 'failed' && (
          <FailedIcon size={12} aria-label="failed" className="shrink-0 text-danger" />
        )}
      </DisclosureRow>
      {open && (
        <div className="mt-1 mb-1.5 ml-[18px] max-h-96 overflow-auto rounded-lg border border-line bg-surface">
          {fullLabel && (
            <p className={clsx(
              'px-2.5 py-1.5 text-sm leading-snug whitespace-pre-wrap text-text',
              (call.shell === true || body !== '' || output !== '' || edits.length > 0) && 'border-b border-line',
            )}>
              {label}
            </p>
          )}
          {call.shell === true && (
            /* Capped on its own so a long command leaves its output in view. */
            <pre className={clsx(
              'max-h-40 overflow-auto px-2.5 py-1.5 font-mono text-sm leading-snug whitespace-pre-wrap',
              'break-all text-text',
              (body !== '' || output !== '') && 'border-b border-line',
            )}>
              <span className="select-none text-subtle">$ </span>{call.title}
            </pre>
          )}
          {edits.map((group, i) => (
            <div key={i} className={clsx(i > 0 && 'border-t border-line')}>
              <EditGroupView
                group={group}
                showPath={edits.length > 1 || !call.locations?.length}
                location={call.locations?.find((l) => l.path === group.path)}
              />
            </div>
          ))}
          {body !== '' && (isRead ? (
            <div className={clsx('overflow-x-auto', edits.length > 0 && 'border-t border-line')}>
              {/* Best effort: with several locations the first may not be
                  the file this body came from, which only affects colors. */}
              <ReadView path={call.locations?.[0]?.path} text={body} />
            </div>
          ) : (
            <div className={clsx('px-2.5 py-1.5 text-sm leading-snug text-muted', edits.length > 0 && 'border-t border-line')}>
              <Markdown>{body}</Markdown>
            </div>
          ))}
          {output !== '' && (
            <pre className={clsx(
              'px-2.5 py-1.5 font-mono text-sm leading-snug whitespace-pre-wrap break-all text-muted',
              (body !== '' || edits.length > 0) && 'border-t border-line',
            )}>
              {stripAnsi(output)}
            </pre>
          )}
        </div>
      )}
      <div className="ml-[18px]">
        <MessageImages images={images} workspaceId={workspaceId} />
      </div>
    </div>
  )
}

/** Thinking starts open, unlike a tool call: it reads as part of the
 *  conversation rather than as detail behind it. */
function ThoughtRow({ text, reveal, streaming }: { text: string; reveal: boolean; streaming: boolean }): JSX.Element {
  const [open, setOpen] = useOpen(reveal, true)
  return (
    <div>
      <DisclosureRow open={open} onToggle={() => setOpen(!open)} expandable icon={ThinkingIcon}>
        Thinking
      </DisclosureRow>
      {open && (
        <div className="mt-1 mb-1.5 ml-[18px] border-l-2 border-line pl-3 text-md text-muted">
          <Markdown streaming={streaming}>{text}</Markdown>
        </div>
      )}
    </div>
  )
}

/** A token count in short form: 53.2k, 1m. */
export function tokenCount(n: number): string {
  if (n >= 1e6) return `${String(Math.round(n / 1e5) / 10)}m`
  if (n >= 1e3) return `${String(Math.round(n / 100) / 10)}k`
  return String(n)
}

/** What a compaction's divider says. Without `live`, one still running was
 *  cut off. */
function compactionLabel(c: AcpCompaction, live: boolean): string {
  if (c.status === 'running') return live ? 'Compacting the conversation…' : 'Compaction unfinished'
  if (c.status === 'failed') return 'Compaction failed'
  if (c.status === 'cancelled') return 'Compaction cancelled'
  const tokens = c.tokensBefore !== undefined && c.tokensAfter !== undefined
    ? ` · ${tokenCount(c.tokensBefore)} → ${tokenCount(c.tokensAfter)} tokens`
    : c.tokensBefore !== undefined ? ` · from ${tokenCount(c.tokensBefore)} tokens` : ''
  return `${c.trigger === 'auto' ? 'Conversation compacted automatically' : 'Conversation compacted'}${tokens}`
}

/**
 * A compaction, as a divider across the column: what came before it is
 * history the agent no longer holds, only the summary it kept. The summary
 * (or a failure's reason) opens under it.
 */
function CompactionRow({ compaction: c, live, reveal }: {
  compaction: AcpCompaction
  live: boolean
  reveal: boolean
}): JSX.Element {
  const [open, setOpen] = useOpen(reveal, false)
  const detail = c.status === 'failed' ? c.error : c.summary
  const expandable = detail !== undefined && detail !== ''
  return (
    <div>
      <div className="flex items-center gap-2 text-sm text-subtle">
        <span className="h-px flex-1 bg-line" />
        <YButton
          variant="bare"
          onClick={expandable ? () => setOpen(!open) : undefined}
          aria-disabled={!expandable || undefined}
          aria-expanded={expandable ? open : undefined}
          className={clsx(
            'flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5',
            expandable ? 'hover:bg-hover hover:text-muted' : 'cursor-default',
            c.status === 'failed' && 'text-danger',
          )}
        >
          {c.status === 'running' && live
            ? <LoadingIcon size={12} aria-label="running" className="shrink-0 animate-spin" />
            : <CompactionIcon size={12} className="shrink-0" />}
          <span className="truncate">{compactionLabel(c, live)}</span>
          {expandable && <ChevronIcon size={12} className={clsx('shrink-0 transition-transform', open && 'rotate-90')} />}
        </YButton>
        <span className="h-px flex-1 bg-line" />
      </div>
      {open && expandable && (
        <div className="mt-2 rounded-lg border border-line bg-surface px-3 py-2 text-md leading-relaxed text-muted">
          <Markdown>{detail}</Markdown>
        </div>
      )}
    </div>
  )
}

function modelSwitchLabel(label: string): string {
  return `Switched to ${label}`
}

/** A line of faint text across the column, between what came before it
 *  and what follows. */
function Divider({ children }: { children: ReactNode }): JSX.Element {
  return (
    <div className="flex items-center gap-2 text-sm text-subtle">
      <span className="h-px flex-1 bg-line" />
      {children}
      <span className="h-px flex-1 bg-line" />
    </div>
  )
}

/** Whether an option allows the action. Styling only; an option with no
 *  kind is styled as a refusal. */
function isAllow(option: AcpPermissionOption | undefined): boolean {
  return option?.kind === 'allow_once' || option?.kind === 'allow_always'
}

/**
 * A permission ask, showing the tool call as a `ToolRow`, with answer
 * buttons. Once answered it collapses to one line naming the choice, which
 * expands to the call as it ran unless the call has a row of its own.
 *
 * Buttons disable on click, but the card changes only when the server's
 * `permission-resolved` arrives; a send that fails re-enables them. Without
 * `onAnswer` no buttons are shown, and the card says the ask waits on
 * `waitingOn` (a teammate's running workspace) or, with neither, that it
 * was never answered (a stopped workspace's transcript).
 */
function PermissionRow({
  workspaceId,
  requestId,
  toolCall,
  output,
  inView = false,
  options,
  decided,
  onAnswer,
  waitingOn,
  reveal,
}: {
  workspaceId: string
  requestId: string
  toolCall?: AcpToolCall
  output?: string
  inView?: boolean
  options: AcpPermissionOption[]
  decided?: { outcome: 'selected' | 'cancelled'; optionId?: string }
  onAnswer?: (requestId: string, optionId?: string) => boolean
  waitingOn?: string | null
  reveal: boolean
}): JSX.Element {
  const [sending, setSending] = useState(false)
  const [open, setOpen] = useOpen(reveal, false)
  const answer = (optionId?: string): void => {
    if (onAnswer === undefined) return
    setSending(true)
    if (!onAnswer(requestId, optionId)) setSending(false)
  }

  if (decided !== undefined) {
    const chosen = options.find((o) => o.optionId === decided.optionId)
    const allowed = decided.outcome === 'selected' && isAllow(chosen)
    return (
      <div>
        <DisclosureRow
          open={open}
          onToggle={() => setOpen(!open)}
          expandable={toolCall !== undefined && !inView}
          icon={allowed ? DoneIcon : FailedIcon}
          tint={allowed ? 'text-success' : 'text-danger'}
        >
          <span className="truncate">
            {decided.outcome === 'cancelled'
              ? 'permission dismissed'
              : chosen?.name ?? decided.optionId ?? 'answered'}
            {toolCall !== undefined && ` — ${toolCall.title}`}
          </span>
        </DisclosureRow>
        {open && toolCall !== undefined && !inView && (
          <div className="ml-[18px]">
            <ToolRow
              workspaceId={workspaceId}
              call={toolCall}
              {...(output !== undefined ? { output } : {})}
              defaultOpen
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-2 rounded-lg border border-warning/60 bg-warning/5 px-3 py-2">
      <div className="flex items-center gap-1.5 text-md font-medium text-warning">
        <WarningIcon size={12} className="shrink-0" />
        {onAnswer !== undefined ? 'Permission needed'
          : waitingOn === undefined ? 'Permission was never answered'
          : `Waiting for ${waitingOn === null ? 'an' : `${waitingOn}'s`} answer`}
      </div>
      {toolCall !== undefined && <ToolRow workspaceId={workspaceId} call={toolCall} asked />}
      {onAnswer !== undefined && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {options.map((o) => (
            <YButton
              key={o.optionId}
              variant={isAllow(o) ? 'primary' : 'secondary'}
              disabled={sending}
              onClick={() => answer(o.optionId)}
            >
              {o.name}
            </YButton>
          ))}
          {/* Always offered: the turn is blocked until the ask is answered,
              even when the agent offered only allow options. */}
          <YButton variant="ghost" disabled={sending} onClick={() => answer()} className="ml-auto">
            Dismiss
          </YButton>

        </div>
      )}
    </div>
  )
}

const PLAN_ICON: Record<AcpPlanEntry['status'], Icon> = {
  pending: PendingIcon,
  in_progress: InProgressIcon,
  completed: DoneIcon,
}

function PlanRow({ entries }: { entries: AcpPlanEntry[] }): JSX.Element {
  const done = entries.filter((e) => e.status === 'completed').length
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2 text-md">
      <div className="mb-1.5 flex items-center gap-1.5 text-muted">
        <PlanIcon size={13} className="shrink-0 text-subtle" />
        Plan
        <span className="ml-auto text-subtle">{done}/{entries.length}</span>
      </div>
      <ul className="space-y-1">
        {entries.map((e, i) => {
          const Icon = PLAN_ICON[e.status]
          return (
            <li
              key={i}
              className={clsx(
                'flex items-start gap-2',
                e.status === 'completed' && 'text-subtle line-through',
                e.status === 'in_progress' && 'text-text',
                e.status === 'pending' && 'text-muted',
              )}
            >
              <Icon
                size={12}
                className={clsx('mt-0.5 shrink-0', e.status === 'in_progress' ? 'text-accent' : 'text-subtle')}
              />
              <span>{e.content}</span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * What kind of background work a subagent or task is, named and drawn the
 * same way wherever it appears (the running strip, its transcript card, the
 * header of its own view). The tint tells the kinds apart at a glance; the
 * label says it in words, and `hint`, shown on hovering the label, says what
 * the word means where it is not obvious.
 */
export interface ActivityCategory {
  icon: Icon
  label: string
  plural: string
  tint: string
  hint?: string
}

const SUBAGENT_CATEGORY: ActivityCategory = {
  icon: SubagentIcon, label: 'Agent', plural: 'Agents', tint: 'text-purple',
}

/** A subagent that began from a copy of its parent's conversation, so it
 *  knows everything its parent did up to the launch, not just its task. */
const FORK_CATEGORY: ActivityCategory = {
  icon: ForkIcon, label: 'Fork', plural: 'Forks', tint: 'text-purple',
  hint: "Started from a copy of its parent's conversation, then given its task",
}

export function subagentCategory(subagent: AcpSubagent): ActivityCategory {
  return subagent.fork === true ? FORK_CATEGORY : SUBAGENT_CATEGORY
}

const TASK_CATEGORIES: Record<string, ActivityCategory> = {
  shell: { icon: ExecuteIcon, label: 'Shell', plural: 'Shells', tint: 'text-info' },
  monitor: { icon: MonitorIcon, label: 'Monitor', plural: 'Monitors', tint: 'text-warning' },
  workflow: { icon: WorkflowIcon, label: 'Workflow', plural: 'Workflows', tint: 'text-accent' },
}

/** A task's category; an adapter's own kind word is shown as it gave it,
 *  and an empty one as a plain task. */
export function taskCategory(task: AcpTask): ActivityCategory {
  const known = TASK_CATEGORIES[task.kind]
  if (known !== undefined) return known
  const kind = task.kind === '' ? 'task' : task.kind
  const label = kind.charAt(0).toUpperCase() + kind.slice(1)
  return { icon: ToolIcon, label, plural: `${label}s`, tint: 'text-subtle' }
}

/**
 * How far a subagent or task got. `live` says the conversation is running;
 * without it, one still marked running was cut off when the workspace
 * stopped.
 */
export function StateMark({ state, live }: { state: (AcpSubagent | AcpTask)['state']; live: boolean }): JSX.Element {
  if (state === 'running' && live) {
    return <LoadingIcon size={12} aria-label="running" className="shrink-0 animate-spin text-subtle" />
  }
  if (state === 'completed') return <DoneIcon size={12} aria-label="completed" className="shrink-0 text-success" />
  if (state === 'failed') return <FailedIcon size={12} aria-label="failed" className="shrink-0 text-danger" />
  return (
    <span className="flex shrink-0 items-center gap-1 text-sm text-subtle">
      <InterruptedIcon size={12} />
      {state === 'running' ? 'unfinished' : state}
    </span>
  )
}

/** A subagent or task in the transcript; opens its own view when the
 *  caller can show one. */
function ActivityCard({
  category: { icon: Icon, label, tint, hint },
  title,
  detail,
  state,
  live,
  onOpen,
}: {
  category: ActivityCategory
  title: string
  detail?: string
  state: (AcpSubagent | AcpTask)['state']
  live: boolean
  onOpen?: () => void
}): JSX.Element {
  return (
    <YButton
      variant="bare"
      onClick={onOpen}
      disabled={onOpen === undefined}
      className="group flex w-full items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-left
        text-md enabled:hover:border-line-strong enabled:hover:bg-hover disabled:cursor-default
        disabled:opacity-100"
    >
      <Icon size={14} className={clsx('shrink-0', tint)} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1.5">
          <span className="shrink-0 text-subtle" title={hint}>{label}</span>
          <span className="truncate text-text">{title}</span>
        </span>
        {detail !== undefined && detail !== '' && <span className="truncate text-subtle">{detail}</span>}
      </span>
      <StateMark state={state} live={live} />
      {onOpen !== undefined && (
        <ChevronIcon size={12} className="shrink-0 text-subtle group-hover:text-muted" />
      )}
    </YButton>
  )
}

/**
 * A conversation, rendered from groups (see `groupEvents`) so a caller that
 * also needs them folds the stream only once.
 *
 * `break-words` on the container is inherited by every row, so long paths or
 * URLs wrap instead of widening the pane on a phone. Code blocks scroll
 * horizontally instead.
 */
export function AcpTranscript({
  workspaceId,
  groups,
  busy = false,
  live = false,
  onAnswerPermission,
  dockAsks = false,
  waitingOn,
  onOpenSubagent,
  onOpenTask,
  condensed = false,
  found,
}: {
  workspaceId: string
  groups: Group[]
  /** Unanswered asks are answered in `PendingAsks` above the composer; the
   *  transcript marks where each was asked with one line. */
  dockAsks?: boolean
  /** Hide all but the key messages behind expandable rows (see `condense`). */
  condensed?: boolean
  /** Whether a turn is in flight. Only then can an unfinished call of the
   *  current turn be running; otherwise it reads as interrupted, which also
   *  covers a record cut off before its turn ended. */
  busy?: boolean
  /** Sends a permission answer; returns false if it could not be sent.
   *  Omitted for a stopped workspace, whose asks render as unanswered. */
  onAnswerPermission?: (requestId: string, optionId?: string) => boolean
  /** A running conversation the viewer cannot answer (a teammate's): an
   *  open ask says it waits on this user, or on someone unnamed for null. */
  waitingOn?: string | null
  /** Whether the conversation is running (see `StateMark`). */
  live?: boolean
  /** Show a subagent's or task's own view; a card is inert without one. */
  onOpenSubagent?: (id: string) => void
  onOpenTask?: (id: string) => void
  /** What a find bar matched: those rows show open. */
  found?: Found
}): JSX.Element {
  /** The folded runs the reader opened, by seq, and those they closed while
   *  a find match held them open; the same rule as a row's `useOpen`. */
  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(new Set())
  const [heldShut, setHeldShut] = useState<ReadonlySet<number>>(new Set())
  const flip = (seq: number) => (cur: ReadonlySet<number>): ReadonlySet<number> => {
    const next = new Set(cur)
    if (!next.delete(seq)) next.add(seq)
    return next
  }
  const held = (f: Folded): boolean => f.groups.some((g) => found?.any.has(g.seq) === true)
  const isOpen = (f: Folded): boolean => (held(f) ? !heldShut.has(f.seq) : unfolded.has(f.seq))
  const toggle = (f: Folded): void => (held(f) ? setHeldShut : setUnfolded)(flip(f.seq))
  const shown = condensed ? condense(groups, busy) : groups
  const heldKey = shown.flatMap((g) => (g.kind === 'folded' && held(g) ? [g.seq] : [])).join(',')
  useEffect(() => {
    const still = new Set(heldKey.split(',').map(Number))
    setHeldShut((cur) => ([...cur].every((seq) => still.has(seq)) ? cur : new Set([...cur].filter((seq) => still.has(seq)))))
  }, [heldKey])
  const rows = useShared(shown.flatMap((g) => (g.kind === 'folded' && isOpen(g) ? [g, ...g.groups] : [g])))
  const latestToggle = useRef(toggle)
  latestToggle.current = toggle
  const onToggle = useCallback((f: Folded) => latestToggle.current(f), [])
  /** Calls waiting on an unanswered ask: not running, and not interrupted. */
  const asking = new Set(groups.flatMap((g) => (
    g.kind === 'permission' && g.decided === undefined && g.toolCall !== undefined ? [g.toolCall.toolCallId] : []
  )))
  const progressOf = (g: Extract<Group, { kind: 'tool' }>): 'running' | 'interrupted' | undefined => {
    if (g.background !== undefined) return 'running'
    if (g.interrupted !== undefined || !busy) return 'interrupted'
    return asking.has(g.call.toolCallId) ? undefined : 'running'
  }
  return (
    <div className="break-words text-base">
      {rows.map((g, i) => (
        <Row
          key={g.kind === 'folded' ? `f${String(g.seq)}` : g.seq}
          workspaceId={workspaceId}
          group={g}
          {...(i > 0 ? { after: isStep(g) && isStep(rows[i - 1]) ? 'step' : 'message' } : {})}
          reveal={found?.hidden.has(g.seq) === true}
          open={g.kind === 'folded' && isOpen(g)}
          {...(g.kind === 'tool' ? { progress: progressOf(g) } : {})}
          streaming={busy && i === rows.length - 1}
          live={live}
          dockAsks={dockAsks}
          onToggle={onToggle}
          {...(onAnswerPermission !== undefined ? { onAnswerPermission } : {})}
          {...(waitingOn !== undefined ? { waitingOn } : {})}
          {...(onOpenSubagent !== undefined ? { onOpenSubagent } : {})}
          {...(onOpenTask !== undefined ? { onOpenTask } : {})}
        />
      ))}
    </div>
  )
}

/**
 * `value`, with each part that equals its counterpart in the last render's
 * kept as that same object. Grouping builds every group afresh from the
 * events, so without this a memoized row would see a new group each time.
 */
function useShared<T>(value: T): T {
  const last = useRef(value)
  last.current = replaceEqualDeep(last.current, value)
  return last.current
}

/**
 * One row of the transcript. Memoized, and given props that hold still
 * while its group does, so an event renders the rows it changes rather than
 * the whole conversation.
 */
const Row = memo(function Row({
  workspaceId, group: g, after, reveal, open, progress, streaming, live, dockAsks, onToggle, onAnswerPermission,
  waitingOn, onOpenSubagent, onOpenTask,
}: {
  workspaceId: string
  group: Group | Folded
  /** What the row above is, which sets the gap between them; unset for the
   *  first row. */
  after?: 'step' | 'message'
  /** Open the row: it holds a find match. */
  reveal: boolean
  /** A folded run's rows are shown. */
  open: boolean
  progress?: 'running' | 'interrupted'
  /** The row's text may still be growing. */
  streaming: boolean
  live: boolean
  dockAsks: boolean
  onToggle: (folded: Folded) => void
  onAnswerPermission?: (requestId: string, optionId?: string) => boolean
  waitingOn?: string | null
  onOpenSubagent?: (id: string) => void
  onOpenTask?: (id: string) => void
}): JSX.Element {
  return (
    <div
      data-seq={g.kind === 'folded' ? undefined : g.seq}
      className={clsx(after === 'step' && 'mt-0.5', after === 'message' && 'mt-4')}
    >
      {g.kind !== 'folded' && g.woken !== undefined && (
        <WokenCaption
          causes={g.woken}
          {...(g.at !== undefined ? { at: g.at } : {})}
          {...(onOpenSubagent !== undefined ? { onOpenSubagent } : {})}
          {...(onOpenTask !== undefined ? { onOpenTask } : {})}
        />
      )}
      {g.kind === 'folded' ? (
        <DisclosureRow open={open} onToggle={() => onToggle(g)} expandable icon={MoreIcon}>
          {foldedLabel(g.groups)}
        </DisclosureRow>
      ) : g.kind === 'subagent' ? (
        <ActivityCard
          category={subagentCategory(g.subagent)}
          title={g.subagent.name}
          detail={g.subagent.task}
          state={g.subagent.state}
          live={live}
          {...(onOpenSubagent !== undefined ? { onOpen: () => onOpenSubagent(g.subagent.id) } : {})}
        />
      ) : g.kind === 'task' ? (
        <ActivityCard
          category={taskCategory(g.task)}
          title={g.task.name}
          {...(g.task.summary !== undefined ? { detail: g.task.summary } : {})}
          state={g.task.state}
          live={live}
          {...(onOpenTask !== undefined ? { onOpen: () => onOpenTask(g.task.id) } : {})}
        />
      ) : g.kind === 'compaction' ? (
        <CompactionRow compaction={g.compaction} live={live} reveal={reveal} />
      ) : dockAsks && g.kind === 'permission' && g.decided === undefined ? (
        <div className="flex items-center gap-2 text-md text-warning">
          <YStatus kind="need" />
          <span className="truncate">{g.toolCall?.title ?? 'Permission needed'}: waiting for your answer below</span>
        </div>
      ) : (
        <GroupView
          workspaceId={workspaceId}
          group={g}
          reveal={reveal}
          streaming={streaming}
          {...(progress !== undefined ? { progress } : {})}
          {...(onAnswerPermission !== undefined ? { onAnswerPermission } : {})}
          {...(waitingOn !== undefined ? { waitingOn } : {})}
        />
      )}
    </div>
  )
})

const WAKE_NOUNS: Record<AcpWake['kind'], string> = { task: 'background task', monitor: 'monitor', subagent: 'subagent' }

/** What woke the agent into a run it started itself, each cause opening
 *  the task's or subagent's own view. Kept to one line: a cause too long to
 *  fit is cut short with an ellipsis, its full name in its tooltip. */
function WokenCaption({
  causes,
  at,
  onOpenSubagent,
  onOpenTask,
}: {
  causes: AcpWake[]
  at?: number
  onOpenSubagent?: (id: string) => void
  onOpenTask?: (id: string) => void
}): JSX.Element {
  return (
    <div className="mb-1 flex min-w-0 items-center gap-x-1 whitespace-nowrap text-sm text-subtle">
      {at !== undefined && (
        <>
          <MessageTime at={at} />
          <span className="shrink-0">·</span>
        </>
      )}
      <span className="shrink-0">Woken by</span>
      {causes.map((c, i) => {
        const { id } = c
        const open = c.kind === 'subagent' ? onOpenSubagent : onOpenTask
        const label = c.name === undefined ? `a ${WAKE_NOUNS[c.kind]}` : `${WAKE_NOUNS[c.kind]} ${c.name}`
        const sep = i < causes.length - 1 ? <span className="shrink-0">,</span> : null
        return (
          <span key={i} className="flex min-w-0 items-center">
            {open === undefined || id === undefined ? (
              <span className="truncate" title={label}>{label}</span>
            ) : (
              <YButton variant="link" className="truncate" title={label} onClick={() => open(id)}>
                {label}
              </YButton>
            )}
            {sep}
          </span>
        )
      })}
    </div>
  )
}

/**
 * When a message was sent, in the viewer's own zone (`useTimeZone`),
 * leading the faint caption above it, with the full date and zone on hover.
 * Memoized because reading the zone is slow and a transcript renders one of
 * these per message.
 */
export const MessageTime = memo(function MessageTime({ at }: { at: number }): JSX.Element {
  const timeZone = useTimeZone()
  return (
    <time
      dateTime={new Date(at).toISOString()}
      title={fullTime(at, timeZone)}
      className="shrink-0 whitespace-nowrap text-sm tabular-nums text-subtle"
    >
      {messageTime(at, timeZone)}
    </time>
  )
})

/** Tool calls, thinking and folded runs: one-line rows that stack tightly
 *  into a run of steps, set apart from the messages around them. */
function isStep(g: Group | Folded): boolean {
  return g.kind === 'tool' || g.kind === 'thought' || g.kind === 'folded'
}

function GroupView({
  workspaceId,
  group: g,
  reveal,
  streaming,
  progress,
  onAnswerPermission,
  waitingOn,
}: {
  workspaceId: string
  group: Exclude<Group, { kind: 'subagent' | 'task' | 'compaction' }>
  /** Open the row: it holds a find match. */
  reveal: boolean
  /** The group's text may still be growing (see `Markdown`). */
  streaming: boolean
  /** How to mark an unfinished tool call; see `ToolRow`. */
  progress?: 'running' | 'interrupted'
  onAnswerPermission?: (requestId: string, optionId?: string) => boolean
  waitingOn?: string | null
}): JSX.Element {
  if (g.kind === 'user') {
    // Rendered as plain text, not markdown.
    return (
      <div className="flex flex-col items-start gap-0.5">
        {(g.steered === true || g.at !== undefined) && (
          <div className="flex gap-x-1 px-1 text-sm text-subtle">
            {g.at !== undefined && <MessageTime at={g.at} />}
            {g.steered === true && g.at !== undefined && <span>·</span>}
            {g.steered === true && <span>Sent mid-turn</span>}
          </div>
        )}
        <div className={USER_BUBBLE}>
          <MessageImages images={g.images} workspaceId={workspaceId} />
          {g.text}
        </div>
      </div>
    )
  }
  if (g.kind === 'agent') {
    return (
      <div className="leading-relaxed text-text">
        <Markdown streaming={streaming}>{g.text}</Markdown>
        <MessageImages images={g.images} workspaceId={workspaceId} />
      </div>
    )
  }
  if (g.kind === 'thought') return <ThoughtRow text={g.text} reveal={reveal} streaming={streaming} />
  if (g.kind === 'tool') {
    return (
      <ToolRow
        workspaceId={workspaceId}
        call={g.call}
        reveal={reveal}
        {...(g.output !== undefined ? { output: g.output } : {})}
        {...(progress !== undefined ? { progress } : {})}
      />
    )
  }
  if (g.kind === 'plan') return <PlanRow entries={g.entries} />
  if (g.kind === 'permission') {
    return (
      <PermissionRow
        workspaceId={workspaceId}
        requestId={g.requestId}
        {...(g.toolCall !== undefined ? { toolCall: g.toolCall } : {})}
        {...(g.output !== undefined ? { output: g.output } : {})}
        inView={g.inView === true}
        reveal={reveal}
        options={g.options}
        {...(g.decided !== undefined ? { decided: g.decided } : {})}
        {...(onAnswerPermission !== undefined ? { onAnswer: onAnswerPermission } : {})}
        {...(waitingOn !== undefined ? { waitingOn } : {})}
      />
    )
  }
  if (g.kind === 'turn-end') return <Divider>turn ended: {g.stopReason.replace(/_/g, ' ')}</Divider>
  if (g.kind === 'model-switch') return <Divider>{modelSwitchLabel(g.label)}</Divider>
  return (
    <div className="flex items-start gap-1.5 rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-md text-danger">
      <WarningIcon size={13} className="mt-px shrink-0" />
      <span>{g.message}</span>
    </div>
  )
}

/**
 * The asks a live conversation is blocked on, docked above its composer:
 * each unanswered permission ask as a YAsk, showing the call it is about,
 * with the agent's options (an allow option is the primary answer) and
 * Dismiss. Buttons disable on click; the ask leaves when the server's
 * `permission-resolved` arrives, and a send that fails re-enables them.
 */
export function PendingAsks({ workspaceId, groups, onAnswer }: {
  workspaceId: string
  groups: Group[]
  onAnswer: (requestId: string, optionId?: string) => boolean
}): JSX.Element | null {
  const open = groups.filter((g): g is Extract<Group, { kind: 'permission' }> => g.kind === 'permission' && g.decided === undefined)
  if (open.length === 0) return null
  return (
    <div className="mb-2 flex flex-col gap-2">
      {open.map((g) => <DockedAsk key={g.requestId} workspaceId={workspaceId} ask={g} onAnswer={onAnswer} />)}
    </div>
  )
}

function DockedAsk({ workspaceId, ask, onAnswer }: {
  workspaceId: string
  ask: Extract<Group, { kind: 'permission' }>
  onAnswer: (requestId: string, optionId?: string) => boolean
}): JSX.Element {
  const [sending, setSending] = useState(false)
  const answer = (optionId?: string): void => {
    setSending(true)
    if (!onAnswer(ask.requestId, optionId)) setSending(false)
  }
  return (
    <YAsk
      title={ask.toolCall !== undefined ? `Allow ${ask.toolCall.title}?` : 'Permission needed'}
      busy={sending}
      actions={[
        ...ask.options.map((o) => ({ label: o.name, variant: isAllow(o) ? 'primary' as const : 'secondary' as const, onClick: () => answer(o.optionId) })),
        // Always offered: the turn is blocked until the ask is answered, even
        // when the agent offered only allow options.
        { label: 'Dismiss', variant: 'ghost' as const, onClick: () => answer() },
      ]}
    >
      {ask.toolCall !== undefined && <ToolRow workspaceId={workspaceId} call={ask.toolCall} asked />}
    </YAsk>
  )
}
