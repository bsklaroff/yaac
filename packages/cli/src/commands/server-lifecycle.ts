/**
 * `yaac server start|stop|restart|status|logs`, which manage the host server
 * through its lock and `/health` rather than its API, and `yaac cluster
 * status`, which reads the same lock and `/health`. Nothing here loads the
 * server or the kubernetes client, so these stay quick (the desktop app
 * polls `status`).
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { readBuildId } from '@yaac/shared/build-id'
import { readLock, removeLock } from '@yaac/shared/lock'
import {
  LEASE_HEARTBEAT_MS,
  LEASE_STALE_MS,
  isLeaseFresh,
  isLockLive,
  isLocalLock,
  isOtherLivePid,
  type ServerLock,
} from '@yaac/shared/server-lock-file'
import { ensureDataDir } from '@yaac/shared/project-paths'
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- names the data dir in a refusal; builds no path
import { getDataDir, serverLogPath, tokenTlsDir } from '@yaac/shared/paths'
import { ensureTokenTlsDir, formatTokenListen, parseTokenListen, readTokenTlsDir, TOKEN_TLS_CERT_FILE, tokenKeyFingerprint } from '@yaac/shared/token-tls'
import { waitFor } from '@yaac/shared/wait-for'
import { preflightHostTor, torCoverageWarning } from '@yaac/shared/host-tor'
import { env } from '@yaac/shared/env'
import { registerServer } from '@yaac/shared/server-config'
import { applyAdmins, hostAdminSocket } from '@yaac/shared/admin-socket'
import { readInstallRecord, recordedDriver, recordedTailnetHost } from '@yaac/shared/install-record'
import { legacyHostDataDirHint, moveLegacyHostDataDir } from '@yaac/shared/legacy-data-dir'
import type { AccessMode, LocalServerStatus } from '@yaac/shared/types'

/**
 * The access flags of `yaac server start|restart` (docs/remote-hosting.md
 * "Access modes"): `tailnet` is the MagicDNS name `tailscale serve` fronts
 * the server at, `admin` the logins that are to be the install's admins
 * (docs/multi-user.md "Roles"), and `yes` accepts revoking anyone else's.
 * `tokenListen` is the token listener's `<addr>:<port>`
 * (docs/remote-hosting.md "Token access").
 */
export interface ServerAccessOptions {
  tailnet?: string
  admin?: string[]
  yes?: boolean
  tokenListen?: string
}

export interface ServerLogsOptions {
  /** Keep printing as new lines are appended to the log file. */
  follow?: boolean
  /** Print only the last N lines (before following, if combined with follow). */
  lines?: number
}

/**
 * Refuse a host `yaac server <verb>` on a data dir that is a cluster
 * install: its server is a Deployment, which `yaac cluster <verb>` manages.
 * A host server there would be a second writer of the data dir.
 */
async function refuseOnClusterInstall(verb: string): Promise<void> {
  if (await recordedDriver() !== 'k8s') return
  throw new Error(
    `The data dir ${getDataDir()} is a cluster install, whose server runs in the cluster: `
    + `use \`yaac cluster ${verb}\`.`,
  )
}

/** `yaac server start`. */
export async function serverStart(opts: ServerAccessOptions = {}): Promise<void> {
  await refuseOnClusterInstall('start')
  await startServer(opts, false)
}

/** `yaac server stop`. */
export async function serverStop(): Promise<void> {
  await refuseOnClusterInstall('stop')
  await stopServer()
}

/**
 * `yaac server restart`: stop any running server, then start a fresh one,
 * leaving the selection on another server alone.
 */
export async function serverRestart(opts: ServerAccessOptions = {}): Promise<void> {
  await refuseOnClusterInstall('restart')
  tailnetHost(opts)
  tokenListen(opts)
  await stopServer()
  await startServer(opts, true)
}

/**
 * `yaac server status`. JSON still answers on a cluster install, so the
 * desktop app can tell this data dir is a cluster's.
 */
export async function serverStatus(options: { json?: boolean }): Promise<void> {
  const status = await localServerStatus()
  if (status.driver === 'k8s' && !options.json) {
    console.log('this data dir is a cluster install; see `yaac cluster status`')
    return
  }
  printServerStatus(status, options.json)
  const hint = options.json ? null : await legacyHostDataDirHint()
  if (hint) console.error(`[yaac] ${hint}`)
}

/** `yaac cluster status`. */
export async function clusterStatus(options: { json?: boolean }): Promise<void> {
  if (await recordedDriver() === 'k8s') {
    printServerStatus(await localServerStatus(), options.json)
  } else if (options.json) {
    console.log(JSON.stringify({ driver: null, cliBuildId: await readBuildId(), origin: null, ...NOT_RUNNING }))
  } else {
    console.log('no cluster install; create one with `yaac cluster install`')
  }
}

