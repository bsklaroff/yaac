import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type * as hostModule from '#drivers/containerless/host'

const mockRunHost = vi.hoisted(() => vi.fn())
const mockOnPath = vi.hoisted(() => vi.fn())
vi.mock('#drivers/containerless/host', async (importOriginal) => ({
  ...(await importOriginal<typeof hostModule>()),
  runHost: mockRunHost,
  onPath: mockOnPath,
}))
import { startContainerlessDriver, stopContainerlessDriver } from '#drivers/containerless/lifecycle'
import { containerlessJobName, containerlessWorkspacePaths } from '#drivers/containerless/paths'
import { writeMarker } from '#drivers/containerless/registry'
import type { RuntimeHandle } from '#drivers/contract'
import { setDataDir } from '@yaac/shared/paths'
import { AGENT_PACKAGES, agentPackagePrefix } from '@yaac/shared/tool-install'

let dataDir: string

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaac-cl-lifecycle-'))
  setDataDir(dataDir)
  mockOnPath.mockReset()
  mockOnPath.mockResolvedValue(true)
  mockRunHost.mockReset()
})

afterEach(() => {
  stopContainerlessDriver()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const sinks = {
  trigger: () => {},
  workspacesChanged: () => {},
  recover: () => Promise.resolve(),
  listed: () => {},
  attached: () => {},
}

/** An install of `binary`'s package at `version`, as an earlier create
 *  would have left it. */
function installed(binary: string, version: string): void {
  const pkg = { ...AGENT_PACKAGES[binary], version }
  const bin = path.join(agentPackagePrefix(pkg), 'bin', binary)
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
}

describe('startContainerlessDriver', () => {
  it('installs the new pin of each agent this host used before, in the background', async () => {
    // npm puts the requested package's binaries in its `--prefix`.
    const npm: string[] = []
    mockRunHost.mockImplementation((argv: string[]) => {
      if (argv[0] !== 'npm') return Promise.resolve({ stdout: 'tmux 3.4\n', stderr: '' })
      const spec = argv.at(-1) ?? ''
      npm.push(spec)
      const prefix = argv[argv.indexOf('--prefix') + 1]
      fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true })
      for (const [binary, pkg] of Object.entries(AGENT_PACKAGES)) {
        if (`${pkg.package}@${pkg.version}` === spec) fs.writeFileSync(path.join(prefix, 'bin', binary), '', { mode: 0o755 })
      }
      return Promise.resolve({ stdout: '', stderr: '' })
    })
    // claude was used at an older pin; pi already has the current one. Only
    // codex's adapter was used, at an older pin, and codex-acp drives codex,
    // so codex counts as used too.
    installed('claude', '0.0.1')
    installed('pi', '0.0.1')
    installed('pi', AGENT_PACKAGES.pi.version)
    installed('codex-acp', '0.0.1')

    await startContainerlessDriver(sinks)

    const { claude, codex } = AGENT_PACKAGES
    await vi.waitFor(() => expect(fs.existsSync(path.join(agentPackagePrefix(codex), 'bin', 'codex'))).toBe(true))
    const spec = (p: { package: string; version: string }): string => `${p.package}@${p.version}`
    expect([...npm].sort()).toEqual([spec(claude), spec(codex), spec(AGENT_PACKAGES['codex-acp'])].sort())
  })
  it('asks every workspace\'s tmux at once, and reports them all before it says it has listed them', async () => {
    const PROJECT = '11111111-1111-4111-8111-111111111111'
    const id = (n: number): string => `22222222-2222-4222-8222-22222222222${n}`
    const ids = [id(1), id(2), id(3)]
    for (const [i, workspaceId] of ids.entries()) {
      await writeMarker({ projectId: PROJECT, workspaceId, createdAtMs: i, launchEnv: {} })
    }
    // Each socket answers only once all three have been asked. The second's
    // is dead.
    const deadSock = containerlessWorkspacePaths(containerlessJobName(PROJECT, id(2))).tmuxSock
    let asked = 0
    let release = (): void => {}
    const all = new Promise<void>((resolve) => { release = resolve })
    mockRunHost.mockImplementation(async (argv: string[]) => {
      if (!argv.includes('has-session')) return { stdout: 'tmux 3.4\n', stderr: '' }
      if (++asked === ids.length) release()
      await all
      if (argv[2] === deadSock) throw new Error('no server running')
      return { stdout: '', stderr: '' }
    })

    const seen: string[] = []
    await startContainerlessDriver({
      ...sinks,
      workspacesChanged: (w: RuntimeHandle[]) => { seen.push(w.map((h) => `${h.workspaceId.at(-1)}:${h.running}`).join(' ')) },
      listed: () => { seen.push('listed') },
      attached: () => { seen.push('attached') },
    })
    expect(seen).toEqual(['1:true 2:false 3:true', 'listed', 'attached'])
  })
})
