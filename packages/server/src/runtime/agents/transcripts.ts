import { constants as C, type Stats } from 'node:fs'
import fs, { type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  agentHistoryDir,
  claudeDir,
  claudePodCwd,
  claudeProjectDirName,
  codexDir,
  ompDir,
  codexRolloutParent,
  codexRolloutThreadId,
  opencodeCheckpointDir,
  projectDir,
  workspaceDir,
  type AgentHistoryPart,
} from '@yaac/shared/project-paths'
import { conversationIdSchema } from '@yaac/shared/schemas'
import type { AgentMode, AgentTool } from '@yaac/shared/types'
import { serverLog } from '#lib/log'
import { workspacesSandboxed } from '#drivers/driver'
import { openRoot, type ConfinedRoot } from '#lib/confined-fs'
import { acpRecord } from './acp-log'
import { openSandboxDir, openSandboxFile, type SandboxFile } from './sandbox-fs'

/**
 * Where each tool's transcripts live on the host; the only place that knows
 * the per-tool layout. The agent modules read the contents, and the
 * session store records the path.
 *
 * opencode keeps history in a sqlite DB inside the workspace, so its
 * sessions have no path (the first message is fetched over HTTP instead).
 *
 * Transcripts are agent-written files in agent-writable dirs, so each is
 * read confined to its dir (`SandboxFile`), never the whole project dir.
 *
 * A transcript is either in the workspace's own history (`agentHistoryDir`),
 * where every tool writes on both drivers, or in the project's shared tool
 * home when nothing linked it into the history yet, until the next create
 * moves it (docs/workspace-storage.md). Readers check history first.
 */

/** Where one tool's transcripts sit: the part of a workspace's history
 *  holding them, and the shared-home subdirectory it stands in for (the one
 *  a pod's mount covers). */
const TRANSCRIPT_LAYOUT: Record<'claude' | 'codex' | 'omp', {
  home: (projectId: string) => string
  part: AgentHistoryPart
  shared: string
}> = {
  claude: { home: claudeDir, part: 'claude', shared: 'projects' },
  codex: { home: codexDir, part: 'codex', shared: 'sessions' },
  omp: { home: ompDir, part: 'omp', shared: 'agent/sessions' },
}

/** The dirs a tool's transcripts are read under for one workspace, history
 *  first, each as the dir plus the subpath holding transcripts. Empty for a
 *  tool with none on the host; pi writes only to the history. */
function transcriptRoots(projectId: string, workspaceId: string, tool: AgentTool): Array<{ dir: string; sub: string }> {
  if (tool === 'opencode') return []
  if (tool === 'pi') return [{ dir: agentHistoryDir(projectId, workspaceId, tool), sub: '' }]
  const { home, part, shared } = TRANSCRIPT_LAYOUT[tool]
  return [{ dir: agentHistoryDir(projectId, workspaceId, part), sub: '' }, { dir: home(projectId), sub: shared }]
}

const under = (sub: string, rel: string): string => sub === '' ? rel : `${sub}/${rel}`

/**
 * One of a workspace's history dirs, or null when it is not there. A
 * `strict` caller deciding that history is gone gets any other failure (an
 * EIO on a network filesystem, say) thrown rather than read as absent.
 */
async function openHistoryDir(projectId: string, dir: string, strict: boolean): Promise<ConfinedRoot | null> {
  return openSandboxDir(projectId, dir).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException).code
    if (strict && code !== 'ENOENT' && code !== 'ENOTDIR') throw err
    return null
  })
}

/**
 * A claude conversation's transcript where claude files it for one of
 * `cwds`, each relative to the workspace root, the likeliest first
 * (docs/workspace-storage.md "Agent history"). claude names the folder for
 * the directory it ran in, and yaac chose that directory at launch, so the
 * path is computed, never searched for. Each cwd is tried in the workspace's
 * history, then in the shared home: under its name in a pod, where a pod
 * wrote before workspaces had a history of their own, and under the names
 * a host run uses before a create links them into the history.
 *
 * Only for a conversation with no usable recorded path (its pod died before
 * the registry's first tick, say).
 */