/** `yaac server logs`. */
export async function serverLogs(opts: ServerLogsOptions = {}): Promise<void> {
  await refuseOnClusterInstall('logs')
  await tailServerLog(opts)
}

/**
 * Start the host server.
 *
 * - First moves a host install out of `~/.yaac` when nothing runs from it
 *   (`moveLegacyHostDataDir`).
 * - If a server is already running with the matching buildId and access
 *   mode, no-op.
 * - If running with a different buildId or mode, throw — the user should
 *   `yaac server restart`.
 * - Otherwise clean any stale lock, spawn `yaac server run` detached, and
 *   wait for it to be ready, or to report that it refused the access mode
 *   (then stop it and throw the reason).
 */
async function startServer(opts: ServerAccessOptions, keepSelection: boolean): Promise<void> {
  await moveLegacyHostDataDir()
  const tailnet = tailnetHost(opts)
  const listen = tokenListen(opts)
  const mode: AccessMode = tailnet === undefined ? 'local' : 'tailnet'
  const origin = (port: number): string => tailnet === undefined ? `http://127.0.0.1:${port}` : `https://${tailnet}`
  await preflightHostTor()
  await ensureDataDir()
  const cliBuildId = await readBuildId()

  const existing = await readVisibleLock()
  if (existing && await isLockLive(existing)) {
    const runningHealth = await health(`http://127.0.0.1:${existing.port}`)
    const running = runningHealth?.access
    if (existing.buildId === cliBuildId && runningHealth !== undefined && (runningHealth.tokenListen ?? undefined) !== listen) {
      throw new Error(listen === undefined
        ? `yaac server is running with a token listener on ${runningHealth.tokenListen}. Restart it without one with: yaac server restart`
        : `yaac server is running ${runningHealth.tokenListen ? `with a token listener on ${runningHealth.tokenListen}` : 'without a token listener'}. `
          + `Restart it with: yaac server restart --token-listen ${listen}`)
    }
    if (existing.buildId === cliBuildId && running === 'tailnet' && mode === 'local') {
      const host = await recordedTailnetHost()
      throw new Error(
        'yaac server is running in tailnet mode, which cannot switch back to local. '
        + `Start it with: yaac server start --tailnet ${host ?? '<host>'}`
        + (host === undefined ? ', where <host> is this machine\'s MagicDNS name' : ''),
      )
    }
    if (existing.buildId === cliBuildId && running === 'local' && mode === 'tailnet') {
      throw new Error(
        `yaac server is running in local mode. Switch it with: yaac server restart --tailnet ${tailnet} `
        + '--admin <login> (the tailnet login that will own its projects and settings)',
      )
    }
    if (existing.buildId === cliBuildId) {
      console.error(`[yaac] server already running pid=${existing.pid} port=${existing.port}`)
      // Register anyway: the running server may be a foreground
      // `yaac server run`, which registers nothing.
      await registerLocalServer(origin(existing.port), keepSelection)
      await setAdmins(opts)
      if (listen !== undefined) printTokenListener(listen, (await hostTokenListener(listen))?.fingerprint ?? undefined)
      return
    }
    throw new Error(
      'yaac server is running an outdated version '
      + `(server buildId ${existing.buildId}, CLI buildId ${cliBuildId}). `
      + 'Restart it with: yaac server restart',
    )
  }

  // A stale lock (dead pid or silent port). Clearing it keeps the
  // wait-for-new-lock poll simple.
  if (existing) await removeLock()
  // Before the spawn, so the listener binds at once with the pair it finds,
  // and after the refusals above, so a refused start leaves the pair a
  // running listener serves alone.
  const fingerprint = listen === undefined ? undefined : await ensureTokenTlsDir(tokenTlsDir(), parseTokenListen(listen).address)

  await spawnServerDetached({
    YAAC_ACCESS_MODE: mode,
    YAAC_ACCESS_ADMINS: opts.admin?.join(','),
    // A local server keeps whatever the shell sets: a nested server needs
    // the outer forward's name, and a local install refuses serve anyway.
    // eslint-disable-next-line no-process-env -- the child's env, not a setting read here
    YAAC_ALLOWED_HOSTS: tailnet ?? process.env.YAAC_ALLOWED_HOSTS,
    YAAC_TOKEN_LISTEN: listen,
  })
  // Wait for readiness, not just liveness: /health answers before the DB
  // opens and first-boot migrations block the event loop for seconds. After
  // them the server may take 15s to settle (docs/first-load.md).
  const fresh = await waitForReadyLock(60_000)
  if (fresh.buildId !== cliBuildId) {
    throw new Error(
      `server buildId ${fresh.buildId} does not match CLI buildId ${cliBuildId}`,
    )
  }
  await registerLocalServer(origin(fresh.port), keepSelection)
  const torPrefix = env.useTor ? '(using tor) ' : ''
  console.error(`[yaac] ${torPrefix}server started pid=${fresh.pid} port=${fresh.port}`)
  // A host server is always containerless (`#main/driver-choice`). Repeat
  // the warning here, since the child only wrote it to its log file.
  const torGap = torCoverageWarning('containerless')
  if (torGap !== undefined) console.error(`[yaac] WARNING: ${torGap}`)
  await setAdmins(opts)
  printTokenListener(listen, fingerprint)
}

