import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockOnPath = vi.hoisted(() => vi.fn())
import type * as hostModule from '#drivers/containerless/host'

const mockRunHost = vi.hoisted(() => vi.fn())
vi.mock('#drivers/containerless/host', async (importOriginal) => ({
  ...(await importOriginal<typeof hostModule>()),
  onPath: mockOnPath,
  runHost: mockRunHost,
}))
/** Where the install's acpd is: an executable file in each case's data dir,
 *  since the real one exists only after `pnpm build:daemons`. */
const acpd = vi.hoisted(() => ({ path: '' }))
import type * as pathsModule from '#drivers/containerless/paths'
vi.mock('#drivers/containerless/paths', async (importOriginal) => ({
  ...(await importOriginal<typeof pathsModule>()),
  acpdBinary: () => acpd.path,
}))
import { assertHostCanLaunch, runHostCheck } from '#drivers/containerless/check'
import { WorkspaceExecError } from '#drivers/contract'
import type { ServerError } from '@yaac/shared/errors'
import { setDataDir } from '@yaac/shared/paths'
import { AGENT_PACKAGES, agentPackagePrefix } from '@yaac/shared/tool-install'

const byName = (results: Awaited<ReturnType<typeof runHostCheck>>, name: string) =>
  results.find((r) => r.name === name)

/** Cleared before each case, since the check reads the ambient
 *  environment. Imported so the reset matches the list under test. */
import { TOOL_HOME_VARS } from '#drivers/containerless/tool-homes'

let dataDir: string

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaac-cl-check-'))
  setDataDir(dataDir)
  acpd.path = path.join(dataDir, 'acpd')
  fs.writeFileSync(acpd.path, '', { mode: 0o755 })
  mockOnPath.mockReset()
  mockRunHost.mockReset()
  mockOnPath.mockResolvedValue(true)
  mockRunHost.mockResolvedValue({ stdout: 'tmux 3.4\n', stderr: '' })
})

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true })
})

/** Where yaac's own install of `binary` lives. */
const managedBin = (binary: string): string =>
  path.join(agentPackagePrefix(AGENT_PACKAGES[binary]), 'bin', binary)

/** Mark binaries as installed by an earlier create. */
function preinstalled(...binaries: string[]): void {
  for (const binary of binaries) {
    fs.mkdirSync(path.dirname(managedBin(binary)), { recursive: true })
    fs.writeFileSync(managedBin(binary), '#!/bin/sh\n', { mode: 0o755 })
  }
}

/**
 * Fake `npm install --global --prefix <dir> … <spec>` through `runHost`: puts
 * the package's binaries in `<dir>/bin`. Returns the requested specs in
 * order.
 */
function fakeNpm(): string[] {
  const specs: string[] = []
  mockRunHost.mockImplementation(async (argv: string[]) => {
    if (argv[0] !== 'npm') return { stdout: 'tmux 3.4\n', stderr: '' }
    const spec = argv[argv.length - 1]
    specs.push(spec)
    await new Promise((r) => setTimeout(r, 10))
    const prefix = argv[argv.indexOf('--prefix') + 1]
    fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true })
    for (const [binary, pkg] of Object.entries(AGENT_PACKAGES)) {
      if (`${pkg.package}@${pkg.version}` !== spec) continue
      fs.writeFileSync(path.join(prefix, 'bin', binary), '#!/bin/sh\n', { mode: 0o755 })
    }
    return { stdout: 'added 1 package', stderr: '' }
  })
  return specs
}

const specOf = (binary: string): string =>
  `${AGENT_PACKAGES[binary].package}@${AGENT_PACKAGES[binary].version}`