async function claudeTranscript(
  projectId: string,
  workspaceId: string,
  conversationId: string,
  cwds: string[],
  strict = false,
): Promise<SandboxFile | undefined> {
  // Validate the id before joining it into a path.
  if (!conversationIdSchema.safeParse(conversationId).success) return undefined
  const name = `${conversationId}.jsonl`
  const project = projectDir(projectId)
  const resolved = await fs.realpath(project).catch(() => project)
  for (const cwd of cwds) {
    const hostPath = path.join(workspaceDir(projectId, workspaceId), cwd)
    const candidates = [
      { dir: agentHistoryDir(projectId, workspaceId, 'claude'), folders: [claudePodCwd(cwd)] },
      {
        dir: claudeDir(projectId),
        folders: [claudePodCwd(cwd), ...[...new Set([hostPath, path.join(resolved, path.relative(project, hostPath))])]
          .map(claudeProjectDirName)].map((name) => `projects/${name}`),
      },
    ]
    for (const { dir, folders } of candidates) {
      const home = await openHistoryDir(projectId, dir, strict)
      if (home === null) continue
      for (const folder of folders) {
        // `stat` reads any failure as absent; a listing throws on all but that.
        const hit = strict
          ? (await home.readdir(folder)).some((e) => e.isFile() && e.name === name)
          : (await home.stat(`${folder}/${name}`))?.isFile() === true
        if (hit) return { projectId, dir, rel: `${folder}/${name}` }
      }
    }
  }
  return undefined
}

/**
 * Transcript paths are always stored and passed **relative to the project
 * directory**: in the in-pod hook's record, the `conversations-discovered` event,
 * and `conversations.transcriptPath`. An absolute path would tie rows to
 * one data-dir location, silently breaking them if it moves
 * (docs/layered-server.md).
 *
 * Project-relative rather than tool-home-relative so the column needs no
 * tool to be read. Decoding still checks the path against the tool's dirs,
 * since anything in the workspace can set the pane that reports it.
 *
 * Encoding can fail (a path outside the project has no relative form), and
 * decoding can refuse.
 */

/** Whether `path.relative` produced something outside the root. */
function escapesRoot(rel: string): boolean {
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel)
}

/** A file under the project directory, in stored form. */
export function toProjectRelative(file: SandboxFile): string {
  return path.relative(projectDir(file.projectId), path.join(file.dir, file.rel))
}

/**
 * The transcript a stored value names, or undefined if this install will
 * not read it. The only decoder; its caller is `recordedTranscript` in
 * `#domain/workspaces`, through which every reader of a recorded path goes.
 *
 * Values outside the tool's shared home and this workspace's history are
 * refused, since the reporting pane can be set by anything in the workspace
 * and could name `known_hosts`, `repo/.git/config` or a sibling's history.
 * Absolute values are refused and logged: only a writer bypassing the
 * encoder could store one, which is a bug.
 */
export function resolveProjectPath(
  projectId: string,
  workspaceId: string,
  tool: AgentTool,
  stored: string,
): SandboxFile | undefined {
  if (path.isAbsolute(stored)) {
    serverLog(`[transcripts] refusing absolute recorded path for ${projectId}: ${stored}`)
    return undefined
  }
  // `path.join` resolves embedded `..`, so a crafted value cannot escape.
  const abs = path.join(projectDir(projectId), stored)
  for (const { dir } of transcriptRoots(projectId, workspaceId, tool)) {
    const rel = path.relative(dir, abs)
    if (!escapesRoot(rel)) return { projectId, dir, rel }
  }
  return undefined
}

/**
 * Where a reported transcript really is, in stored form, or undefined if it
 * is nowhere this workspace may read.
 *
 * The reporter uses the shared home's names (`claude/projects/…`,
 * `codex/sessions/…`), which in a pod are the workspace's history mounted
 * there. So look in history first, then the shared home, and resolve links
 * (a host workspace reaches its history through links). If nothing is there
 * yet (claude writes on its first turn), the path is left for a later pass.
 *
 * pi and omp report no path, so their conversations are found by id. A
 * claude conversation that reports none (one driven over `acp`) is looked
 * for where claude files it for `cwd`, the directory its session runs in
 * (`claudeTranscript`); once it has written there, the path is recorded
 * like a reported one.
 *
 * A path resolving somewhere `resolveProjectPath` would refuse is dropped,
 * since on a host a link could point anywhere.
 */
