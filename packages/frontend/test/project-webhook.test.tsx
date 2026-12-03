import { describe, it, expect, afterEach, vi } from 'vitest'
import { screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import type { ProjectSummary, ProjectWebhook, Whoami } from '@yaac/shared/types'
import { ProjectSettings } from '#components/settings/ProjectSettings'
import { useUiStore } from '#lib/store'
import {
  mockFetch, projectRepo, renderWithClient, serverSnapshot, testQueryClient, TEST_USER_ID, TEST_WHOAMI, type FetchCall,
} from './harness'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  useUiStore.setState({ viewedUserId: null, settingsProjectId: null })
})

const project = (name: string, owner: string): ProjectSummary =>
  ({ id: `id-${name}`, name, addedAt: '', owner, workspaceCount: 0, stoppedCount: 0, deaths: 0, deathsSeenBy: {}, createDefaults: {}, repos: [projectRepo({ id: `repo-${name}`, dir: name })], scratchDirs: { dirs: [], sizeGiB: 32, ignoredTracked: [] }, portForwards: [], cacheVolumes: {}, npmCache: true })

const NOW = Date.UTC(2026, 0, 1)
const SECRET_1 = 'a'.repeat(64)
const SECRET_2 = 'b'.repeat(64)

/** Show the General page of `name`, owned by `owner`, viewed as `whoami`. */
function renderGeneral(name: string, owner: string, whoami: Whoami): void {
  useUiStore.setState({ activeProjectId: `id-${name}`, viewedUserId: owner })
  renderWithClient(<ProjectSettings page="general" />, testQueryClient(whoami, serverSnapshot({
    driver: 'containerless',
    projects: [project(name, owner)],
  })))
}

const hook = (over: Partial<ProjectWebhook> = {}): ProjectWebhook =>
  ({ url: 'https://example.com/hook', createdAt: 0, lastDelivery: null, ...over })

describe('ProjectWebhook', () => {
  it('lets the owner set a URL, shows each new secret once, changes the URL, rotates and removes it', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    let current: ProjectWebhook | null = null
    const server = mockFetch({
      'GET /api/project/id-alpha/webhook': () => ({ webhook: current }),
      'PUT /api/project/id-alpha/webhook': ({ body }: FetchCall) => {
        const change = body as { url?: string; rotateSecret?: boolean }
        const first = current === null
        current = hook({ url: change.url ?? current!.url })
        return { webhook: current, ...(first ? { secret: SECRET_1 } : change.rotateSecret ? { secret: SECRET_2 } : {}) }
      },
      'DELETE /api/project/id-alpha/webhook': () => { current = null },
    })
    renderGeneral('alpha', TEST_USER_ID, TEST_WHOAMI)

    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Webhook URL' })
    await waitFor(() => expect(input.disabled).toBe(false))
    expect(screen.queryByRole('button', { name: 'Rotate secret' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove webhook' })).toBeNull()

    // The first set answers a secret, shown with a copy button until dismissed.
    fireEvent.change(input, { target: { value: ' https://example.com/hook ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Set URL' }))
    const shown = await screen.findByRole('status')
    expect(within(shown).getByText(SECRET_1)).toBeTruthy()
    expect(within(shown).getByText(/will not be shown again/)).toBeTruthy()
    fireEvent.click(within(shown).getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith(SECRET_1)
    expect(within(shown).getByRole('button', { name: 'Copied' })).toBeTruthy()
    expect(screen.getByText('None since the server started')).toBeTruthy()
    fireEvent.click(within(shown).getByRole('button', { name: 'Done' }))
    expect(screen.queryByText(SECRET_1)).toBeNull()

    // Changing the URL keeps the secret, so none is shown; an unchanged
    // URL cannot be saved.
    expect(input.value).toBe('https://example.com/hook')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save URL' }).disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'https://example.com/other' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save URL' }))
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save URL' }).disabled).toBe(true))
    expect(screen.queryByRole('status')).toBeNull()

    // Rotating asks first, then shows the new secret.
    fireEvent.click(screen.getByRole('button', { name: 'Rotate secret' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate' }))
    expect(await screen.findByText(SECRET_2)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Remove webhook' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove webhook' })).toBeNull())
    expect(screen.queryByText(SECRET_2)).toBeNull()
    expect(input.value).toBe('')

    expect(server.called('PUT /api/project/id-alpha/webhook').map((c) => c.body)).toEqual([
      { url: 'https://example.com/hook' }, { url: 'https://example.com/other' }, { rotateSecret: true },
    ])
    expect(server.called('DELETE /api/project/id-alpha/webhook')).toHaveLength(1)
  })

  it('shows a refused URL and the last delivery\'s outcome', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const server = mockFetch({
      'GET /api/project/id-alpha/webhook': { webhook: hook({ lastDelivery: { at: NOW - 5 * 60_000, error: 'ECONNREFUSED' } }) },
      'PUT /api/project/id-alpha/webhook': () => new Response(
        JSON.stringify({ error: { code: 'VALIDATION', message: 'a webhook URL must be https' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    })
    renderGeneral('alpha', TEST_USER_ID, TEST_WHOAMI)

    expect(await screen.findByText('Failed: ECONNREFUSED · 5m ago')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Webhook URL' }), { target: { value: 'http://example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save URL' }))
    expect(await screen.findByText('a webhook URL must be https')).toBeTruthy()
    expect(server.called('PUT /api/project/id-alpha/webhook')).toHaveLength(1)

    cleanup()
    mockFetch({ 'GET /api/project/id-alpha/webhook': { webhook: hook({ lastDelivery: { at: NOW, status: 503 } }) } })
    renderGeneral('alpha', TEST_USER_ID, TEST_WHOAMI)
    expect((await screen.findByText('HTTP 503 · 0s ago')).className).toContain('text-danger')
  })

  it('lets an admin see and remove a teammate\'s webhook, and hides it from other teammates', async () => {
    const server = mockFetch({
      'GET /api/project/id-hers/webhook': { webhook: hook() },
      'DELETE /api/project/id-hers/webhook': undefined,
    })
    renderGeneral('hers', 'u-ada', TEST_WHOAMI)

    expect(await screen.findByText('https://example.com/hook')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: 'Webhook URL' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Rotate secret' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Remove webhook' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('None set.')).toBeTruthy()
    expect(server.called('DELETE /api/project/id-hers/webhook')).toHaveLength(1)
    cleanup()

    const member: Whoami = {
      kind: 'tailnet', userId: TEST_USER_ID, login: 'me@x.com', name: 'Me',
      users: [{ id: TEST_USER_ID, login: 'me@x.com', name: 'Me', role: 'member' }],
    }
    const asMember = mockFetch({})
    renderGeneral('hers', 'u-ada', member)
    expect(screen.queryByText('Webhook')).toBeNull()
    expect(asMember.called('GET /api/project/id-hers/webhook')).toHaveLength(0)
  })
})