describe('runHostCheck', () => {
  it('passes a host that has everything a workspace needs', async () => {
    const results = await runHostCheck()
    expect(results.some((r) => r.status === 'fail')).toBe(false)
    expect(byName(results, 'tmux')?.status).toBe('pass')
    expect(byName(results, 'git')?.status).toBe('pass')
  })

  it('fails on a missing tmux, which nothing here can run without', async () => {
    mockOnPath.mockImplementation((bin: string) => Promise.resolve(bin !== 'tmux'))
    const results = await runHostCheck()
    const tmux = byName(results, 'tmux')
    expect(tmux?.status).toBe('fail')
    // Every failure must say how to fix it.
    expect(tmux?.fix).toMatch(/install tmux/i)
  })

  it('only warns about what degrades a feature rather than the mode', async () => {
    mockOnPath.mockImplementation((bin: string) => Promise.resolve(bin !== 'lsof'))
    fs.rmSync(acpd.path)
    const results = await runHostCheck()
    // Workspaces run without either, minus port detection and ACP mode.
    expect(byName(results, 'lsof')?.status).toBe('warn')
    expect(byName(results, 'acpd')?.status).toBe('warn')
    expect(byName(results, 'acpd')?.fix).toContain('--mode tui')
    expect(byName(results, 'acpd')?.detail).toContain(acpd.path)
    expect(results.some((r) => r.status === 'fail')).toBe(false)
  })

  it('fails a tmux older than 3.3, whose terminals cannot open', async () => {
    // Every webapp terminal sizes its window with `refresh-client -C
    // @<window>:<cols>x<rows>`, which 3.2a (Ubuntu 22.04's) rejects.
    for (const [v, status] of [
      ['2.8', 'fail'], ['3.1c', 'fail'], ['3.2a', 'fail'],
      ['3.3', 'pass'], ['3.3a', 'pass'], ['3.10', 'pass'], ['4.0', 'pass'],
      ['next-3.6', 'pass'], ['master', 'pass'],
    ]) {
      mockRunHost.mockResolvedValue({ stdout: `tmux ${v}\n`, stderr: '' })
      const check = byName(await runHostCheck(), 'tmux version')
      expect(check?.status, v).toBe(status)
      expect(check?.detail, v).toBe(`tmux ${v}`)
      // A failure names the release to upgrade to.
      if (status === 'fail') expect(check?.fix, v).toMatch(/tmux 3\.3 or newer/)
      else expect(check?.fix, v).toBeUndefined()
    }
  })

  it('fails on a missing node, which installs and runs the agents', async () => {
    // A server running a bundled node that is not on PATH: every create
    // would be refused.
    mockOnPath.mockImplementation((bin: string) => Promise.resolve(bin !== 'node'))
    const node = byName(await runHostCheck(), 'node')
    expect(node?.status).toBe('fail')
    // A distro's node is often too old and lacks npm, so "install node" is
    // not enough.
    expect(node?.fix).toMatch(/node 22 or newer, with npm/)
  })

  it('warns about curl, which only the in-session helper needs', async () => {
    mockOnPath.mockImplementation((bin: string) => Promise.resolve(bin !== 'curl'))
    const results = await runHostCheck()
    // yaac-mama uses curl, but agents run without it, so it only warns.
    expect(byName(results, 'curl')?.status).toBe('warn')
    expect(byName(results, 'curl')?.fix).toMatch(/yaac-mama/)
    expect(results.some((r) => r.status === 'fail')).toBe(false)
  })

  it('lists the agents yaac has installed, and asks only for the npm that installs the rest', async () => {
    preinstalled('codex')
    const row = byName(await runHostCheck(), 'agent tools')
    expect(row?.status).toBe('pass')
    expect(row?.detail).toContain(`codex ${AGENT_PACKAGES.codex.version}`)
    expect(row?.detail).not.toContain('claude')
    expect(row?.detail).toMatch(/first time a workspace needs it/)

    // Without npm, a create naming anything not yet installed is refused.
    mockOnPath.mockImplementation((bin: string) => Promise.resolve(bin !== 'npm'))
    const noNpm = byName(await runHostCheck(), 'agent tools')
    expect(noNpm?.status).toBe('warn')
    expect(noNpm?.fix).toMatch(/install node/i)
  })

  it('reports a host whose own environment re-points a tool home', async () => {
    // Workspaces drop these variables silently, so the check tells the user.
    const saved = { ...process.env }
    for (const key of TOOL_HOME_VARS) delete process.env[key]
    process.env.GH_CONFIG_DIR = '/home/someone/.config/gh'
    process.env.CODEX_HOME = '/home/someone/.codex'
    // Workspaces keep the user's XDG layout, so it is no override.
    process.env.XDG_CONFIG_HOME = '/home/someone/.config'
    let row
    try {
      row = byName(await runHostCheck(), 'tool home overrides')
    } finally {
      process.env = saved
    }
    expect(row?.status).toBe('warn')
    expect(row?.detail).toContain('GH_CONFIG_DIR')
    expect(row?.detail).toContain('CODEX_HOME')
    // Each set variable is named individually.
    expect(row?.detail).not.toContain('CLAUDE_CONFIG_DIR')
    expect(row?.detail).not.toContain('XDG_CONFIG_HOME')
    expect(row?.fix).toMatch(/cleared rather than followed/)
  })

  it('passes the tool-home row on a host that sets none of them', async () => {
    const saved = { ...process.env }
    for (const key of TOOL_HOME_VARS) delete process.env[key]
    // Empty counts as unset, as every tool here treats it.
    process.env.XDG_DATA_HOME = ''
    let row
    try {
      row = byName(await runHostCheck(), 'tool home overrides')
    } finally {
      process.env = saved
    }
    expect(row?.status).toBe('pass')
  })

  it('says plainly that nothing here is sandboxed', async () => {
    // The lack of isolation is the most important thing to report.
    const isolation = byName(await runHostCheck(), 'isolation')
    expect(isolation?.status).toBe('warn')
    expect(isolation?.detail).toMatch(/agents run as this user/)
  })
})