export async function locateTranscript(
  projectId: string,
  workspaceId: string,
  tool: AgentTool,
  conversationId: string,
  reported: string | undefined,
  cwd: string,
): Promise<string | undefined> {
  if (isPiLike(tool)) {
    const logs = await piSessionLogs(projectId, workspaceId, tool, conversationId)
    const newest = logs[logs.length - 1]
    return newest === undefined ? undefined : toProjectRelative(newest)
  }
  if (tool === 'claude' && reported === undefined) {
    const filed = await claudeTranscript(projectId, workspaceId, conversationId, [cwd])
    return filed === undefined ? undefined : toProjectRelative(filed)
  }
  if (tool === 'opencode' || reported === undefined) return undefined
  const { part, shared } = TRANSCRIPT_LAYOUT[tool]
  const prefix = `${tool}/${shared}/`
  if (!reported.startsWith(prefix)) return undefined
  const rest = reported.slice(prefix.length)
  const project = projectDir(projectId)
  for (const candidate of [path.join(agentHistoryDir(projectId, workspaceId, part), rest), path.join(project, reported)]) {
    const real = await fs.realpath(candidate).catch(() => null)
    if (real === null) continue
    const rel = path.relative(await fs.realpath(project), real)
    if (escapesRoot(rel) || resolveProjectPath(projectId, workspaceId, tool, rel) === undefined) return undefined
    return rel
  }
  return undefined
}

/** The tools that keep pi's session-log layout: omp is a fork of pi. */
function isPiLike(tool: AgentTool): tool is 'pi' | 'omp' {
  return tool === 'pi' || tool === 'omp'
}

/**
 * pi's (or omp's) JSONL logs for one workspace, oldest first. pi names
 * files `<timestamp>_<uuid>.jsonl`, possibly under a cwd-derived subdir, so
 * one level of subdirectories is walked. The timestamp prefix makes a
 * basename sort chronological (mtime would change as pi appends). omp's sit
 * in a cwd-named subdir of its agent dir's `sessions/`, which a pod mounts
 * from the workspace's history; on a host that dir is the project's, shared
 * by its workspaces, and the id picks the conversation out.
 */
async function listPiJsonlFiles(projectId: string, workspaceId: string, tool: 'pi' | 'omp', strict = false): Promise<SandboxFile[]> {
  const found: SandboxFile[] = []
  for (const { dir, sub } of transcriptRoots(projectId, workspaceId, tool)) {
    const home = await openHistoryDir(projectId, dir, strict)
    if (home === null) continue
    const walk = async (rel: string, depth: number): Promise<void> => {
      for (const e of await home.readdir(rel)) {
        const child = under(rel, e.name)
        if (e.isFile() && e.name.endsWith('.jsonl')) found.push({ projectId, dir, rel: child })
        else if (e.isDirectory() && depth > 0) await walk(child, depth - 1)
      }
    }
    await walk(sub, 1)
  }
  return found.sort((a, b) => path.basename(a.rel).localeCompare(path.basename(b.rel)))
}

/**
 * The session id in a pi log filename, `<timestamp>_<sessionId>.jsonl` (we
 * pass pi the id via `--session-id`; omp picks its own). The timestamp has no underscore, so the
 * id follows the first one. Undefined without that separator.
 */
function sessionIdFromPiLog(file: string): string | undefined {
  const base = path.basename(file, '.jsonl')
  const sep = base.indexOf('_')
  if (sep < 0) return undefined
  const id = base.slice(sep + 1)
  return id.length > 0 ? id : undefined
}

/** A conversation's pi or omp logs (oldest first), matched by id. */
async function piSessionLogs(
  projectId: string,
  workspaceId: string,
  tool: 'pi' | 'omp',
  conversationId: string,
  strict = false,
): Promise<SandboxFile[]> {
  const files = await listPiJsonlFiles(projectId, workspaceId, tool, strict)
  return files.filter((f) => sessionIdFromPiLog(f.rel) === conversationId)
}

