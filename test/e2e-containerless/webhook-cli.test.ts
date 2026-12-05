import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { runYaac, setTestGitIdentity } from '#support/cli'
import {
  CAN_RUN,
  CAN_RUN_ACP,
  NAME,
  REPLY_WITH,
  createWorkspaceFrom,
  projectId,
  serverEnv,
  startRig,
  stopRig,
} from '#support/containerless-rig'

/*
 * `yaac config webhook` through the real binary, on the containerless rig
 * (test/support/containerless-rig.ts): set a loopback receiver, see it in
 * `config show`, have a chat agent's turn delivered to it signed, then
 * rotate the secret and unset it (docs/webhooks.md). The cases run
 * in order, each on the webhook the one before left.
 */

interface Received {
  headers: http.IncomingHttpHeaders
  body: string
}

const received: Received[] = []
let receiver: http.Server
let hookUrl: string
let secret: string

beforeAll(async () => {
  await startRig()
  receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(204).end()
    })
  })
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve))
  hookUrl = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}/hook`
}, 120_000)

afterAll(async () => {
  if (receiver !== undefined) await new Promise<void>((resolve) => receiver.close(() => resolve()))
  await stopRig()
})

const webhook = (...args: string[]): ReturnType<typeof runYaac> => runYaac(serverEnv, 'config', 'webhook', NAME, ...args)

/** The secret a set or rotate printed, alone on the line after its label. */
function printedSecret(stdout: string): string {
  const found = /shown only this once:\n([0-9a-f]{64})\n/.exec(stdout)?.[1]
  if (found === undefined) throw new Error(`no secret printed:\n${stdout}`)
  return found
}

describe.skipIf(!CAN_RUN)('yaac config webhook (real CLI + real server)', () => {
  it('shows none, refuses what it must, sets a loopback URL printing the secret once, and lists it', async () => {
    expect((await webhook()).stdout).toContain(`${NAME} has no webhook.`)

    const refused = await webhook(hookUrl, '--unset')
    expect(refused.exitCode).not.toBe(0)
    expect(refused.stderr).toContain('Pass --unset on its own')
    const plainHttp = await webhook('http://hooks.example.com/yaac')
    expect(plainHttp.exitCode).not.toBe(0)
    expect(plainHttp.stderr).toContain('must be https, or http to localhost or a loopback address')
    const noFirstRotate = await webhook('--rotate-secret')
    expect(noFirstRotate.exitCode).not.toBe(0)
    expect(noFirstRotate.stderr).toContain('has no webhook yet')

    const set = await webhook(hookUrl)
    expect(set.exitCode, set.stderr).toBe(0)
    expect(set.stdout).toContain(`${NAME} now posts its agents' events to ${hookUrl}.`)
    secret = printedSecret(set.stdout)

    // Only the call that makes a secret prints it.
    const again = await webhook(hookUrl)
    expect(again.stdout).not.toContain('signing secret')

    const shown = await webhook()
    expect(shown.stdout).toContain(`${NAME} posts its agents' events to ${hookUrl}.`)
    expect(shown.stdout).toContain('Last delivery: none since the server started')
    expect((await runYaac(serverEnv, 'config', 'show', NAME)).stdout).toMatch(new RegExp(`webhook\\s+${hookUrl}`))
  }, 60_000)

  it.skipIf(!CAN_RUN_ACP)('delivers a chat agent\'s ended turn, signed, with the start of its reply', async () => {
    await setTestGitIdentity(serverEnv)
    const reply = `Done. ${'The parser now handles nested quotes. '.repeat(20)}`
    const { workspaceId } = await createWorkspaceFrom(
      '--tool', 'claude', '--mode', 'acp', '--prompt', `${REPLY_WITH}${reply}`,
    )
    try {
      await vi.waitFor(() => {
        expect(received.find((r) => r.headers['x-yaac-event'] === 'turn.ended')).toBeDefined()
      }, { timeout: 60_000, interval: 250 })
      const { headers, body } = received.find((r) => r.headers['x-yaac-event'] === 'turn.ended')!
      const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(headers['x-yaac-signature'])) ?? []
      expect(v1).toBe(createHmac('sha256', secret).update(`${t}.${body}`).digest('hex'))
      const event = JSON.parse(body) as Record<string, unknown>
      expect(event).toMatchObject({
        id: headers['x-yaac-delivery'],
        event: 'turn.ended',
        projectId,
        workspaceId,
        stopReason: 'end_turn',
        message: reply.trim(),
      })
      expect(event).not.toHaveProperty('truncated')
      await vi.waitFor(async () => {
        expect((await webhook()).stdout).toMatch(/Last delivery: HTTP 204 at /)
      }, { timeout: 10_000, interval: 250 })
    } finally {
      await runYaac(serverEnv, 'workspace', 'stop', workspaceId)
    }
  }, 120_000)

  it('rotates the secret, then unsets the webhook', async () => {
    const rotated = await webhook('--rotate-secret')
    expect(rotated.exitCode, rotated.stderr).toBe(0)
    expect(printedSecret(rotated.stdout)).not.toBe(secret)

    const unset = await webhook('--unset')
    expect(unset.stdout).toContain(`${NAME} no longer posts its agents' events anywhere.`)
    expect((await webhook()).stdout).toContain(`${NAME} has no webhook.`)
    expect((await runYaac(serverEnv, 'config', 'show', NAME)).stdout).toMatch(/webhook\s+none/)
    expect((await webhook('--unset')).stderr).toContain('has no webhook')
  }, 60_000)
})
