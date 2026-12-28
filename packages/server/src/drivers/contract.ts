import type { Duplex } from 'node:stream'
import type {
  NodeDisk,
  AgentMode,
  AgentStatus,
  AgentTool,
  DriverKind,
  EgressAllowlist,
  GitAuthFailure,
  ComponentUsage,
  ImageLayerName,
  NodeUsage,
  PortForwardConfig,
  PortMapping,
  RefreshedToolCredentials,
  SecretProxyRule,
  ToolCredentialBundle,
  UsageTotals,
  WorkspaceDeathCause,
  WorkspaceResourceUse,
  ProjectConfig,
  SiteEdge,
  SiteTailnetState,
} from '@yaac/shared/types'

/**
 * The `WorkspaceDriver` contract and the types it answers in: what the
 * substrate can see right now (docs/layered-server.md). Durable facts
 * (titles, pins, conversations) live in `#db`; a workspace list joins the
 * two.
 *
 * This file imports only shared types (an eslint zone enforces it), so
 * callers load no cluster code. There are two drivers, k8s and
 * containerless, so no verb here names a Job, label or namespace.
 */

/** What `reapNodeLocal` must keep, from the caller's records. If they
 *  cannot be read, the caller skips the sweep rather than pass empty sets. */
export interface NodeLocalLiveSet {
  projectIds: ReadonlySet<string>
  workspaceIds: ReadonlySet<string>
  /** `<workspace id>/<life>` of each life whose tree is done with (its
   *  life stamped), removed even while its workspace is live again. */
  doneTrees?: ReadonlySet<string>
}

/**
 * A workspace as the substrate sees it: what a resolver needs to address it.
 * Durable facts live in `#db`; liveness is in `#runtime/status`'s
 * `WorkspaceRuntimeReport`.
 */
export interface RuntimeHandle {
  workspaceId: string
  projectId: string
  /** The runtime's name for the unit; what an exec addresses. */
  jobName: string
  running: boolean
  /** Lowercased runtime phase — `running`, `pending`, `failed`, … */
  state: string
  labels: Record<string, string>
  createdAtMs: number
  /** Being torn down. Shown as "terminating…" and skipped by the liveness
   *  probe and the reaper. */
  terminating: boolean
  /**
   * Why the runtime stopped. Only meaningful once `running` is false. The
   * reaper reads it before its teardown destroys the evidence.
   */
  deathCause: WorkspaceDeathCause
  /** The node it runs on, once scheduled, where a runtime has nodes. */
  node?: string
  /**
   * The public site it is a release of, set when it launched and kept for
   * as long as it runs, whatever becomes of the site's rows or its own.
   */
  siteId?: string
}

/**
 * A life's files on its node (docs/node-local-workspaces.md "Layout"),
 * as the server names them: the runtime mounts these into the workspace and
 * its tree container, and a salvage pod.
 */
export interface WorkspaceTree {
  /** The life's name: its tree dir's and its checkpoint folder's. */
  life: string
  /** The life's dir on the NODE-LOCAL tier, holding `tree/` and `scratch/`. */
  lifeDir: string
  /** The workspace's checkpoint log on the GLOBAL tier. */
  checkpointsDir: string
  /** Each checkout: its repo's id, its folder under the workspace root, and
   *  its git dir on the GLOBAL tier, mounted there in the workspace. */
  checkouts: Array<{ id: string; path: string; gitDir: string }>
  /** Main clones a checkout borrows objects from, mounted read-only at
   *  their own paths. */
  mainClones: string[]
  /** The staged `yaac-tree` program the tree container runs. */
  program: string
  /** The start restores a checkpoint, which can take minutes. */
  restoring: boolean
}

export interface AgentLiveness {
  handle: string
  status: AgentStatus
  waitingSinceMs?: number
}

/**
 * The window that keeps a workspace's tmux server running whatever its
 * sessions do: the first one `new-session` opens, running a keepalive. Each
 * driver opens it as `KEEPER_STARTING`, and the create that launched the
 * workspace renames it once its setup is done, so a workspace whose create
 * died partway through can be told from one with no sessions
 * (`probeSetupState` in `#runtime/status`).
 */
export const KEEPER_WINDOW = '_yaac'
export const KEEPER_STARTING = '_yaac-starting'

/** One tmux window of a workspace, as its status watcher last listed it. */
export interface WorkspaceWindow {
  /** tmux's id for it (`@3`). */
  id: string
  name: string
  /** Its process exited and its pane is kept (`remain-on-exit`). */
  dead: boolean
  /** The exit status of a dead pane. */
  exitStatus?: number
  /** A step's ready check passed (docs/workspace-steps.md). */
  ready?: true
}

/**
 * What a teardown addresses: the workspace plus the runtime's name for its
 * unit. The unit name always comes from the runtime, never built by a
 * caller, and is carried along because a stop may need it after the
 * workspace is gone.
 */
export interface TeardownTarget {
  projectId: string
  workspaceId: string
  unitName: string
}

/**
 * A unit the runtime still holds after its workspace is gone (e.g. a Job
 * outliving its pod). The orphan sweep finds these.
 */
export interface StrayUnit {
  workspaceId: string
  unitName: string
  projectId: string
  /** Lets a sweep tell an orphan from a launch whose workspace has not
   *  appeared yet. */
  createdAtMs: number
}

/**
 * One reconcile pass's shared view of the runtime. Each read is memoized, so
 * every step in the pass sees the same instant (and the same failure), and
 * the reaper never judges absence against a different view.
 */