/**
 * The transcript of a workspace conversation found without a recorded path,
 * or undefined if the tool leaves none (opencode) or has not written one.
 * claude's is named for the conversation, in the folder of the directory it
 * ran in, so `cwds` lists where that may be, the likeliest first
 * (`claudeTranscript`); pi's and omp's newest log wins. codex is not
 * supported: its rollout filename is not derivable from any id, so only a
 * recorded path finds it.
 */
export async function sessionTranscriptPath(
  projectId: string,
  workspaceId: string,
  tool: AgentTool,
  conversationId: string,
  cwds: string[],
): Promise<SandboxFile | undefined> {
  if (tool === 'opencode' || tool === 'codex') return undefined
  if (isPiLike(tool)) {
    const logs = await piSessionLogs(projectId, workspaceId, tool, conversationId)
    return logs[logs.length - 1]
  }
  return claudeTranscript(projectId, workspaceId, conversationId, cwds)
}

/**
 * Whether a conversation's history is where its tool resumes it from:
 * claude's transcript in the folder of `cwd` (the directory its session
 * runs in, which is where claude looks a conversation up), codex's rollout,
 * pi's or omp's log, or for opencode the workspace's database, which is as
 * close as the host can tell without opening it. Only a
 * missing file or dir answers false; any other failure to look throws, so a
 * passing read error is never taken for lost history.
 */
export async function hasConversationHistory(
  projectId: string,
  workspaceId: string,
  { tool, conversationId, cwd }: { tool: AgentTool; conversationId: string; cwd: string },
): Promise<boolean> {
  switch (tool) {
    case 'claude': return await claudeTranscript(projectId, workspaceId, conversationId, [cwd], true) !== undefined
    case 'codex': return (await codexRolloutFiles(projectId, workspaceId, true)).has(conversationId)
    case 'pi':
    case 'omp':
      return (await piSessionLogs(projectId, workspaceId, tool, conversationId, true)).length > 0
    case 'opencode': return await opencodeDatabase(projectId, workspaceId, true) !== undefined
  }
}

/** When the agent last appended to a transcript (or conversation record),
 *  or undefined if it is gone. */
export async function transcriptLastActiveMs(file: SandboxFile): Promise<number | undefined> {
  const root = await openSandboxDir(file.projectId, file.dir).catch(() => null)
  const st = await root?.stat(file.rel)
  return st?.isFile() ? st.mtimeMs : undefined
}

/** The conversation fields `conversationFiles` reads. */
export interface ConversationRef {
  tool: AgentTool
  mode: AgentMode
  conversationId: string
  /** Project-relative, as stored. */
  transcriptPath?: string
  /** Where claude may have filed it when no path is recorded
   *  (`sessionTranscriptPath`); the workspace root when absent. */
  cwds?: string[]
}

/** One file of a conversation's history, named as it is handed out. */
export interface ConversationFile {
  name: string
  file: SandboxFile
  /** As listed; a live file may since have grown. */
  size: number
  mtimeMs: number
  /** An SQLite database, read through `openConversationFile`. */
  sqlite?: boolean
}

/** A candidate file, before `conversationFiles` stats it. */
type Candidate = Omit<ConversationFile, 'size' | 'mtimeMs'>

/** The name acpd's record of an `acp` conversation is handed out under. */
export const ACP_RECORD_NAME = 'acpd.jsonl'

/** The name opencode's database is handed out under. */
const OPENCODE_DB_NAME = 'opencode.db'

/**
 * Every file each of a workspace's conversations left on the host, keyed by
 * conversation id, the tool's own transcript first:
 *
 *  - claude: `<id>.jsonl`, then its companion `<id>/` dir (subagent
 *    transcripts, saved tool results).
 *  - codex: the conversation's rollout, then every rollout descended from it
 *    (`spawn_agent` children and forks, which are threads of their own).
 *  - pi: its session logs.
 *  - opencode: the workspace's database (`OPENCODE_DB_NAME`), which holds
 *    this conversation, its subagents' sessions and the workspace's other
 *    opencode conversations.
 *
 * An `acp` conversation also has acpd's record (`ACP_RECORD_NAME`), the
 * verbatim JSON-RPC stream.
 *
 * Only regular files reached with no link on the way are listed, on either
 * driver: yaac links nothing inside a workspace's history, so a link there
 * was planted, and following one could hand out a sibling's checkout.
 */
