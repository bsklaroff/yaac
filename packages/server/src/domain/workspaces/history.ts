import { constants as C } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  acpLogDir,
  AGENT_HISTORY_PARTS,
  agentHistoryDir,
  claudeDir,
  claudeMemoryDirName,
  claudePodCwd,
  claudeProjectDirName,
  codexDir,
  ompDir,
  codexRolloutParent,
  codexRolloutThreadId,
  projectDir,
  workspaceDir,
} from '@yaac/shared/project-paths'
import { conversationIdSchema } from '@yaac/shared/schemas'
import { openRoot, type ConfinedRoot } from '#lib/confined-fs'
import {
  applyWorkspaceEvent,
  listWorkspaceConversations,
  type ConversationLinkRow,
} from '#db'
import { serverLog } from '#lib/log'

/** One directory an agent of the workspace can run in, relative to its
 *  root, with the repo whose checkout it is (`workspaceCwds`). */
export interface AgentCwd {
  cwd: string
  repoId?: string
}

/**
 * Prepare a workspace's agent history before launch
 * (docs/workspace-storage.md).
 *
 * claude files conversations, and its memory, under a folder named for the
 * directory it runs in, so the history keeps one claude folder per `cwds`
 * entry (`claudePodCwd`), and each one's `memory` is the project's memory
 * for that cwd's repo, or for a root that is no checkout
 * (`claudeMemoryDirName`).
 *
 * A runtime that `layers` mounts over the tool homes (k8s) only needs the
 * mount sources: its pods write their history through those mounts, never
 * into the shared homes. Creating them must succeed, since the kubelet would
 * create a missing mount source root-owned.
 *
 * A runtime that can't layer mounts (containerless) has every conversation
 * the workspace owns moved out of the project's shared tool homes into its
 * own `history/`, then gets symlinks in the shared homes pointing into it:
 * claude's folder for each cwd, the memory folders, and each file-history
 * dir and codex rollout. Files a host run writes outside those links are
 * moved in at the next create. The moves are best-effort.
 */
export async function convergeAgentHistory(
  projectId: string,
  workspaceId: string,
  cwds: AgentCwd[],
  runtime: { layers: boolean },
): Promise<void> {
  const history = agentHistoryDir(projectId, workspaceId)
  await Promise.all(AGENT_HISTORY_PARTS.map((part) => fs.mkdir(path.join(history, part), { recursive: true })))
  for (const c of cwds) {
    await fs.mkdir(path.join(history, 'claude', claudePodCwd(c.cwd)), { recursive: true })
    await fs.mkdir(memoryDir(projectId, c), { recursive: true })
  }
  if (runtime.layers) {
    // Every nested mountpoint.
    for (const c of cwds) await fs.mkdir(path.join(history, 'claude', claudePodCwd(c.cwd), 'memory'), { recursive: true })
    await fs.mkdir(path.join(claudeDir(projectId), 'file-history'), { recursive: true })
    await fs.mkdir(path.join(claudeDir(projectId), 'sessions'), { recursive: true })
    await fs.mkdir(path.join(codexDir(projectId), 'sessions'), { recursive: true })
    await fs.mkdir(path.join(ompDir(projectId), 'agent', 'sessions'), { recursive: true })
    return
  }

  const rows = await listWorkspaceConversations(projectId, workspaceId)
  const ids = await conversationIds(projectId, workspaceId, rows)
  const folders = await sharedFolders(projectId, workspaceId, cwds)
  for (const step of [
    () => moveClaude(projectId, history, ids, folders),
    () => moveCodex(projectId, history, ids, rows),
    () => linkOut(projectId, history, cwds, folders),
  ]) {
    await step().catch((err: unknown) => {
      serverLog(`[agent-history] ${projectId}/${workspaceId}: ${String(err)}`)
    })
  }
  await repointRows(projectId, workspaceId, rows, folders)
}

/** The project's claude memory for one cwd: its repo's, or the one for a
 *  workspace root that is no checkout. */
function memoryDir(projectId: string, c: AgentCwd): string {
  return path.join(claudeDir(projectId), 'projects', claudeMemoryDirName(c.repoId), 'memory')
}

/**
 * The names a host claude files each cwd's conversations under in the
 * shared home, mapped to that cwd's folder in the history: the cwd's host
 * path in every spelling (`forms`), and its name in a pod.
 */