export interface RuntimeSnapshot {
  /** Whether this is the periodic run-everything pass. */
  resync: boolean
  /** When the view was taken. Every listing it answers is read at or after
   *  this, so a workspace whose create settled since may be missing. */
  takenAtMs: number
  /** Every workspace the runtime is holding. */
  workspaces(): Promise<RuntimeHandle[]>
  /** Units whose workspace is gone — see `StrayUnit`. */
  strayUnits(): Promise<StrayUnit[]>
}

/**
 * One use of a git credential: a repo a project links, which that
 * project's workspaces may reach with it (docs/project-repos.md
 * "Credentials per repo"). The egress path uses a credential for the repos
 * it is granted for and nothing else.
 */
export interface RepoGrant {
  projectId: string
  repoId: string
  /** The remote's host, and the repo's path there (`owner/repo`, no
   *  leading slash or `.git`). */
  host: string
  path: string
  /** Refuse every git write to the repo from this project's workspaces. */
  readOnly: boolean
  /** An https GitHub repo's token may be the project's `GH_TOKEN`; never
   *  honored while `readOnly`. */
  ghToken: boolean
}

/** One HTTPS token and the repos it is granted for (docs/git-credentials.md). */
export interface HttpsCredentialEntry {
  token: string
  grants: RepoGrant[]
}

/**
 * One SSH key and the repos it is granted for, each with its remote's
 * trusted host key. Carries the key material itself: keys live encrypted in
 * the database, and the driver hands them to whatever logs in (the proxy,
 * or a per-workspace ssh-agent under containerless).
 */
export interface SshCredentialEntry {
  privateKey: string
  /** The public key, one OpenSSH line. */
  publicKey: string
  grants: Array<RepoGrant & { knownHostsEntry: string }>
}

/**
 * Everything the egress path injects: the tool credential files, HTTPS git
 * tokens and SSH keys. Pushed to the driver whole on every change; the
 * driver never reads the store itself. Ignored without mediated egress.
 */
export interface CredentialBundle extends ToolCredentialBundle {
  git: HttpsCredentialEntry[]
  ssh: SshCredentialEntry[]
}

/**
 * A hostPath mount's required type, spelled as in Kubernetes ('' means
 * anything; absent means a directory). The k8s driver's manifest assignment
 * catches drift from the Kubernetes type.
 */
type HostPathKind = 'Directory' | 'DirectoryOrCreate' | 'File' | 'FileOrCreate' | ''

type MountSource =
  | { kind: 'hostPath'; path: string; type?: HostPathKind }
  | { kind: 'emptyDir' }
  /** A volume `ensureVolume` made ready; only a driver with volumes is
   *  handed one. */
  | { kind: 'volume'; volumeId: string }

/**
 * A volume as a driver acts on it (docs/workspace-volumes.md). The lease
 * that says which workspace may mount it is the caller's.
 */
export interface VolumeRef {
  id: string
  /** The size asked for, as a Kubernetes quantity. */
  size: string
  /** Its disk was bound and kept once, so a missing one must never be
   *  replaced by an empty one. */
  pinned: boolean
}

/** One path made visible inside a workspace, and where it comes from. */
export interface WorkspaceMount {
  source: MountSource
  mountPath: string
  readOnly?: boolean
}

/**
 * What one workspace may consume. The caller sets the policy; the driver
 * enforces it however it can.
 */
export interface WorkspaceResources {
  memoryRequestBytes: number
  memoryLimitBytes: number
  cpuRequestMillis: number
  cpuLimitMillis: number
  ephemeralStorageRequestBytes: number
  ephemeralStorageLimitBytes: number
}


/**
 * Inputs for `prepareSubstrate`: what must be set up around a workspace
 * before launch (egress registration, registry plumbing). The caller
 * resolves them; the driver decides how they become registries and
 * policies.
 */
export interface SubstrateIntent {
  projectId: string
  workspaceId: string
  /** The credential owner whose bundle the workspace spends (see
   *  `syncCredentials`). */
  owner: string
  config: ProjectConfig
  allowlist: EgressAllowlist
  /** Injection rules for the project's proxied secrets. Values travel
   *  separately (`syncProjectSecrets`). */
  proxySecretRules: Record<string, SecretProxyRule>
  onProgress?: (message: string) => void
}

/**
 * The result of `prepareSubstrate`, opaque to callers because it holds
 * driver-specific details (proxy address, stream token, extra mounts). The
 * caller passes it back on launch; one per create, so launch retries do not
 * redo the preparation.
 */
export interface WorkspaceSubstrate {
  readonly kind: 'workspace-substrate'
}

/**
 * One repo's git credential in the form the workspace's own git needs.
 * Only given to a driver without mediated egress, whose workspace must hold
 * the real credentials (docs/containerless-driver.md), one per checkout.
 * `host` and `path` name the repo (`path` as `owner/repo`), so git picks
 * each repo's own credential. The SSH variant is the OpenSSH private key
 * `ssh-add -` reads, with its public key; containerless loads it into a
 * per-workspace ssh-agent so the workspace never holds a copy. The hosted
 * variant is for the remotes the server hosts (docs/hosted-projects.md):
 * the server's loopback origin and the workspace's yaac-mama token, which
 * is its identity there; one covers every hosted repo.
 */
export type WorkspaceGitCredential =
  | { kind: 'https'; host: string; path: string; token: string }
  | { kind: 'ssh'; host: string; path: string; privateKey: string; publicKey: string }
  | { kind: 'hosted'; origin: string; token: string }

/**
 * A spare: a workspace unit that belongs to no project, warmed for one
 * image and scratch size, which a start takes before it names its
 * workspace, so the spare's id becomes the workspace's
 * (docs/generic-workspace-pods.md "Pool policy").
 */