/**
 * Check `--token-listen`; answers it in its canonical form. A server
 * inside a workspace takes none: its workspace's agent could reach it.
 */
function tokenListen(opts: ServerAccessOptions): string | undefined {
  if (opts.tokenListen === undefined) return undefined
  if (env.workspaceId !== undefined) {
    throw new Error('a server inside a workspace takes no --token-listen (docs/remote-hosting.md "Token access")')
  }
  return formatTokenListen(parseTokenListen(opts.tokenListen))
}

/** What a caller of the token listener needs, and what it exposes. */
function printTokenListener(listen: string | undefined, fingerprint: string | undefined): void {
  if (listen === undefined || fingerprint === undefined) return
  console.error(`[yaac] token listener: https://${listen}`)
  console.error(`[yaac]   key fingerprint: ${fingerprint} (curl --pinnedpubkey)`)
  console.error(`[yaac]   certificate: ${path.join(tokenTlsDir(), TOKEN_TLS_CERT_FILE)} (curl --cacert)`)
  console.error(
    '[yaac] WARNING: on this host a token is code execution on this machine, as you, from the network that address '
    + 'is on: a token can start a workspace, which runs as your user with your real credentials. Bind an address '
    + 'only trusted machines reach, and hand tokens only to programs you trust (docs/remote-hosting.md "Token access").',
  )
}

/**
 * Apply `--admin` through the server's admin socket. A start that had no
 * admin has already taken them from its environment, so this then changes
 * nothing and only lists them.
 */
async function setAdmins(opts: ServerAccessOptions): Promise<void> {
  if (!opts.admin?.length) return
  await applyAdmins(hostAdminSocket, opts.admin, { yes: opts.yes, log: (line) => console.error(`[yaac] ${line}`) })
}

/**
 * Register the host server in `server.json` and record its data dir as a
 * containerless install, the same registration `yaac cluster install` does
 * for the Deployment. On failure the server keeps running but clients
 * cannot find it; rerunning the command fixes that.
 */
async function registerLocalServer(origin: string, keepSelection: boolean): Promise<void> {
  try {
    await registerServer(origin, 'containerless', { keepSelection })
  } catch (err) {
    console.error(
      `[yaac] WARNING: the server is up, but this machine could not be pointed at it: ${
        err instanceof Error ? err.message : String(err)
      }\n    Commands will report no server selected until \`yaac server start\` succeeds at this step.`,
    )
  }
}

/**
 * SIGTERM the running server and wait for its shutdown handler to unlink
 * the lock. Force-removes the lock if the server doesn't exit in time.
 * Every caller has already refused a cluster install
 * (`refuseOnClusterInstall`), so a live lock here is a host server's.
 */
async function stopServer(): Promise<void> {
  const existing = await readVisibleLock()
  if (!existing) {
    console.error('[yaac] server is not running')
    return
  }
  if (!await isLockLive(existing)) {
    await removeLock()
    console.error(`[yaac] removed stale lock (pid ${existing.pid})`)
    return
  }

  try {
    process.kill(existing.pid, 'SIGTERM')
  } catch {
    // Already gone; the lock is still cleared below.
  }

  // Shutdown takes up to ~6s under load (3s loop drain + 3s server close),
  // so allow headroom before reporting a force-removal.
  const released = await waitFor(async () => {
    const cur = await readLock()
    return !cur || cur.pid !== existing.pid
  }, { timeoutMs: 10_000, intervalMs: 50 })
  if (released) {
    console.error(`[yaac] server stopped (pid ${existing.pid})`)
    return
  }
  // The old process is gone or wedged; remove its lock ourselves.
  const cur = await readLock()
  if (cur && cur.pid === existing.pid) await removeLock()
  console.error(`[yaac] force-removed stale lock (pid ${existing.pid})`)
}