async function sharedFolders(projectId: string, workspaceId: string, cwds: AgentCwd[]): Promise<Map<string, string>> {
  const folders = new Map<string, string>()
  for (const { cwd } of cwds) {
    const into = claudePodCwd(cwd)
    folders.set(into, into)
    for (const form of await forms(projectId, path.join(workspaceDir(projectId, workspaceId), cwd))) {
      folders.set(claudeProjectDirName(form), into)
    }
  }
  return folders
}

/** The history folder a conversation filed under `name` in the shared home
 *  belongs in: that cwd's when it is one of the workspace's, else the
 *  root's. */
const folderFor = (folders: Map<string, string>, name: string): string => folders.get(name) ?? claudePodCwd('')

/**
 * Update the transcript path of each row whose file has moved from the shared
 * home into the history. Checks
 * the disk rather than this pass's moves, so an interrupted converge is
 * repaired next time. The shared home is checked `no-links`, since through
 * the links into the history every moved file would look unmoved.
 */
async function repointRows(
  projectId: string,
  workspaceId: string,
  rows: ConversationLinkRow[],
  folders: Map<string, string>,
): Promise<void> {
  const project = projectDir(projectId)
  const sessions = []
  for (const r of rows) {
    const stored = r.transcriptPath
    const to = stored === undefined ? undefined : historyDestination(workspaceId, stored, folders)
    if (stored === undefined || to === undefined) continue
    const [tool, ...rel] = stored.split('/')
    const home = await openRoot(path.join(project, tool), 'no-links').catch(() => null)
    if (home !== null && await home.stat(rel.join('/')) !== null) continue
    if (!await fs.lstat(path.join(project, to)).then(() => true, () => false)) continue
    sessions.push({ tool: r.tool, conversationId: r.conversationId, transcriptPath: to })
  }
  if (sessions.length > 0) {
    await applyWorkspaceEvent({ type: 'conversations-discovered', projectId, workspaceId, sessions })
  }
}

/** The project-relative history path a shared-home path moves to, or
 *  undefined if converge doesn't move it. */
function historyDestination(workspaceId: string, stored: string, folders: Map<string, string>): string | undefined {
  const [tool, sub, ...rest] = stored.split('/')
  const into = (part: string, ...tail: string[]): string => path.join('history', workspaceId, part, ...tail)
  if (tool === 'claude' && sub === 'projects' && rest.length >= 2) {
    return into('claude', folderFor(folders, rest[0]), ...rest.slice(1))
  }
  if (tool === 'codex' && sub === 'sessions' && rest.length >= 1) return into('codex', ...rest)
  return undefined
}

/**
 * Delete a workspace's history and the links into it from the shared homes,
 * which would otherwise dangle. Only for a workspace being removed; a stop
 * keeps everything.
 *
 * Also removes the `session-env/<id>` dir claude makes in the shared home
 * for every conversation (usually empty, never cleaned up by claude), for
 * each conversation in the history and the workspace id a `tui` agent's
 * first conversation takes.
 */
export async function removeAgentHistory(projectId: string, workspaceId: string): Promise<void> {
  const history = agentHistoryDir(projectId, workspaceId)
  const projects = path.join(claudeDir(projectId), 'projects')
  const conversations = (await filesUnder(path.join(history, 'claude'), 1))
    .filter((rel) => rel.endsWith('.jsonl'))
    .map((rel) => path.basename(rel, '.jsonl'))
  const home = await openRoot(claudeDir(projectId), 'no-links').catch(() => null)
  for (const sid of new Set([workspaceId, ...conversations])) {
    if (!conversationIdSchema.safeParse(sid).success) continue
    await home?.removeTree(`session-env/${sid}`).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      serverLog(`[agent-history] ${projectId}/${workspaceId}: remove session-env/${sid}: ${String(err)}`)
    })
  }
  const links = [
    // Each cwd's folder, under whatever spelling of its path it was linked.
    ...(await fs.readdir(projects).catch(() => [])).map((name) => path.join(projects, name)),
    ...(await fs.readdir(path.join(history, 'claude-file-history')).catch(() => []))
      .map((sid) => path.join(claudeDir(projectId), 'file-history', sid)),
    ...(await filesUnder(path.join(history, 'codex')))
      .map((rel) => path.join(codexDir(projectId), 'sessions', rel)),
  ]
  // Only remove links that still point into this history.
  for (const link of links) {
    const to = await fs.readlink(link).catch(() => null)
    if (to !== null && path.resolve(path.dirname(link), to).startsWith(`${history}${path.sep}`)) await fs.unlink(link)
  }
  await fs.rm(history, { recursive: true, force: true })
}