export async function conversationFiles(
  projectId: string,
  workspaceId: string,
  sessions: ConversationRef[],
): Promise<Map<string, ConversationFile[]>> {
  const rollouts = sessions.some((s) => s.tool === 'codex') ? await codexRollouts(projectId, workspaceId) : []
  const opencode = sessions.some((s) => s.tool === 'opencode') ? await opencodeDatabase(projectId, workspaceId) : undefined
  const out = new Map<string, ConversationFile[]>()
  for (const s of sessions) {
    const files: Candidate[] = s.tool === 'claude' ? await claudeFiles(projectId, workspaceId, s)
      : s.tool === 'codex' ? codexFiles(s.conversationId, rollouts)
      : isPiLike(s.tool) ? (await piSessionLogs(projectId, workspaceId, s.tool, s.conversationId))
        .map((file) => ({ name: path.basename(file.rel), file }))
      : opencode !== undefined ? [{ name: OPENCODE_DB_NAME, file: opencode, sqlite: true }]
      : []
    const record = s.mode === 'acp' ? acpRecord({ projectId, workspaceId, conversationId: s.conversationId }) : undefined
    if (record !== undefined) files.push({ name: ACP_RECORD_NAME, file: record })
    out.set(s.conversationId, (await Promise.all(files.map(async (f) => {
      const st = await (await openRoot(f.file.dir, 'no-links').catch(() => null))?.stat(f.file.rel)
      return st?.isFile() === true ? [{ ...f, size: st.size, mtimeMs: st.mtimeMs }] : []
    }))).flat())
  }
  return out
}

async function claudeFiles(projectId: string, workspaceId: string, s: ConversationRef): Promise<Candidate[]> {
  const recorded = s.transcriptPath === undefined ? undefined
    : resolveProjectPath(projectId, workspaceId, 'claude', s.transcriptPath)
  const main = recorded !== undefined && await transcriptLastActiveMs(recorded) !== undefined
    ? recorded
    : await claudeTranscript(projectId, workspaceId, s.conversationId, s.cwds ?? [''])
  if (main === undefined) return []
  const companion = main.rel.replace(/\.jsonl$/, '')
  const root = await openRoot(main.dir, 'no-links').catch(() => null)
  if (root === null) return [{ name: path.basename(main.rel), file: main }]
  const below: string[] = []
  // Bounded, since the agent shapes this tree.
  const walk = async (rel: string, depth: number): Promise<void> => {
    for (const e of await root.readdir(rel)) {
      const child = `${rel}/${e.name}`
      if (e.isFile()) below.push(child)
      else if (e.isDirectory() && depth > 0) await walk(child, depth - 1)
    }
  }
  await walk(companion, 8)
  const name = path.basename(companion)
  return [
    { name: path.basename(main.rel), file: main },
    ...below.sort().map((rel) => ({ name: `${name}/${rel.slice(companion.length + 1)}`, file: { projectId, dir: main.dir, rel } })),
  ]
}

interface Rollout {
  file: SandboxFile
  thread: string
  parent: string | undefined
}

/**
 * Every codex rollout a workspace can read, history first, each thread once
 * (a host's shared home links to the history's files, and links are not
 * listed).
 */
async function codexRollouts(projectId: string, workspaceId: string): Promise<Rollout[]> {
  return Promise.all([...await codexRolloutFiles(projectId, workspaceId)].map(async ([thread, file]) => ({
    file,
    thread,
    parent: file.rel.endsWith('.jsonl') ? await codexRolloutParent(() => openSandboxFile(file)) : undefined,
  })))
}

/** Each codex rollout a workspace can read, by thread. */
async function codexRolloutFiles(projectId: string, workspaceId: string, strict = false): Promise<Map<string, SandboxFile>> {
  const found = new Map<string, SandboxFile>()
  for (const { dir, sub } of transcriptRoots(projectId, workspaceId, 'codex')) {
    const home = await openHistoryDir(projectId, dir, strict)
    if (home === null) continue
    const walk = async (rel: string, depth: number): Promise<void> => {
      for (const e of await home.readdir(rel)) {
        const child = under(rel, e.name)
        const thread = e.isFile() ? codexRolloutThreadId(e.name) : undefined
        if (thread !== undefined && !found.has(thread)) found.set(thread, { projectId, dir, rel: child })
        else if (e.isDirectory() && depth > 0) await walk(child, depth - 1)
      }
    }
    // `<YYYY>/<MM>/<DD>/`.
    await walk(sub, 3)
  }
  return found
}