/**
 * Read the lock, first waiting out one whose pid is not running here while
 * its lease is fresh, which this machine can neither signal nor take over.
 * Either its server died in the last {@link LEASE_STALE_MS} and the lease
 * lapses, or it runs in another pid namespace and keeps renewing it, which
 * is refused.
 */
async function readVisibleLock(): Promise<ServerLock | null> {
  const lock = await readLock()
  if (!lock || isOtherLivePid(lock.pid) || !isLeaseFresh(lock)) return lock
  console.error(`[yaac] the server lock names pid ${lock.pid}, which is not running here; waiting for its lease to lapse`)
  const lapsed = await waitFor(async () => {
    const cur = await readLock()
    return !cur || cur.instance !== lock.instance || !isLeaseFresh(cur)
  }, { timeoutMs: LEASE_STALE_MS + LEASE_HEARTBEAT_MS, intervalMs: 250 })
  if (lapsed) return await readLock()
  throw new Error(
    `the server lock names pid ${lock.pid}, which is not running here, and its lease is still being renewed: `
    + 'its server runs in another pid namespace (another machine sharing this data dir, or a container it '
    + 'is mounted into). Stop it from there.',
  )
}

const NOT_RUNNING = { running: false, serverBuildId: null, refused: null, reachable: null } as const

/**
 * Whether this data dir's server runs, on which build, and whether it
 * refused to start. The lock answers for a host server and for a kind
 * install's pod alike, since both keep it in their data dir. A host server
 * runs while its pid does, so one that hangs still counts as running, and
 * `/health` is asked at the lock's port. A pod runs while its lease is
 * renewed, and `/health` is asked at the install's origin, since the lock
 * names a port inside the pod.
 */
async function localServerStatus(): Promise<LocalServerStatus> {
  const cfg = await readInstallRecord()
  const base = { driver: cfg?.driver ?? null, cliBuildId: await readBuildId(), origin: cfg?.origin ?? null }
  if (cfg?.byo) return { ...base, ...NOT_RUNNING, running: null }
  const lock = await readLock()
  const local = lock !== null && isLocalLock(lock)
  if (lock === null || !(local ? isOtherLivePid(lock.pid) : isLeaseFresh(lock))) return { ...base, ...NOT_RUNNING }
  const url = local ? `http://127.0.0.1:${lock.port}` : base.driver === 'k8s' ? base.origin : null
  const body = url === null ? undefined : await health(url)
  return {
    ...base,
    running: true,
    serverBuildId: lock.buildId,
    refused: body?.refused ?? null,
    reachable: url === null ? null : body !== undefined,
    token: local && body?.tokenListen ? await hostTokenListener(body.tokenListen) : null,
  }
}

/** A host server's token listener, as `status` prints it. */
async function hostTokenListener(listen: string): Promise<LocalServerStatus['token']> {
  const pair = await readTokenTlsDir(tokenTlsDir()).catch(() => undefined)
  let fingerprint: string | null = null
  try {
    if (pair !== undefined) fingerprint = tokenKeyFingerprint(pair.cert)
  } catch {
    // An unreadable certificate prints as no fingerprint.
  }
  return { listen, fingerprint, certificate: path.join(tokenTlsDir(), TOKEN_TLS_CERT_FILE) }
}

function printServerStatus(status: LocalServerStatus, json: boolean | undefined): void {
  if (json) {
    console.log(JSON.stringify(status))
  } else if (status.running === null) {
    console.log('unknown: a --byo install keeps its server lock on the cluster')
  } else if (!status.running) {
    console.log('not running')
  } else if (status.refused !== null) {
    console.log(`up, but refused to start: ${status.refused}`)
  } else if (status.reachable === false) {
    const scope = status.driver === 'k8s' ? 'cluster' : 'server'
    console.log(`running, but its /api/health does not answer; see \`yaac ${scope} logs\``)
  } else if (status.serverBuildId === status.cliBuildId) {
    console.log('running')
  } else {
    const update = status.driver === 'k8s' ? 'yaac cluster install' : 'yaac server restart'
    console.log(`running a different build than this CLI; update it with: ${update}`)
  }
  if (!json && status.token) {
    console.log(`token listener: https://${status.token.listen}`)
    console.log(`  key fingerprint: ${status.token.fingerprint ?? 'none (no certificate yet)'}`)
    console.log(`  certificate: ${status.token.certificate}`)
  }
}