/**
 * Move `rel` under a shared home to `dest` in the history. The home is opened
 * `no-links` because a pod may have written there: a symlink along the path
 * is refused and one at the leaf is left alone. Never overwrites; a taken
 * destination is logged and skipped.
 */
async function moveIn(home: ConfinedRoot, rel: string, dest: string): Promise<void> {
  const at = await home.parent(rel).catch(() => null)
  if (at === null) return
  try {
    const source = at.dir.child(at.name)
    const stat = await fs.lstat(source).catch(() => null)
    if (stat === null || stat.isSymbolicLink()) return
    if (await fs.lstat(dest).then(() => true, () => false)) {
      serverLog(`[agent-history] ${path.join(home.real, rel)}: ${dest} is taken; left in place`)
      return
    }
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.rename(source, dest)
  } finally {
    await at.dir.close()
  }
}

/**
 * This workspace's conversation ids: every one its rows name, every one acpd
 * recorded (an ACP conversation fires no hook but still writes a transcript),
 * and the workspace id (used by the pinned first conversation). Excludes
 * any id failing the id schema, since each becomes a path.
 */
async function conversationIds(
  projectId: string,
  workspaceId: string,
  rows: ConversationLinkRow[],
): Promise<Set<string>> {
  const records = (await fs.readdir(acpLogDir(projectId, workspaceId)).catch(() => []))
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => name.slice(0, -'.jsonl'.length))
  const ids = [workspaceId, ...rows.map((r) => r.conversationId), ...records]
  return new Set(ids.filter((id) => conversationIdSchema.safeParse(id).success))
}

/**
 * Move claude's files: each conversation's transcript and companion dir (tool
 * results, subagents) from whatever folder of the shared home it was filed
 * under into the history's folder for that cwd (`folderFor`), plus its
 * file-history (used by `/rewind`).
 */
async function moveClaude(projectId: string, history: string, ids: Set<string>, folders: Map<string, string>): Promise<void> {
  const home = await openRoot(claudeDir(projectId), 'no-links').catch(() => null)
  if (home === null) return
  for (const cwd of await home.readdir('projects')) {
    if (!cwd.isDirectory()) continue
    const into = path.join(history, 'claude', folderFor(folders, cwd.name))
    for (const id of ids) {
      await moveIn(home, `projects/${cwd.name}/${id}.jsonl`, path.join(into, `${id}.jsonl`))
      await moveIn(home, `projects/${cwd.name}/${id}`, path.join(into, id))
    }
  }
  for (const id of ids) {
    await moveIn(home, `file-history/${id}`, path.join(history, 'claude-file-history', id))
  }
}

/**
 * Move codex's rollouts (matched by the thread id in the name, or by a row's
 * recorded path) to the same relative path under the history's `codex/`.
 *
 * A `spawn_agent` child or fork is its own thread and may be in no row, so
 * the set is extended with any rollout whose parent (first line) is already
 * in it, until nothing is added. Parents come from the rollouts, not codex's
 * sqlite, which may be absent.
 */
async function moveCodex(
  projectId: string,
  history: string,
  ids: Set<string>,
  rows: ConversationLinkRow[],
): Promise<void> {
  const home = await openRoot(codexDir(projectId), 'no-links').catch(() => null)
  if (home === null) return
  const rollouts: Array<{ rel: string; thread: string | undefined; parent?: Promise<string | undefined> }> = []
  const walk = async (rel: string, depth: number): Promise<void> => {
    for (const e of await home.readdir(rel)) {
      const child = `${rel}/${e.name}`
      if (e.isFile()) rollouts.push({ rel: child, thread: codexRolloutThreadId(e.name) })
      else if (e.isDirectory() && depth > 0) await walk(child, depth - 1)
    }
  }
  // `sessions/<YYYY>/<MM>/<DD>/`.
  await walk('sessions', 3)

  const threads = new Set(ids)
  const parentOf = (r: typeof rollouts[number]): Promise<string | undefined> => {
    r.parent ??= r.rel.endsWith('.jsonl')
      ? codexRolloutParent(() => home.open(r.rel, C.O_RDONLY))
      : Promise.resolve(undefined)
    return r.parent
  }
  for (let grew = true; grew;) {
    grew = false
    for (const r of rollouts) {
      if (r.thread === undefined || threads.has(r.thread)) continue
      const parent = await parentOf(r)
      if (parent !== undefined && threads.has(parent)) {
        threads.add(r.thread)
        grew = true
      }
    }
  }

  const recorded = new Set(rows.flatMap((r) =>
    r.tool === 'codex' && r.transcriptPath?.startsWith('codex/') === true
      ? [r.transcriptPath.slice('codex/'.length)]
      : []))
  for (const r of rollouts) {
    if ((r.thread === undefined || !threads.has(r.thread)) && !recorded.has(r.rel)) continue
    await moveIn(home, r.rel, path.join(history, 'codex', r.rel.slice('sessions/'.length)))
  }
}