export interface SpareUnit {
  workspaceId: string
  jobName: string
  image: string
  scratchBytes: number
  node?: string
  createdAtMs: number
  /** Up, and so can be taken. */
  ready: boolean
  /** Ended or being deleted: it will never be ready. */
  failed: boolean
  /** Taken by a start that never launched it: a server died between. */
  orphaned: boolean
  /** A Job whose pod is not made yet, so its pool is not known yet. */
  pending?: true
  /** A per-project spare an older server made, and its project, whose
   *  files hold its checkout (docs/legacy-compat-shims.md). */
  projectId?: string
}

/**
 * A workspace to launch, in substrate-neutral terms. `env` and `mounts` are
 * the caller's; the driver adds its own (transport token, CA trust, and
 * what its cluster needs).
 */
export interface WorkspaceSpec {
  projectId: string
  workspaceId: string
  /** The image ref to launch (`imageRef` of the tag `#domain/images`
   *  chose). Absent for a driver that runs no images. */
  image?: string
  /** Caller-decided `NAME=VALUE` entries; the runtime appends its own. */
  env: string[]
  /**
   * Names in `env` whose values are credentials. The driver passes them to
   * the workspace but never stores them in its own durable records.
   */
  secretEnvKeys: string[]
  /**
   * Names of the project's run secrets the workspace gets as real values,
   * from what `syncProjectSecrets` last stored, so no value is written into
   * the workspace's own spec. Only with mediated egress; without it they
   * are `env` entries like any secret.
   */
  runSecrets?: string[]
  /** Caller-decided mounts; the runtime appends its own. */
  mounts: WorkspaceMount[]
  /**
   * Package and build-output dirs inside the checkout (e.g. `node_modules`),
   * as the workspace sees them. Disposable and rebuilt by init steps; the
   * caller has created them. The driver decides how to back them and where
   * the package store goes, since it must share their filesystem to
   * hardlink.
   */
  scratchDirs: string[]
  /**
   * The most the scratch dirs may hold together, one size for the project
   * (docs/generic-workspace-pods.md "Scratch dirs"). Part of what a spare is
   * warmed for. A runtime whose scratch dirs are plain folders on the host
   * enforces no size and ignores it.
   */
  scratchBytes: number
  /**
   * Where the workspace's files live when they are on its node rather than
   * among `mounts` (docs/node-local-workspaces.md). A runtime whose
   * workspaces run on the host ignores it, as it ignores `scratchDirs`.
   */
  tree?: WorkspaceTree
  resources: WorkspaceResources
  /**
   * Where its shells and steps start, relative to the workspace dir: `''`
   * or one checkout's path, which the caller has created.
   */
  cwd: string
  /**
   * Set when a checkout's remote is SSH: the host path of a known_hosts
   * file holding each such remote's trusted host key. The driver decides
   * how keys and tunnel reach the workspace, and which host keys the
   * workspace itself must trust.
   */
  ssh?: { knownHostsFile: string }
  /** The real git credentials, one per checkout that needs one; set only
   *  without mediated egress. */
  gitCredentials: WorkspaceGitCredential[]
  /** The receipt from this workspace's `prepareSubstrate`. */
  substrate: WorkspaceSubstrate
  /**
   * Set for a release of a public site (docs/public-sites.md): the site's
   * id, which marks the workspace as serving the internet. The driver
   * admits the site's router to it, keeps it from calling the server, and
   * ranks it above dev workspaces under node pressure.
   */
  siteId?: string
  /**
   * A running workspace this one must share a node with, because both
   * mount one volume during a deploy's handoff and the volume's storage
   * may be attachable on one node only. Ignored where storage is not.
   */
  colocateWith?: string
  onProgress?: (message: string) => void
}

/**
 * A command ran inside the workspace and exited nonzero. Unlike a transport
 * failure, this proves something about the workspace.
 *
 * `verifyAgentWindowAlive` and the stale reaper's tmux probe conclude an
 * agent or workspace is dead only on this error; treating a network blip as
 * death would reap a live workspace. A driver that cannot tell the two apart
 * must report a transport failure, never this.
 */
export class WorkspaceExecError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly stdout: string,
    readonly stderr: string,
    opts?: { cause?: unknown },
  ) {
    super(message, opts)
    this.name = 'WorkspaceExecError'
  }
}

/**
 * A `child_process`-shaped stream into a workspace, used by the agent
 * drivers (tmux control mode for `tui`, acpd's JSON-RPC for `acp`). A real
 * local child satisfies it as-is.
 */
export interface StreamChild {
  stdin: { write(data: string): void } | null
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): void } | null
  stderr: { on(event: 'data', cb: (chunk: Buffer | string) => void): void } | null
  on(event: 'exit' | 'error', cb: (...args: unknown[]) => void): void
  kill(signal?: NodeJS.Signals): boolean
}

/** A PTY stream into a workspace, for terminal viewers. `kill()` with no
 *  signal drops the stream; with one, it signals the process inside. */
