import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { runYaac, setTestGitIdentity } from '#support/cli'
import {
  CAN_RUN,
  CAN_RUN_ACP,
  NAME,
  REPLY_WITH,
  createWorkspace,
  createWorkspaceFrom,
  origin,
  paneEnv,
  projectId,
  serverEnv,
  startRig,
  stopRig,
} from '#support/containerless-rig'

/*
 * `yaac config webhook` through the real binary, on the containerless rig
 * (test/support/containerless-rig.ts): set a loopback receiver, see it in
 * `config show`, have a chat agent's turns delivered to it signed, each
 * naming the message `yaac workspace send` or `yaac-mama send` printed,
 * then rotate the secret and unset it (docs/webhooks.md). The cases run
 * in order, each on the webhook the one before left.
 */

const execFileAsync = promisify(execFile)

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

  it.skipIf(!CAN_RUN_ACP)('delivers a chat agent\'s ended turns, signed, with their replies and the ids of their messages', async () => {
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
        reply: reply.trim(),
      })
      expect(event).not.toHaveProperty('truncated')
      // The opening message has an id like any other, which names its turn.
      expect(event.messageIds).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/)])
      expect(event.turnId).toBe((event.messageIds as string[])[0])
      await vi.waitFor(async () => {
        expect((await webhook()).stdout).toMatch(/Last delivery: HTTP 204 at /)
      }, { timeout: 10_000, interval: 250 })

      // A person's message and a sibling agent's each print the id their
      // turn's event names.
      const turnFor = async (messageId: string): Promise<Record<string, unknown>> => {
        let found: Record<string, unknown> | undefined
        await vi.waitFor(() => {
          found = received.map((r) => JSON.parse(r.body) as Record<string, unknown>)
            .find((e) => e.event === 'turn.ended' && e.turnId === messageId)
          expect(found).toBeDefined()
        }, { timeout: 30_000, interval: 250 })
        return found!
      }
      const sent = await runYaac(serverEnv, 'workspace', 'send', workspaceId, '--prompt', `${REPLY_WITH}Second.`)
      expect(sent.exitCode, sent.stderr).toBe(0)
      const personal = /^Message id: (\S+)$/m.exec(sent.stdout)?.[1]
      expect(personal, sent.stdout).toBeDefined()
      expect(await turnFor(personal!)).toMatchObject({ messageIds: [personal], reply: 'Second.' })

      const sender = await createWorkspace('--permission-mode', 'accept-edits')
      let viaMama: string | undefined
      try {
        const env = await paneEnv(sender)
        const { stdout } = await execFileAsync(path.join(process.cwd(), 'workspace-bin', 'yaac-mama'),
          ['send', workspaceId.slice(0, 8), `${REPLY_WITH}Third.`],
          { env: { ...process.env, YAAC_MAMA_URL: env.YAAC_MAMA_URL, YAAC_MAMA_TOKEN: env.YAAC_MAMA_TOKEN } })
        viaMama = /^Message id: (\S+)$/m.exec(stdout)?.[1]
        expect(viaMama, stdout).toBeDefined()
        expect(await turnFor(viaMama!)).toMatchObject({ messageIds: [viaMama], reply: 'Third.' })
      } finally {
        await runYaac(serverEnv, 'workspace', 'stop', sender)
      }

      // The turns route answers the turns the webhook reported, read back
      // from acpd's record, and pages on from a cursor.
      const delivered = received.map((r) => JSON.parse(r.body) as Record<string, unknown>)
        .filter((e) => e.event === 'turn.ended' && e.workspaceId === workspaceId)
        .map(({ turnId, messageIds, stopReason, reply: said }) => ({ turnId, messageIds, stopReason, reply: said }))
      const conversationId = String(event.conversationId)
      const turnsUrl = `${origin()}/api/workspace/${workspaceId}/conversations/${conversationId}/turns`
      const listed = await (await fetch(turnsUrl)).json() as { life: string; turns: Array<Record<string, unknown>> }
      expect(listed.life).toEqual(expect.any(String))
      expect(listed.turns.map(({ at, seq, ...turn }, i) => {
        expect(at).toEqual(expect.any(Number))
        expect(seq).toBe(i + 1)
        return turn
      })).toEqual(delivered)
      const after = await (await fetch(`${turnsUrl}?life=${listed.life}&after=2`)).json() as { turns: Array<{ turnId: string }> }
      expect(after.turns.map((t) => t.turnId)).toEqual([viaMama])
    } finally {
      await runYaac(serverEnv, 'workspace', 'stop', workspaceId)
    }

    // The stop is sent once its teardown is over, so the receiver can read
    // the whole conversation back through the API.
    const stoppedOf = (): Received | undefined => received.find((r) => r.headers['x-yaac-event'] === 'workspace.stopped'
      && (JSON.parse(r.body) as { workspaceId: string }).workspaceId === workspaceId)
    await vi.waitFor(() => { expect(stoppedOf()).toBeDefined() }, { timeout: 30_000, interval: 250 })
    const stopped = stoppedOf()!
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(stopped.headers['x-yaac-signature'])) ?? []
    expect(v1).toBe(createHmac('sha256', secret).update(`${t}.${stopped.body}`).digest('hex'))
    const stopEvent = JSON.parse(stopped.body) as Record<string, unknown>
    expect(stopEvent).toMatchObject({ event: 'workspace.stopped', projectId, workspaceId, stoppedAt: expect.any(Number) as number })
    expect(stopEvent).not.toHaveProperty('sessionId')
    const conversations = await runYaac(serverEnv, 'workspace', 'conversations', workspaceId)
    expect(conversations.exitCode, conversations.stderr).toBe(0)
    expect(conversations.stdout).not.toContain('No conversations recorded')
  }, 180_000)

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