/**
 * Plant symlinks in the shared homes for a host (containerless) workspace,
 * which has no mounts:
 *
 * - claude's folder for each cwd, linked to the history's, so host
 *   conversations are written straight into it. An existing real folder is
 *   first emptied into the history.
 * - the `memory` folder among each cwd's conversations, linked to the
 *   project's memory for it (which a pod mounts at the same place), so
 *   auto-memory is shared across drivers and workspaces. claude keys memory
 *   on the git root it starts in, which is the cwd itself: a checkout's
 *   root, or a workspace root with no repository above it.
 * - each file-history dir and codex rollout, at the path claude or codex
 *   looks for it.
 *
 * Every spelling of each path gets a link: the data dir as named and as
 * resolved (macOS's `/var` is `/private/var`).
 */
async function linkOut(projectId: string, history: string, cwds: AgentCwd[], folders: Map<string, string>): Promise<void> {
  const projects = path.join(claudeDir(projectId), 'projects')
  const pod = new Set(cwds.map((c) => claudePodCwd(c.cwd)))
  for (const [name, into] of folders) {
    // A pod's own name for a cwd is no host path; nothing runs there.
    if (pod.has(name)) continue
    const link = path.join(projects, name)
    const conversations = path.join(history, 'claude', into)
    const stat = await fs.lstat(link).catch(() => null)
    if (stat?.isDirectory() === true) {
      const home = await openRoot(claudeDir(projectId), 'no-links')
      for (const entry of await fs.readdir(link)) {
        await moveIn(home, `projects/${name}/${entry}`, path.join(conversations, entry))
      }
      if (!await fs.rmdir(link).then(() => true, () => false)) {
        serverLog(`[agent-history] ${link}: not empty after moving it in; not linked`)
        continue
      }
    }
    await ensureLink(link, conversations)
  }

  for (const c of cwds) {
    await ensureLink(path.join(history, 'claude', claudePodCwd(c.cwd), 'memory'), memoryDir(projectId, c))
  }

  for (const sid of await fs.readdir(path.join(history, 'claude-file-history'))) {
    await ensureLink(
      path.join(claudeDir(projectId), 'file-history', sid),
      path.join(history, 'claude-file-history', sid),
    )
  }
  for (const rel of await filesUnder(path.join(history, 'codex'))) {
    await ensureLink(path.join(codexDir(projectId), 'sessions', rel), path.join(history, 'codex', rel))
  }
}

/** A relative link at `link` to `target`, replacing a link that points
 *  elsewhere; anything real at `link` is logged and kept. */
async function ensureLink(link: string, target: string): Promise<void> {
  const to = path.relative(path.dirname(link), target)
  const stat = await fs.lstat(link).catch(() => null)
  if (stat?.isSymbolicLink() === true) {
    if (await fs.readlink(link) === to) return
    await fs.unlink(link)
  } else if (stat !== null) {
    serverLog(`[agent-history] ${link} exists; not linked to ${target}`)
    return
  }
  await fs.mkdir(path.dirname(link), { recursive: true })
  await fs.symlink(to, link)
}

/** A project path in every spelling a host tool may resolve it to: as the
 *  data dir names it, and through its links. */
async function forms(projectId: string, of: string): Promise<string[]> {
  const project = projectDir(projectId)
  const real = await fs.realpath(project).catch(() => project)
  const rel = path.relative(project, of)
  return [...new Set([of, path.join(real, rel)])]
}

/** Every file below `dir`, relative to it, or only those at most `depth`
 *  folders down; [] when there is no `dir`. */
async function filesUnder(dir: string, depth = Infinity): Promise<string[]> {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries.filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .filter((rel) => rel.split(path.sep).length - 1 <= depth)
}