/** A codex conversation's rollout, then its descendants by name. */
function codexFiles(thread: string, rollouts: Rollout[]): Candidate[] {
  const threads = new Set([thread])
  for (let grew = true; grew;) {
    grew = false
    for (const r of rollouts) {
      if (threads.has(r.thread) || r.parent === undefined || !threads.has(r.parent)) continue
      threads.add(r.thread)
      grew = true
    }
  }
  const named = (r: Rollout): Candidate => ({ name: path.basename(r.file.rel), file: r.file })
  return [
    ...rollouts.filter((r) => r.thread === thread).map(named),
    ...rollouts.filter((r) => r.thread !== thread && threads.has(r.thread))
      .map(named).sort((a, b) => a.name.localeCompare(b.name)),
  ]
}

/**
 * The workspace's opencode database, in its checkpoint dir
 * (docs/workspace-storage.md, "opencode"): under k8s a backup-API copy the
 * pod refreshes every few minutes and at stop, under containerless the live
 * working copy.
 */
async function opencodeDatabase(projectId: string, workspaceId: string, strict = false): Promise<SandboxFile | undefined> {
  const dir = opencodeCheckpointDir(projectId, workspaceId)
  const root = await openHistoryDir(projectId, dir, strict)
  const db = (await root?.readdir(''))?.find((e) => e.isFile() && e.name.endsWith('.db') && !e.name.startsWith('.'))
  return db === undefined ? undefined : { projectId, dir, rel: db.name }
}

/**
 * Open a conversation file for reading, or null when it is gone. Like the
 * listing, it refuses any link on the way.
 *
 * A database is opened as a consistent copy. A sandboxed workspace's is
 * never opened with SQLite, since the workspace wrote it: its checkpoint is
 * already a backup-API copy with no sidecars, so its bytes are the copy.
 * A host workspace's is live. With no `-wal` beside it, it was closed
 * cleanly and the file is the whole database; with one, an agent may be
 * writing, so it is backed up through a read-only connection, into a temp
 * file that is unlinked once open.
 *
 * SQLite opens by path, so that path is checked first: the database must
 * really be where it was listed and neither sidecar a link. A link swapped
 * in after the check would still be followed. That is accepted because only
 * a host workspace reaches this, and it has no sandbox to escape: it could
 * read whatever the link names itself.
 */
export async function openConversationFile(f: ConversationFile): Promise<FileHandle | null> {
  const plain = (): Promise<FileHandle | null> =>
    openRoot(f.file.dir, 'no-links').then((root) => root.open(f.file.rel, C.O_RDONLY)).catch(() => null)
  if (f.sqlite !== true || workspacesSandboxed()) return plain()
  const live = path.join(f.file.dir, f.file.rel)
  const sidecar = (suffix: string): Promise<Stats | null> =>
    fs.lstat(`${live}${suffix}`).catch(() => null)
  const wal = await sidecar('-wal')
  if (wal === null) return plain()
  const listed = path.join(await fs.realpath(f.file.dir).catch(() => ''), f.file.rel)
  if (await fs.realpath(live).catch(() => null) !== listed || wal.isSymbolicLink()
    || (await sidecar('-shm'))?.isSymbolicLink() === true) return null
  // Loaded only here, so the rest of the server never pays for it (an
  // ExperimentalWarning on Node 22, no `backup` before 22.16).
  /* eslint-disable-next-line no-restricted-syntax -- deferring it is the point; see above */
  const { backup, DatabaseSync } = await import('node:sqlite')
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'yaac-sqlite-'))
  try {
    const db = new DatabaseSync(live, { readOnly: true })
    try {
      await backup(db, path.join(tmp, 'copy.db'))
    } finally {
      db.close()
    }
    return await fs.open(path.join(tmp, 'copy.db'), 'r')
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}