export interface StreamPty {
  onData(cb: (data: string) => void): void
  onExit(cb: (e: { exitCode: number }) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

/**
 * An event source that can mark a reconcile pass dirty. The named ones are
 * workspace/unit changes on the substrate, a change in a workspace's live
 * conversations or its window listing, an unhealthy agent connection (liveness must then be
 * probed), and a public site's drain or backoff coming due. Any other string is a driver's own source (e.g. a credential
 * rotation the egress proxy captured). There is no polling; the periodic resync covers a
 * missed event.
 */
export const MEDIATOR_TRIGGERS = [
  'workspaces',
  'units',
  'live-agents',
  'windows',
  'status-streams',
  'sites',
] as const

/** Typed so a renamed trigger breaks compilation at its raise sites. */
type MediatorTrigger = typeof MEDIATOR_TRIGGERS[number]

export type ReconcileTrigger = MediatorTrigger | (string & {})

export interface ReconcileStep {
  name: string
  /** Sources that dirty this step; every step also runs on resync. */
  triggers: readonly ReconcileTrigger[]
  /** Minimum ms between successful runs, for upkeep too costly for every
   *  pass; the reconciler keeps the clock, and a failed run retries on the
   *  next resync. */
  every?: number
  run: (ctx: PassContext) => Promise<void>
}

export interface PassContext {
  /** Which sources dirtied this pass. */
  triggers: ReadonlySet<ReconcileTrigger>
  /** Whether this is the periodic run-everything pass. */
  resync: boolean
  /** Aborted on shutdown, so a step that fans out can stop early. */
  signal: AbortSignal
  /** The pass's shared runtime view — memoized, created on first use. */
  snapshot: () => RuntimeSnapshot
  /** The ids of the projects that exist, memoized. Passed down so driver
   *  steps never read `#db`. Rejects if unreadable rather than resolving
   *  empty, which a garbage-collecting step would read as "collect
   *  everything". */
  projectIds: () => Promise<string[]>
  /** Images a launch may still need though nothing runs them: what a public
   *  site's replacement or restart launches again (docs/public-sites.md). */
  pinnedImages: () => Promise<string[]>
  /**
   * Every project and user image tag the registry must keep: each image's
   * newest builds and the builds in progress (docs/image-gc.md). Rejects if
   * unreadable, which the registry GC reads as "retire nothing".
   */
  keptImageTags: () => Promise<string[]>
  /**
   * Whether a teardown was issued for this workspace but is not yet visible
   * in the substrate. The marks live in `#runtime`, which drivers cannot
   * import, so they are passed down.
   */
  terminating: (workspaceId: string) => boolean
  /**
   * Run this step again at `atMs`, for work it skipped that only time
   * makes due, such as a unit still in its startup grace. Otherwise
   * nothing would run it before the next resync. The earliest request
   * since the step's last wake stands.
   */
  wakeAt: (atMs: number) => void
}

/**
 * One untrusted layer of an image chain, as `#domain/images` resolved it
 * from a revision (docs/image-builds.md "Images, revisions and builds"): the driver is handed
 * the content, never looks a revision up.
 */
export interface ImageLayerSource {
  layer: 'project' | 'user'
  /** The Dockerfile's text. */
  dockerfile: string
  /** The revision's support files, materialized: the build context. */
  contextDir: string
  /** The revision's content hash, from its Dockerfile and file manifest. */
  contentHash: string
  /** Names the layer's build cache: the image for a project layer, the
   *  project image it tops (or `stock`) for a user layer, so images of one
   *  project never overwrite each other's cache. */
  cacheKey: string
}

/** What an image is built from: a project, and its untrusted layers in order
 *  (the project layer, then its owner's user layer; either may be absent). */
export interface ImageChainSpec {
  projectId: string
  layers: ImageLayerSource[]
}

/** A chain's layers by tag, yaac-shipped ones first, and the tag a
 *  workspace launches (the last layer's). */
export interface ResolvedImageChain {
  layers: Array<{ name: ImageLayerName; tag: string; parentTag?: string }>
  finalTag: string
}

/** One request to build some of a chain's untrusted layers, in one builder. */
export interface ImageBuildRequest {
  spec: ImageChainSpec
  /** The layers to build, in chain order (what `missingImageLayers` named). */
  layers: ImageLayerName[]
  /** The id the builder's egress is registered under. */
  egressId: string
  /** The project's allowed hosts: all a build may reach. */
  allowedHosts: string[]
  noCache: boolean
  /** Days a build cache is read before a new one starts. */
  cacheMaxDays: number
  /** Aborting stops the build and deletes its builder. */
  signal: AbortSignal
  onLayerStart: (layer: ImageLayerName) => void
  onLine: (layer: ImageLayerName, line: string) => void
}

/** How a build request ended: a failure names its layer. The hosts the
 *  build was refused are read before its egress registration goes. */
export interface ImageBuildOutcome {
  ok: boolean
  error?: string
  failedLayer?: ImageLayerName
  blockedHosts: string[]
}

/**
 * A driver's only channel to the layers above it, which it cannot import.
 * The composition root supplies these callbacks.
 */
export interface DriverSinks {
  /** A source that dirties the next reconcile pass. */
  trigger: (source: ReconcileTrigger) => void
  /** The workspace set changed. Always the whole set, never a delta. */
  workspacesChanged: (workspaces: RuntimeHandle[]) => void
  /**
   * The substrate is usable but not yet watched: time to rebuild in-memory
   * state for workspaces a previous server left running. The driver starts
   * watching only after this resolves.
   */
  recover: () => Promise<void>
  /** Every workspace there is has been reported to `workspacesChanged`, so
   *  clients may be told the list. Comes before `attached`. */
  listed: () => void
  /** Attached and watching, with what a launch needs in place. The reconcile
   *  loop and the queue start here, not when `start` returns. */
  attached: () => void
}

/**
 * A driver's reconcile steps. `prePool` runs before the spare pool is sized;
 * `maintenance` runs after the row-reading sweeps. Order within a group is
 * the driver's.
 */
export interface DriverReconcileSteps {
  prePool: ReconcileStep[]
  maintenance: ReconcileStep[]
}

/**
 * The substrate's resource usage right now (docs/server-health.md): totals,
 * nodes, infrastructure components, and each workspace's usage keyed by
 * workspace id. Names and owners are joined on above.
 */
export interface SubstrateUsage {
  totals: UsageTotals
  /** Empty for a driver with no nodes. */
  nodes: NodeUsage[]
  components: ComponentUsage[]
  workspaces: Record<string, WorkspaceResourceUse>
}

/**
 * Which substrate this process runs on. A kind rather than feature flags:
 * every container feature (images, egress mediation, sandboxing, the spare
 * pool) exists under `k8s` and not under
 * `containerless`. Callers may branch on it to decide WHETHER a feature
 * applies, never HOW it is done. Each verb below says what it answers when
 * its feature is absent, so most callers need no branch. Shared because the
 * webapp also branches on it.
 */
export type { DriverKind }

/**
 * Where a workspace's things are, as the workspace sees them. Every command
 * built above the driver (tmux, `git -C`, prompt scripts) uses these instead
 * of hard-coded paths. k8s answers fixed in-container paths; containerless
 * answers per-workspace host paths, since its workspaces share one
 * filesystem. These are never host paths for the server to read; that is
 * `#domain/workspaces`.
 */
export interface WorkspacePaths {
  /** The tmux socket, passed to every tmux call as `-S`. */
  tmuxSock: string
  /** The workspace root, which its checkouts sit in or under. A window's
   *  cwd and what `git -C` addresses are this joined with a checkout's or
   *  session's relative path. */
  workspaceDir: string
  /** Workspace-private scratch: prompt scripts, their logs, diff indexes. */
  scratchDir: string
  /** Where acpd puts one socket per ACP conversation. */
  acpSockDir: string
  /** Where the workspace's own ssh-agent binds (containerless only; under
   *  k8s the proxy holds the keys). */
  sshAgentSock: string
  /** Where an ACP conversation's JSONL log is written. */
  acpLogDir: string
  /** Where terminal logs and step scripts are written, one dir per life. */
  terminalLogDir: string
  /** Where pasted images are, as the agent sees them. */
  attachmentsDir: string
  /** The acpd binary, which the acp launch command runs. */
  acpd: string
  /** The file whose touch asks the tree container for a checkpoint pass,
   *  where workspaces have one. */
  treeTrigger?: string
}

/**
 * How a workspace is run. One implementation is registered per process
 * (`#drivers/driver`). Policy (when to reap, what to prewarm, which windows
 * to open) lives in `#domain`; this is the mechanics.
 */
export interface WorkspaceDriver {
  /** See `DriverKind` for how callers may use this. */
  readonly kind: DriverKind

  /**
   * The workspace's paths (see `WorkspacePaths`). Pure and derived from
   * `jobName`, so it works for a workspace that is already gone and always
   * gives the same answer.
   */
  workspacePaths(jobName: string): WorkspacePaths

  /**
   * Attach to the substrate and start watching it. Resolving does not mean
   * attached (a driver may defer); `sinks.attached` signals that, after
   * `sinks.recover`. The driver absorbs bootstrap failures: the server still
   * serves project and auth requests without a usable substrate.
   */
  start(sinks: DriverSinks): Promise<void>
  /**
   * Synchronously stop watches, streams and host work in flight. Separate
   * from `release` because the reconcile loop drains between the two, and
   * the drain still needs what `release` frees.
   */
  stop(): void
  /** Drop what a draining pass still needed (forward declarations, the
   *  proxy client's state), after the drain. */
  release(): void

  /** Find a workspace by exact id (prefix matching is domain's).
   *  `preferCache` allows answering from a watched cache. */
  find(workspaceId: string, opts?: { preferCache?: boolean }): Promise<RuntimeHandle | undefined>
  /**
   * Find what a stop should address, by exact id, including a unit that
   * outlived its pod (which `find` reports as absent).
   */
  findForTeardown(workspaceId: string): Promise<TeardownTarget | undefined>
  /**
   * Every workspace held, optionally one project's.
   * Display paths pass `preferCache`; reapers and resolvers that need the
   * substrate's own answer do not.
   */
  list(projectId?: string, opts?: { preferCache?: boolean }): Promise<RuntimeHandle[]>
  /** Live counts per project. Empty when unreachable. */
  count(): Promise<Record<string, number>>
  /** A fresh view for one reconcile pass (or a direct caller outside one). */
  snapshot(resync?: boolean): RuntimeSnapshot
  /** The driver's own upkeep steps for the reconcile pass. */
  reconcileSteps(): DriverReconcileSteps

  /** Hosts this workspace was denied. Empty without mediated egress. */
  blockedHosts(workspaceId: string): Promise<string[]>
  /** Git credentials the egress path saw rejected upstream, per project.
   *  Empty without mediated egress. */
  gitAuthFailures(): Promise<Record<string, GitAuthFailure[]>>
  /** The host port each forwarded port is offered at (what a client binds
   *  and the webapp links to). In memory; the forwarder restore rebuilds it
   *  after a restart. */
  forwardedPorts(workspaceId: string): Promise<PortMapping[]>
  /** Listening ports not yet forwarded: what `forwardPort` accepts. Lets a
   *  caller refuse early; `forwardPort` checks again. */
  unforwardedPorts(workspaceId: string): Promise<number[]>
  /**
   * Let one running workspace reach `host`, until it stops. The caller
   * persists the host for future workspaces itself. `fanOutToProject` also
   * widens the project's other running workspaces, best-effort. Rejects if
   * the target has no egress registration.
   */
  allowHost(
    target: { workspaceId: string; projectId: string },
    host: string,
    opts: { fanOutToProject: boolean },
  ): Promise<void>
  /**
   * Forward a running workspace's port that was not declared up front, and
   * return its mapping. Only a currently unforwarded listener is accepted.
   * `fanOutToProject` is as on `allowHost`; sibling failures are logged, as
   * a sibling may not be listening yet.
   */
  forwardPort(
    target: { workspaceId: string; projectId: string; jobName: string },
    containerPort: number,
    opts: { fanOutToProject: boolean },
  ): Promise<PortMapping>
  /**
   * Stop offering one of a running workspace's forwarded ports, whether
   * config-declared or added by `forwardPort`; returns whether it was
   * offered. In memory: a config-declared port is offered again when the
   * forwards are next declared from config (a server restart). A runtime
   * without port relay refuses (the route answers `NOT_SUPPORTED` first).
   */
  unforwardPort(target: { workspaceId: string; jobName: string }, containerPort: number): Promise<boolean>
  /**
   * Hide an unforwarded listener from the suggestions; returns whether it
   * was one. Only current listeners are accepted, so the set stays bounded.
   * In memory: a restart shows the port again.
   */
  dismissPort(workspaceId: string, containerPort: number): boolean

  /**
   * See `SubstrateUsage`. Without `full`, the cheaper read the history
   * sampler takes: disks, volumes and the scheduling totals are left empty.
   */
  resourceUsage(opts: { full: boolean }): Promise<SubstrateUsage>

  /**
   * Each node's node-local disk, where workspace trees live, against the
   * floors of the full-node guard (docs/node-local-workspaces.md
   * "A full node"); with `trees`, also each tree's size. Empty where trees
   * are not on nodes (containerless).
   */
  nodeDisks(opts: { trees: boolean }): Promise<NodeDisk[]>

  /**
   * Run a shell command inside a workspace and collect its output. Rejects
   * with `WorkspaceExecError` when the command ran and exited nonzero, and
   * with any other error when the workspace was not reached or the output
   * was too large for the runtime to carry whole (k8s: 4 MiB). Aborting
   * `signal` stops the command and everything it started, and rejects with
   * an `AbortError`. `stdin` is written to the command's standard input,
   * which is otherwise empty: text too large for a command line (a long
   * prompt) travels there, since the command is one argument of `sh -c`.
   */
  exec(
    jobName: string,
    cmd: string,
    opts?: { timeout?: number; maxAttempts?: number; signal?: AbortSignal; stdin?: string },
  ): Promise<{ stdout: string; stderr: string }>
  /**
   * Wait until `exec` works, repairing the transport if possible. Rejects if
   * the workspace is unreachable by the deadline.
   */
  awaitAgentTransport(jobName: string, opts?: { timeoutMs?: number }): Promise<void>

  /**
   * Open a long-lived command stream running `argv` (tmux control mode for
   * `tui`, acpd JSON-RPC for `acp`). Synchronous: writes buffer until the
   * connection lands, and a failed dial is an `error` event, not a throw;
   * the caller owns the backoff.
   */
  dialCtrl(jobName: string, argv: string[]): StreamChild
  /**
   * Open a raw duplex to the UNIX socket at `socketPath` inside the
   * workspace (an `acp` conversation's acpd), connecting as soon as the
   * socket is bound, for up to about two seconds. Synchronous, like
   * `dialCtrl`; a socket never bound closes the stream.
   */
  dialSocket(jobName: string, socketPath: string): StreamChild
  /** Open a PTY stream running `argv`. Synchronous, like `dialCtrl`. */
  dialPty(jobName: string, argv: string[], size: { cols?: number; rows?: number }): StreamPty
  /**
   * Repair whatever serves this workspace's streams after repeated
   * connection failures (k8s re-execs the in-pod streamd). The watcher
   * calls it on a backoff; a driver with nothing to repair resolves.
   */
  reviveStatusStream(jobName: string): Promise<void>

  /** Every spare, and every take no launch adopted. Empty for a driver
   *  that keeps none. */
  listSpares(): Promise<SpareUnit[]>
  /** Warm a spare for one image and scratch size; resolves with its id
   *  once it is asked for, not once it is up. */
  warmSpare(args: { image: string; scratchBytes: number; resources: WorkspaceResources }): Promise<string>
  /**
   * Take a ready spare made at `madeSince` or later for a start, and
   * resolve with its id, which the start names its workspace with, or
   * undefined when there is none. Of concurrent takes of one spare exactly
   * one wins. The next `launch` of
   * that id adopts it; a start that fails first reaps it.
   */
  takeSpare(args: { image: string; scratchBytes: number; madeSince: number }): Promise<string | undefined>
  /**
   * Delete a spare, or a taken one no launch adopted. With `ifSpare`, only
   * while it is still a spare: one a start takes meanwhile is left to it.
   */
  reapSpare(workspaceId: string, opts?: { ifSpare?: boolean }): Promise<void>
  /**
   * Keep these trees built ahead of time where spares wait, each a repo at
   * a commit its main clone has, and no others (docs/generic-workspace-pods.md
   * "Trees"). A no-op for a driver whose workspaces check out where they run.
   */
  keepReadyTrees(trees: Array<{ repoId: string; commit: string }>): Promise<void>

  /**
   * Check this driver can run the tool in this mode, installing what it
   * supplies itself; rejects with the reason otherwise. Called before
   * anything is recorded, since the failure it prevents is silent (the
   * window just closes after the create reported success). `onProgress`
   * reports an install.
   */
  assertCanLaunch(opts: {
    tool: AgentTool
    mode: AgentMode
    onProgress?: (message: string) => void
  }): Promise<void>

  /** Check the substrate (e.g. the cluster) is reachable, before a create
   *  records or provisions anything. */
  ensureRuntimeReachable(): Promise<void>
  /**
   * An image chain's tags, from its sources alone: nothing is built or
   * looked up. Refuses a user layer that is not layered on its parent.
   * Images are a k8s feature (`requireDriverFeature('images')`).
   */
  resolveImageChain(spec: ImageChainSpec): Promise<ResolvedImageChain>
  /** The untrusted layers of `chain` the registry lacks. Rejects when a
   *  yaac-shipped layer is missing, which only an install builds. */
  missingImageLayers(chain: ResolvedImageChain): Promise<ImageLayerName[]>
  /** Build and push some of a chain's untrusted layers. Never rejects:
   *  the outcome says how it ended. */
  buildImageLayers(request: ImageBuildRequest): Promise<ImageBuildOutcome>
  /** The ref a workspace launches for an image tag. */
  imageRef(tag: string): string
  /**
   * Set up what a workspace needs around it; the result goes on the launch
   * spec. Once per create, not per launch attempt: it is slow, runs
   * concurrently with the caller's other work, and must not be redone on a
   * retry.
   */
  prepareSubstrate(intent: SubstrateIntent): Promise<WorkspaceSubstrate>
  /**
   * Replace the whole credential set the egress path injects from, keyed by
   * owner: an opaque key (letters, digits, `-`, `_`) that a workspace's
   * registration names, so it is served from that owner's bundle and no
   * other. Whole, so a sign-out reaches running workspaces as surely as a
   * sign-in. A no-op without mediated egress.
   */
  syncCredentials(bundles: Record<string, CredentialBundle>): Promise<void>
  /**
   * Replace one project's proxied secret values, and its run secrets'
   * (`WorkspaceSpec.runSecrets`). A no-op without mediated egress, where
   * values go into the workspace at launch.
   */
  syncProjectSecrets(projectId: string, values: Record<string, string>, runValues: Record<string, string>): Promise<void>
  /**
   * OAuth tokens the egress path captured from a workspace's refresh, which
   * the owner's store may not have yet, keyed by the owner whose credential
   * rotated. Empty if none.
   */
  refreshedCredentials(): Record<string, RefreshedToolCredentials>
  /** Start the workspace. A caller may relaunch after tearing down a
   *  failed attempt. */
  launch(spec: WorkspaceSpec): Promise<RuntimeHandle>
  /**
   * Wait until the workspace is up and its setup has run (the agent
   * transport is `awaitAgentTransport`). Rejects if it does not get there.
   *
   * `open` is tmux commands for the workspace's tmux to run the moment its
   * session exists, ahead of the rest of its setup, written as a shell
   * passes them to one `tmux` (`\;` between commands): a start's agent
   * windows, whose agents then boot while the workspace is made ready. What
   * they start must not read the workspace's files yet.
   */
  awaitReady(handle: RuntimeHandle, opts?: { open?: string }): Promise<void>
  /**
   * Declare which workspace ports should be reachable and return one
   * mapping per entry, in order, held until `deregisterWorkspace`. The
   * mapping's `containerPort` is the port the workspace's own processes
   * bind for the entry (its `YAAC_PORT_<n>`), and `hostPort` where a client
   * reaches it. Binds nothing: under `k8s` the pod binds the entry's own
   * port and a client (`yaac forward`, the desktop app) binds the host port
   * and tunnels through `dialPort` (docs/port-forward-tunnel.md); under
   * `containerless` the workspace's network is the host's, so the mapping
   * is the identity at a port allocated for this workspace
   * (docs/workspace-hostnames.md). Called before launch, since the status
   * bar shows the answer.
   *
   * The driver allocates, so two workspaces asking for 3000 get different
   * host ports. Re-declaring for a workspace that already holds mappings
   * returns them unchanged, since its dev servers are bound there.
   */
  declareForwards(workspaceId: string, forwards: PortForwardConfig[]): Promise<PortMapping[]>
  /**
   * Open one TCP connection to a running workspace's port, for a forward.
   * Rejects if the workspace is gone or nothing answers, and for a port it
   * does not forward (one not in `forwardedPorts`): under `k8s` a listener
   * the detector only suggests, under `containerless` one the workspace's
   * own processes were not seen listening on (the host is the user's
   * machine). Destroy the stream to close it.
   *
   * Returned paused, so bytes sent right away are not lost before the
   * caller attaches a reader; the caller resumes it.
   */
  dialPort(workspaceId: string, containerPort: number): Promise<Duplex>

  /**
   * Drop a workspace's port forwards and egress registration. Best-effort.
   * Separate from `destroy` so a detached teardown can do this part
   * in-process.
   */
  deregisterWorkspace(workspaceId: string): Promise<void>
  /**
   * Tear down a workspace and wait until it is gone. Resolves `false` if
   * that could not be confirmed; a unit still shutting down may still write
   * to the workspace's files, so a caller deleting them must check this.
   *
   * `unitOnly` tears down only the running unit and
   * keeps what `prepareSubstrate` set up, for a create retrying its launch
   * or giving up while its row survives. Ordinary stops never pass it.
   */
  destroy(target: TeardownTarget, opts?: { unitOnly?: boolean }): Promise<boolean>
  /**
   * The same teardown as an idempotent shell command, for a detached script
   * that outlives the caller (and may be re-run to resume). The caller may
   * append commands, and asks for it before `deregisterWorkspace`, which
   * drops state a driver composes it from.
   */
  detachedTeardownCommand(target: TeardownTarget): string
  /** Destroy everything the driver holds for a project besides its
   *  workspaces, including secret values and the node-local tree on every
   *  node. The caller tears down workspaces first and removes the global
   *  tree after. Best-effort per part. */
  destroyProjectSubstrate(projectId: string): Promise<void>
  /**
   * Make a volume's storage exist before a launch mounts it, re-binding a
   * kept disk whose claim was lost. Throws `NOT_FOUND` for a pinned volume
   * whose disk cannot be found, and `NOT_SUPPORTED` under a driver without
   * volumes (containerless).
   */
  ensureVolume(volume: VolumeRef): Promise<void>
  /** Grow a volume. `NOT_SUPPORTED` where its storage has no size to grow,
   *  or cannot expand. */
  resizeVolume(volume: VolumeRef, size: string): Promise<void>
  /** Delete a volume's storage and its bytes. Its lease is already free.
   *  `NOT_SUPPORTED` under a driver without volumes. */
  deleteVolume(volumeId: string): Promise<void>
  /**
   * Keep each of these volumes' disks once one is bound (`Retain`, so it
   * outlives its claim). Only a disk provisioned for the volume's claim, or
   * already labelled as this volume's, is kept. Resolves with the ids now
   * kept; empty where volumes have no disks of their own.
   */
  pinVolumes(volumeIds: string[]): Promise<string[]>
  /**
   * Every volume whose storage exists, and whether a pod mounts it, for the
   * sweep that finishes deletes. Empty where volumes do not exist.
   */
  volumeStorage(): Promise<Array<{ volumeId: string; mounted: boolean }>>
  /**
   * Delete node-local leftovers on every node: project trees not in
   * `live.projectIds` and workspace working copies not in
   * `live.workspaceIds`. Keyed on ids, so it also catches failed removals.
   * The caller sweeps the global tier and throttles this, since it may run
   * a pod per node. Never rejects.
   */
  reapNodeLocal(live: NodeLocalLiveSet): Promise<void>
  /**
   * Remove `names`, entries of `dir` under the GLOBAL root, when the
   * server's own removal was refused: a sandboxed workspace's root writes
   * files the server's uid cannot delete. Each entry goes recursively,
   * following no link. Resolves `true` once they are gone, or `false` when
   * this runtime has no such means (containerless, whose workspaces write
   * as the server's own user). Rejects if the removal failed.
   *
   * No pod may be able to write `dir` or any directory above it, since a
   * link swapped in there would redirect the removal.
   */
  removeAsRoot(dir: string, names: string[]): Promise<boolean>
  /**
   * Run the shell `script` on a stopped workspace's checkout, with the
   * checkout's path as it sees it in `$1` and `args` after it: under k8s as
   * root, in a one-shot pod that mounts nothing else and sees the checkout
   * at the path its workspace did; under containerless as the server's
   * user, on the host. Rejects if the script could not run or exited
   * nonzero. The caller makes sure no runtime is using the checkout.
   */
  runInStoppedCheckout(
    target: { projectId: string; workspaceId: string },
    script: string,
    args: string[],
    opts: { timeoutMs: number },
  ): Promise<void>

  /**
   * Take the final checkpoint of a life whose pod is gone but whose tree is
   * still on `node`, in a one-shot pod there, and remove the tree
   * (docs/node-local-workspaces.md "Life cycle"). `node-gone` when no
   * such node exists any more; rejects when the pod could not run (the node
   * is not ready, or the pass failed), to be tried again. A runtime with no
   * nodes never has such a life.
   */
  salvageTree(target: { projectId: string; workspaceId: string; node: string; tree: WorkspaceTree }): Promise<'saved' | 'node-gone'>

  /**
   * Take a checkpoint, under `tree.life`, of a workspace whose files are
   * still on the shared tier at `sharedDir`, leaving them as they are, for
   * its next life to restore (docs/node-local-workspaces.md
   * "Workspaces from before"). Rejects unless it succeeds.
   */
  importTree(target: { projectId: string; workspaceId: string; sharedDir: string; tree: WorkspaceTree }): Promise<void>
  /**
   * The workspaces running on a runtime of a shape this server no longer
   * drives, which the server stops so a restart brings each back in the
   * current one: under k8s, pods on the `gvisor` RuntimeClass, which have a
   * network interface and nothing left to carry their traffic
   * (docs/legacy-compat-shims.md "Workspaces on the gvisor class"). None
   * under containerless.
   */
  outdatedWorkspaces(): Promise<RuntimeHandle[]>

  /**
   * Converge the substrate's objects for the install's public sites
   * (docs/public-sites.md) to exactly `sites`: per site, what routes its
   * hostname to the release it names (none while no release is live), and
   * nothing for a site not listed. Resolves as a no-op under a driver
   * without sites (containerless), whose site routes refuse first.
   */
  syncSites(sites: SiteRoute[]): Promise<void>
  /** Whether the install's Cloudflare tunnel holds a connection; `absent`
   *  where it has none (no tunnel installed, or containerless). */
  siteCloudflareStatus(): Promise<'connected' | 'disconnected' | 'absent'>
  /** The tailnet tunnel's state; `absent` where it has none (no auth key
   *  given to install, or containerless). */
  siteTailnetStatus(): Promise<SiteTailnetState>
  /**
   * Where a sandboxed workspace's `yaac-mama` calls arrive, or null when
   * workspaces call the API themselves (containerless). Under k8s the egress
   * proxy relays them to a listener of their own on `port`, naming the
   * calling workspace and presenting a bearer `authenticate` checks.
   */
  mamaRelay: MamaRelay | null
}

/** One public site as the driver routes it. */
export interface SiteRoute {
  siteId: string
  hostname: string
  /** Which edge serves it: a router listener serves only its own edge's sites. */
  edge: SiteEdge
  /** The port its releases serve on. */
  port: number
  /** The release its hostname reaches; absent while none is live. */
  liveWorkspaceId?: string
}

/** See `WorkspaceDriver.mamaRelay`. */
interface MamaRelay {
  port: number
  authenticate: (bearer: string) => Promise<boolean>
}