/**
 * The create's preflight. It catches, before anything is provisioned, a
 * launch command that would exec nothing and exit 127 seconds after the
 * create reported success.
 */
describe('assertHostCanLaunch', () => {
  /** Make the host lack these system binaries. */
  const missing = (...bins: string[]) =>
    mockOnPath.mockImplementation((bin: string) => Promise.resolve(!bins.includes(bin)))
  /** The binary of each host command run. A launch that installs nothing
   *  runs only `tmux`, for its version. */
  const ran = (): string[] => mockRunHost.mock.calls.map(([argv]) => (argv as string[])[0])

  it('refuses any launch on a host with no tmux, before a thing is provisioned', async () => {
    // Otherwise it surfaces as a bare spawn ENOENT inside launchWorkspace,
    // after the workspace's dirs already exist.
    missing('tmux')
    const err = await assertHostCanLaunch({ tool: 'codex', mode: 'tui' })
      .catch((e: unknown) => e) as ServerError
    expect(err.code).toBe('MISSING_TOOL')
    expect(err.message).toMatch(/"tmux" is not on this host's PATH/)
    expect(err.message).toContain('brew install tmux')
    // No alternative is offered; this driver requires tmux.
    expect(err.message).not.toMatch(/, or /)
    expect(mockRunHost).not.toHaveBeenCalled()
  })

  it('refuses a launch on a tmux older than 3.3, rather than leaving its terminal blank', async () => {
    // A create on 3.2a succeeds, and then no webapp terminal attaches.
    mockRunHost.mockResolvedValue({ stdout: 'tmux 3.2a\n', stderr: '' })
    const refused = await assertHostCanLaunch({ tool: 'claude', mode: 'tui' }).catch((e: unknown) => e)
    expect(refused).toMatchObject({ code: 'MISSING_TOOL' })
    // It names the tmux found and the one to install.
    expect((refused as Error).message).toMatch(/tmux is 3\.2a/)
    expect((refused as Error).message).toMatch(/tmux 3\.3 or newer/)
    // Before anything is installed.
    expect(ran()).toEqual(['tmux'])

    // The oldest tmux that works, and one that reports no version, launch.
    preinstalled('claude')
    for (const stdout of ['tmux 3.3\n', 'tmux master\n', '']) {
      mockRunHost.mockResolvedValue({ stdout, stderr: '' })
      await expect(assertHostCanLaunch({ tool: 'claude', mode: 'tui' })).resolves.toBeUndefined()
    }
  })

  it('refuses a launch on a host with no git, which makes the checkout', async () => {
    missing('git')
    const err = await assertHostCanLaunch({ tool: 'codex', mode: 'tui' })
      .catch((e: unknown) => e) as ServerError
    expect(err.code).toBe('MISSING_TOOL')
    expect(err.message).toMatch(/"git" is not on this host's PATH/)
    expect(err.message).toContain('brew install git')
  })

  it('reports the most fundamental gap first, so a host is fixed bottom-up', async () => {
    // On a bare machine, tmux is reported first.
    missing('tmux', 'git')
    fs.rmSync(acpd.path)
    await expect(assertHostCanLaunch({ tool: 'claude', mode: 'acp' }))
      .rejects.toThrow(/"tmux" is not on this host's PATH/)
  })

  it('installs the pinned tool on first use, and never the host\'s own', async () => {
    // Every binary is on PATH, codex included, but the user's codex may be
    // any version, so yaac installs its pinned one.
    const specs = fakeNpm()
    const progress: string[] = []
    await assertHostCanLaunch({ tool: 'codex', mode: 'tui', onProgress: (m) => progress.push(m) })
    expect(specs).toEqual([specOf('codex')])
    expect(fs.statSync(managedBin('codex')).mode & 0o111).not.toBe(0)
    // A first create reports the download.
    expect(progress.join('\n')).toContain(specOf('codex'))
    // Installed via a staging prefix; later creates reuse the install.
    const npm = mockRunHost.mock.calls.find(([argv]) => (argv as string[])[0] === 'npm')?.[0] as string[]
    expect(npm[npm.indexOf('--prefix') + 1]).toMatch(/\.partial-/)
    await assertHostCanLaunch({ tool: 'codex', mode: 'tui' })
    expect(specs).toHaveLength(1)
    // No staging dir is left behind.
    expect(fs.readdirSync(path.dirname(agentPackagePrefix(AGENT_PACKAGES.codex))))
      .toEqual([path.basename(agentPackagePrefix(AGENT_PACKAGES.codex))])
  })

  it('installs under the constraints third-party install code should run with', async () => {
    fakeNpm()
    process.env.YAAC_SECRETS = 'must-not-reach-npm'
    try {
      await assertHostCanLaunch({ tool: 'pi', mode: 'tui' })
      await assertHostCanLaunch({ tool: 'claude', mode: 'tui' })
    } finally {
      delete process.env.YAAC_SECRETS
    }
    const npm = mockRunHost.mock.calls.filter(([argv]) => (argv as string[])[0] === 'npm')
    const [pi, claude] = npm.map(([argv]) => argv as string[])
    // Without this, npm only warns about an old node and the install would
    // count as done.
    expect(pi).toContain('--engine-strict')
    // Lifecycle scripts run only where one installs the binary.
    expect(pi).toContain('--ignore-scripts')
    expect(claude).not.toContain('--ignore-scripts')
    // The server's own env vars are not passed through.
    for (const [, opts] of npm) {
      const env = (opts as { env: NodeJS.ProcessEnv }).env
      expect(env.PATH).toBe(process.env.PATH)
      expect(Object.keys(env).filter((k) => k.startsWith('YAAC_'))).toEqual([])
    }
  })

  it('clears staging an abandoned install left, and only that', async () => {
    // A server stopped mid-install leaves a staging dir nothing will rename.
    // One younger than the install timeout may still be in use.
    const dir = path.dirname(agentPackagePrefix(AGENT_PACKAGES.codex))
    const stale = path.join(dir, 'claude-code@1.0.0.partial-dead')
    const live = path.join(dir, 'pi-acp@1.0.0.partial-busy')
    fs.mkdirSync(path.join(stale, 'lib'), { recursive: true })
    fs.mkdirSync(live, { recursive: true })
    const old = new Date(Date.now() - 11 * 60_000)
    fs.utimesSync(stale, old, old)
    fakeNpm()
    await assertHostCanLaunch({ tool: 'codex', mode: 'tui' })
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.existsSync(live)).toBe(true)
  })

  it('installs the ADAPTER under acp, and the tool too only when the adapter drives one', async () => {
    const specs = fakeNpm()
    // claude-agent-acp runs the pinned `claude` rather than its SDK's copy,
    // and codex-acp spawns `codex app-server`, so without the CLI either
    // would fail at the first prompt instead of at launch.
    await assertHostCanLaunch({ tool: 'claude', mode: 'acp' })
    expect(specs).toEqual([specOf('claude-agent-acp'), specOf('claude')])

    specs.length = 0
    await assertHostCanLaunch({ tool: 'codex', mode: 'acp' })
    expect(specs).toEqual([specOf('codex-acp'), specOf('codex')])

    // opencode is its own adapter, so it is one install.
    specs.length = 0
    await assertHostCanLaunch({ tool: 'opencode', mode: 'acp' })
    expect(specs).toEqual([specOf('opencode')])
  })

  it('patches pi-acp before it counts as installed, and installs nothing the patch refuses', async () => {
    // The patch runs for real on what the fake npm installs.
    let source = '#!/usr/bin/env node\nnot the pinned pi-acp\n'
    fakeNpm()
    const npm = mockRunHost.getMockImplementation() as (argv: string[], opts: unknown) => Promise<unknown>
    mockRunHost.mockImplementation(async (argv: string[], opts: unknown) => {
      if (argv[0] === 'node') {
        execFileSync(process.execPath, argv.slice(1), { stdio: 'pipe' })
        return { stdout: '', stderr: '' }
      }
      const result = await npm(argv, opts)
      if (argv[0] === 'npm' && argv.at(-1) === specOf('pi-acp')) {
        const entry = path.join(argv[argv.indexOf('--prefix') + 1], 'lib', 'node_modules', 'pi-acp', 'dist', 'index.js')
        fs.mkdirSync(path.dirname(entry), { recursive: true })
        fs.writeFileSync(entry, source)
      }
      return result
    })
    const prefix = agentPackagePrefix(AGENT_PACKAGES['pi-acp'])

    await expect(assertHostCanLaunch({ tool: 'pi', mode: 'acp' })).rejects.toThrow(/patching pi-acp@\S+ failed/)
    expect(fs.existsSync(prefix)).toBe(false)

    const require = createRequire(import.meta.url)
    source = fs.readFileSync(path.join(path.dirname(require.resolve('pi-acp/package.json')), 'dist', 'index.js'), 'utf8')
    await assertHostCanLaunch({ tool: 'pi', mode: 'acp' })
    expect(fs.readFileSync(path.join(prefix, 'lib', 'node_modules', 'pi-acp', 'dist', 'index.js'), 'utf8'))
      .toContain('/* yaac: pi-acp patch */')
  })

  it('installs omp as its release binary, only once it matches the pinned SHA-256', async () => {
    // A stand-in binary that unpacks an add-on for `config list`, so the
    // real patch (the wrapper, the unpack) runs on it.
    const binary = '#!/bin/sh\n[ "$1" = config ] && mkdir -p "$PI_NATIVES_DIR/v" && : > "$PI_NATIVES_DIR/v/addon.node"\n'
    let served = 'not the pinned omp'
    mockRunHost.mockImplementation((argv: string[]) => {
      if (argv[0] === 'curl') {
        const file = argv[argv.indexOf('-o') + 1]
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, served)
      }
      if (argv[0] === 'node') execFileSync(process.execPath, argv.slice(1), { stdio: 'pipe' })
      return Promise.resolve({ stdout: 'tmux 3.4\n', stderr: '' })
    })
    // Pins the stand-in's sum for every platform, so the test runs on any.
    const pins = AGENT_PACKAGES.omp.release?.sha256 ?? {}
    const saved = { ...pins }
    for (const platform of Object.keys(pins)) pins[platform] = createHash('sha256').update(binary).digest('hex')
    try {
      await expect(assertHostCanLaunch({ tool: 'omp', mode: 'tui' })).rejects.toThrow(/SHA-256 is \w+, not the pinned/)
      expect(fs.existsSync(agentPackagePrefix(AGENT_PACKAGES.omp))).toBe(false)
      served = binary
      await assertHostCanLaunch({ tool: 'omp', mode: 'acp' })
    } finally {
      Object.assign(pins, saved)
    }
    const urls = mockRunHost.mock.calls.filter(([argv]) => (argv as string[])[0] === 'curl').map(([argv]) => (argv as string[]).at(-1))
    expect(urls.at(-1)).toMatch(new RegExp(`/v${AGENT_PACKAGES.omp.version}/omp-${process.platform}-(musl-)?${process.arch}$`))
    // npm installs no omp and no bun for it.
    expect(ran()).not.toContain('npm')
    const prefix = agentPackagePrefix(AGENT_PACKAGES.omp)
    expect(fs.readFileSync(managedBin('omp'), 'utf8')).toContain('PI_NATIVES_DIR')
    expect(fs.existsSync(path.join(prefix, 'lib', 'omp', 'natives', 'v', 'addon.node'))).toBe(true)

    // curl downloads it, so a host without curl is told so.
    fs.rmSync(prefix, { recursive: true })
    missing('curl')
    await expect(assertHostCanLaunch({ tool: 'omp', mode: 'tui' })).rejects.toThrow(/with curl, and "curl" is not on this host's PATH/)
  })

  it('refuses acp on a host this install has no acpd for', async () => {
    // Without it the agent's window exits at once, after a create that
    // reported success.
    fs.rmSync(acpd.path)
    const err = await assertHostCanLaunch({ tool: 'claude', mode: 'acp' })
      .catch((e: unknown) => e) as ServerError
    expect(err.code).toBe('MISSING_TOOL')
    expect(err.message).toContain(`no acpd for ${process.platform}-${process.arch}`)
    expect(err.message).toContain('--mode tui')
    // Refused before downloading the adapter.
    expect(ran()).not.toContain('npm')
  })

  it('asks for node whatever the mode, because the agents install and run under it', async () => {
    // npm and the codex and pi scripts need node on PATH. A server using a
    // bundled node (as the desktop app does) may lack it.
    missing('node')
    for (const mode of ['tui', 'acp'] as const) {
      const err = await assertHostCanLaunch({ tool: 'codex', mode })
        .catch((e: unknown) => e) as ServerError
      expect(err.code).toBe('MISSING_TOOL')
      expect(err.message).toMatch(/"node" is not on this host's PATH/)
      expect(err.message).toContain('node 22 or newer, with npm')
    }
    expect(ran()).not.toContain('npm')
  })

  it('asks nothing about acpd for tui, which runs the tool itself', async () => {
    preinstalled('codex')
    fs.rmSync(acpd.path)
    await expect(assertHostCanLaunch({ tool: 'codex', mode: 'tui' })).resolves.toBeUndefined()
    expect(ran()).not.toContain('npm')
  })

  it('refuses an install on a host with no npm, naming what provides it', async () => {
    missing('npm')
    const err = await assertHostCanLaunch({ tool: 'codex', mode: 'tui' })
      .catch((e: unknown) => e) as ServerError
    expect(err.code).toBe('MISSING_TOOL')
    expect(err.message).toContain(specOf('codex'))
    expect(err.message).toContain('node 22 or newer, with npm')
  })

  it('reports the installer\'s own words when the install fails, and leaves nothing behind', async () => {
    // Like a real EBADENGINE failure: the error code near the top, the
    // useful sentence at the bottom, and lots of noise between.
    const npmError = [
      'npm error code EBADENGINE',
      'npm error engine Unsupported engine',
      ...Array.from({ length: 12 }, (_, i) => `npm error   detail line ${String(i)}`),
      'npm error notsup Required: {"node":">=22.0.0"}',
    ].join('\n')
    mockRunHost.mockImplementation((argv: string[]) => {
      if (argv[0] !== 'npm') return Promise.resolve({ stdout: '', stderr: '' })
      fs.mkdirSync(path.join(argv[argv.indexOf('--prefix') + 1], 'lib'), { recursive: true })
      return Promise.reject(new WorkspaceExecError('command exited 1', 1, '', npmError))
    })
    const err = await assertHostCanLaunch({ tool: 'codex', mode: 'tui' })
      .catch((e: unknown) => e) as ServerError
    expect(err.code).toBe('MISSING_TOOL')
    expect(err.message).toContain(`installing ${specOf('codex')} failed`)
    expect(err.message).toContain('Required: {"node":">=22.0.0"}')
    // The code line is moved to the top, not duplicated.
    expect(err.message.match(/npm error code EBADENGINE/g)).toHaveLength(1)
    // A half-written install is removed.
    expect(fs.readdirSync(path.dirname(agentPackagePrefix(AGENT_PACKAGES.codex)))).toEqual([])
  })

  it('refuses an install that reports success but leaves no binary', async () => {
    mockRunHost.mockResolvedValue({ stdout: 'added 0 packages', stderr: '' })
    await expect(assertHostCanLaunch({ tool: 'codex', mode: 'tui' }))
      .rejects.toThrow(/left no "codex" binary behind/)
    expect(fs.existsSync(managedBin('codex'))).toBe(false)
  })

  it('runs one install for concurrent creates wanting the same tool', async () => {
    // Concurrent npm runs into one prefix would race, so they are shared.
    const specs = fakeNpm()
    await Promise.all([
      assertHostCanLaunch({ tool: 'codex', mode: 'tui' }),
      assertHostCanLaunch({ tool: 'codex', mode: 'tui' }),
    ])
    expect(specs).toEqual([specOf('codex')])
  })
})