/** Check the access flags; returns the lowercased tailnet name. */
function tailnetHost(opts: ServerAccessOptions): string | undefined {
  if (opts.admin?.length && opts.tailnet === undefined) {
    throw new Error(
      '--admin names tailnet logins, so it needs --tailnet <host>: a local install\'s one user '
      + 'is its admin already (docs/multi-user.md "Roles").',
    )
  }
  if (opts.tailnet === undefined) return undefined
  const host = opts.tailnet.trim().toLowerCase()
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
    throw new Error(
      '--tailnet takes the bare MagicDNS name tailscale serve fronts this machine at, '
      + `e.g. srv.<tailnet>.ts.net (got "${opts.tailnet}").`,
    )
  }
  return host
}

/**
 * Relaunch ourselves as `yaac server run`, detached. Under tsx (dev) the
 * entry is the `.ts` source, so the child goes through tsx's CLI to set up
 * the loader again.
 */
async function spawnServerDetached(overrides: Record<string, string | undefined>): Promise<void> {
  const entry = process.argv[1] ?? ''
  const loader = entry.endsWith('.ts') ? [createRequire(import.meta.url).resolve('tsx/cli')] : []
  // eslint-disable-next-line no-process-env -- forward the full host env to the detached server subprocess
  const childEnv = { ...process.env }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete childEnv[key]
    else childEnv[key] = value
  }
  const child = spawn(process.execPath, [...loader, entry, 'server', 'run'], {
    detached: true,
    stdio: 'ignore',
    env: childEnv,
  })
  child.unref()
  // If the spawn itself fails immediately (e.g. ENOENT), surface it.
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    // A detached child gives no success signal; wait a tick and let the
    // lock poll catch later failures.
    setTimeout(resolve, 50)
  })
}

async function waitForReadyLock(timeoutMs: number): Promise<ServerLock> {
  let refused: string | undefined
  const lock = await waitFor(async () => {
    const cur = await readLock()
    if (!cur || !await isLockLive(cur)) return undefined
    const body = await health(`http://127.0.0.1:${cur.port}`)
    refused = body?.refused
    return body?.ready === true || refused !== undefined ? cur : undefined
  }, { timeoutMs, intervalMs: 100 })
  if (refused !== undefined) {
    await stopServer()
    throw new Error(`the server refused to start: ${refused}`)
  }
  if (lock) return lock
  throw new Error(`server did not become ready within ${Math.round(timeoutMs / 1000)}s`)
}

interface Health { ready?: boolean; access?: AccessMode | null; refused?: string; tokenListen?: string | null }

/** A server's `/health`, or undefined when it does not answer with one. */
async function health(baseUrl: string): Promise<Health | undefined> {
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2_000) })
    return res.ok ? await res.json() as Health : undefined
  } catch {
    return undefined
  }
}

/**
 * Print `serverLogPath()` via `tail`, using only flags shared by BSD and
 * GNU tail (macOS and Linux). Also what `yaac cluster logs` runs for a kind
 * install, whose pod writes its log into this data dir.
 *
 * - No options: the whole file (`tail -n +1`).
 * - `--lines N`: the last N lines.
 * - `--follow`: keep printing (`tail -F`, which also handles the file
 *   appearing later or being replaced).
 */
export async function tailServerLog(opts: ServerLogsOptions = {}): Promise<void> {
  const logPath = serverLogPath()

  if (!existsSync(logPath)) {
    if (!opts.follow) {
      console.error(`[yaac] no server log at ${logPath}`)
      return
    }
    console.error(`[yaac] no server log at ${logPath} yet — waiting for it`)
  }

  const args = opts.follow ? ['-F'] : []
  // Clamp N to 0: a negative N would put tail into last-|N|-lines mode.
  args.push('-n', opts.lines !== undefined ? String(Math.max(0, opts.lines)) : '+1')
  args.push(logPath)

  // Drop stderr: the missing-file case is reported above, and `tail -F`
  // prints retry/rotation notices.
  const child = spawn('tail', args, { stdio: ['ignore', 'pipe', 'ignore'] })
  child.stdout.pipe(process.stdout, { end: false })

  await new Promise<void>((resolve, reject) => {
    // Forward Ctrl-C so tail dies with us instead of being orphaned.
    const onSigint = (): void => { child.kill('SIGINT') }
    process.on('SIGINT', onSigint)
    child.on('error', (err) => {
      process.off('SIGINT', onSigint)
      reject(err)
    })
    child.on('close', (code, signal) => {
      process.off('SIGINT', onSigint)
      if (code === 0 || signal === 'SIGINT') resolve()
      else reject(new Error(`tail exited with ${signal ?? `code ${code}`}`))
    })
  })
}
