import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { buildApp, delegateApp } from '@yaac/server/main/server'
import { workspaceDriver } from '@yaac/server/drivers/driver'
import { closeDb, getDb } from '@yaac/server/db/client'
import { draftWorkspaces, gitCredentials, imageBuilds, imageRevisions, images, queuedWorkspaces, routines, sessions } from '@yaac/server/db/schema'
import { insertRoutine } from '@yaac/server/db/routine-store'
import { recordWorkspaceCreated } from '@yaac/server/db/workspace-store'
import { insertQueuedWorkspace } from '@yaac/server/db/queued-workspace-store'
import { insertDraftWorkspace } from '@yaac/server/db/draft-workspace-store'
import { BUILT_IN_USER_ID, insertGitCredential, insertSession } from '@yaac/server/db'
import { clearAllProvisioningForTests, failProvisioning, registerProvisioning } from '@yaac/server/domain/workspaces/provisioning'
import { trackProjectAdd } from '@yaac/server/domain/projects/adding'
import { recordTestProject } from '@yaac/test-utils/project-fixture'
import { asTailnet } from '@yaac/test-utils/api'
import { cleanupTempDir, createTempDataDir } from '@yaac/test-utils/setup'
import type { Delegate, DriverKind } from '@yaac/shared/types'

/**
 * Every route the server registers, and what each driver answers for it.
 *
 * One table with a column per driver, so each route states both answers on
 * one line and any difference must be written out with a `why`.
 * `assertMatrixCoversEveryRoute` fails on any registered route the table
 * does not name.
 *
 * Each row also states who may call it (`access`), which
 * `describeNonOwner` checks as a second user against a server holding
 * another user's project, and `describeDelegate` as delegates of that
 * project's owner through `delegateApp`: one with no project of its own,
 * which only `delegate` and the uncaller-scoped `reader` rows admit, and
 * one scoped to another project, which no `reader` or `delegate` row
 * admits. Otherwise it checks only the status a caller gets from a server
 * with no projects or workspaces. Behavior is covered by
 * `write-routes.test.ts` and the e2e tiers.
 *
 * `routes-k8s.test.ts` and `routes-containerless.test.ts` each run
 * `defineRouteSuite` for one column, in a project whose setup file
 * registers that real driver.
 */

/** What a route answers. A number is exact; an array is "one of these". */
type Expected = number | number[]

/**
 * Who may call a route (docs/multi-user.md "Authorization"). `public`
 * never consults the caller; `reader` is any user, and a delegate in its
 * own project; `delegate` is the owner of what the route names or a
 * delegate of theirs; `owner` is that owner in person, refused to anyone
 * else with 403; `admin` is an admin of the install in person (and the
 * owner of what the route names, if anything), refused to a member with
 * 403.
 */
type Access = 'public' | 'reader' | 'delegate' | 'owner' | 'admin'

interface RouteCase {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Exactly as Hono registered it, params and all. */
  path: string
  /** Concrete path to request, naming the `ID` fixtures where it names
   *  anything: missing on the empty server, another user's in the
   *  non-owner check. */
  request?: string
  body?: unknown
  access: Access
  /** A route that acts only on the caller's own data, so there is nothing
   *  of another user's for the non-owner check to name, and a delegate,
   *  which has no data of its own, is refused. */
  callerScoped?: true
  /** Why the two drivers differ; required whenever they do. */
  why?: string
  k8s: Expected
  containerless: Expected
}

/** 404: the route was reached and found no such project/workspace/build. */
const MISSING = 404
/** 501 NOT_SUPPORTED: this server's substrate has no such feature. */
const UNSUPPORTED = 501
/** Either, where the table should not pin which check runs first. */
const OK_OR_MISSING = [200, 404]

/**
 * What the requests name. None exists on the empty server; `seedOwnedFixtures`
 * creates each under another user's project.
 */
const ID = {
  project: '5e1f0c2a-7b3d-4e8f-9a6c-0d1e2f3a4b5c',
  workspace: '6f2a1d3b-8c4e-4f9a-8b7d-1e2f3a4b5c6d',
  queued: '7a3b2e4c-9d5f-4a0b-8c8e-2f3a4b5c6d7e',
  draft: '8b4c3f5d-0e6a-4b1c-9d9f-3a4b5c6d7e8f',
  routine: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
  provisioning: '9c5d4a6e-1f7b-4c2d-8e0a-4b5c6d7e8f9a',
  projectAdd: 'e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b',
  session: 'd4e5f6a7-b8c9-4d0e-8f1a-2b3c4d5e6f7a',
  group: 'g1',
  credential: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  user: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
  image: 'f6a7b8c9-d0e1-4f2a-8b3c-4d5e6f7a8b9c',
  revision: 'a7b8c9d0-e1f2-4a3b-8c4d-5e6f7a8b9c0d',
  build: 'b8c9d0e1-f2a3-4b4c-8d5e-6f7a8b9c0d1e',
} as const

const P = `/api/project/${ID.project}`
/** The fixture project's one repo, which carries its id. */
const R = `/api/repo/${ID.project}`
const W = `/api/workspace/${ID.workspace}`

/**
 * The table, grouped as the routes are. Most routes answer identically
 * under both drivers; the differences are features a host install lacks.
 */
const ROUTE_MATRIX: RouteCase[] = [
  // ── health and identity ───────────────────────────────────────────────
  { method: 'GET', path: '/api/health', access: 'public', k8s: 200, containerless: 200 },
  { method: 'GET', path: '/api/whoami', access: 'reader', k8s: 200, containerless: 200 },
  // Off when YAAC_FEEDBACK_URL is empty (docs/feedback.md), as the test
  // setup sets it so no test reaches yaac.dev.
  { method: 'POST', path: '/api/feedback', body: { message: 'x' }, access: 'reader', callerScoped: true, k8s: UNSUPPORTED, containerless: UNSUPPORTED },

  // ── repos ─────────────────────────────────────────────────────────────
  { method: 'GET', path: '/api/repo/list', access: 'reader', k8s: 200, containerless: 200 },
  { method: 'PUT', path: '/api/repo/:repoId/git-credential', request: `${R}/git-credential`, body: { credentialId: ID.credential }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/repo/:repoId/default-branch', request: `${R}/default-branch`, body: { branch: 'main' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/repo/:repoId/default-branch-guard', request: `${R}/default-branch-guard`, body: { enabled: false }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/repo/:repoId/branches', request: `${R}/branches`, access: 'reader', k8s: MISSING, containerless: MISSING },
  // Read-only repos, push access and upstreams (docs/repo-forks.md).
  { method: 'POST', path: '/api/repo/:repoId/push-access', request: `${R}/push-access`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/repo/:repoId/read-only', request: `${R}/read-only`, body: { enabled: true }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/repo/:repoId/upstream', request: `${R}/upstream`, body: { remoteUrl: 'https://github.com/acme/upstream.git' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/repo/:repoId/upstream', request: `${R}/upstream`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/repo/:repoId/upstream-rebase', request: `${R}/upstream-rebase`, body: { enabled: false }, access: 'owner', k8s: MISSING, containerless: MISSING },
  // A hosted repo's remote, for the user's own git; a push is its owner's,
  // or a user's it is shared with.
  { method: 'GET', path: '/api/repo/:repoId/git/info/refs', request: `${R}/git/info/refs`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/repo/:repoId/git/git-upload-pack', request: `${R}/git/git-upload-pack`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/repo/:repoId/git/git-receive-pack', request: `${R}/git/git-receive-pack`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/repo/:repoId/share', request: `${R}/share`, body: { userId: ID.user }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/repo/:repoId/unshare', request: `${R}/unshare`, body: { userId: ID.user }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/repo/:repoId/move-preview', request: `${R}/move-preview`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/repo/:repoId/move', request: `${R}/move`, body: { remoteUrl: 'https://github.com/acme/widgets.git', credentialId: ID.credential }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/repo/:repoId/move-upstream', request: `${R}/move-upstream`, body: { push: [], leave: [] }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/repo/:repoId/host-preview', request: `${R}/host-preview`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/repo/:repoId/host', request: `${R}/host`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/repo/:repoId/kept-hosted-repo', request: `${R}/kept-hosted-repo`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/repo/:repoId/delete-preview', request: `${R}/delete-preview`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/repo/:repoId', request: R, access: 'owner', k8s: MISSING, containerless: MISSING },

  // ── projects ──────────────────────────────────────────────────────────
  { method: 'GET', path: '/api/project/list', access: 'reader', k8s: 200, containerless: 200 },
  { method: 'PUT', path: '/api/project/order', body: { projectIds: [] }, access: 'owner', callerScoped: true, k8s: 204, containerless: 204 },
  // Both create a project the caller then owns.
  { method: 'POST', path: '/api/project/add', body: { url: 'not a url' }, access: 'owner', callerScoped: true, k8s: 400, containerless: 400 },
  { method: 'POST', path: '/api/project/register', body: {}, access: 'owner', callerScoped: true, k8s: 400, containerless: 400 },
  { method: 'POST', path: '/api/project/create', body: {}, access: 'owner', callerScoped: true, k8s: 400, containerless: 400 },
  // Idempotent: dismissing no failed add is a no-op.
  { method: 'POST', path: '/api/project/add/:projectId/dismiss', request: `/api/project/add/${ID.projectAdd}/dismiss`, access: 'owner', k8s: 204, containerless: 204 },
  { method: 'GET', path: '/api/project/:projectId', request: P, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/project/:projectId', request: P, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/project/:projectId/workspace-auto-delete', request: `${P}/workspace-auto-delete?days=30`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/workspace-auto-delete', request: `${P}/workspace-auto-delete`, body: { days: 30 }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/project/:projectId/icon', request: `${P}/icon`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/icon', request: `${P}/icon`, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/project/:projectId/icon', request: `${P}/icon`, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/kept-ignored-paths', request: `${P}/kept-ignored-paths`, body: { paths: ['.env'] }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/init-workflows', request: `${P}/init-workflows`, body: { workflows: [] }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/scratch-dirs', request: `${P}/scratch-dirs`, body: { dirs: [] }, access: 'owner', k8s: MISSING, containerless: MISSING },
  // The repos a project links (docs/project-repos.md). The two access
  // settings are the egress proxy's to enforce.
  { method: 'POST', path: '/api/project/:projectId/repo', request: `${P}/repo`, body: { hosted: true }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/project/:projectId/git/info/refs', request: `${P}/git/info/refs`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/project/:projectId/git/git-upload-pack', request: `${P}/git/git-upload-pack`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/project/:projectId/git/git-receive-pack', request: `${P}/git/git-receive-pack`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/repo-order', request: `${P}/repo-order`, body: { repos: [] }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PATCH', path: '/api/project/:projectId/repo/:repo', request: `${P}/repo/demo`, body: { dir: 'other' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/project/:projectId/repo/:repo', request: `${P}/repo/demo`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/repo/:repo/read-only', request: `${P}/repo/demo/read-only`, body: { enabled: true }, access: 'owner', why: 'limits no repo\'s credential', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'PUT', path: '/api/project/:projectId/repo/:repo/gh-token', request: `${P}/repo/demo/gh-token`, body: { enabled: false }, access: 'owner', why: 'limits no repo\'s credential', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'PUT', path: '/api/project/:projectId/port-forwards', request: `${P}/port-forwards`, body: { ports: [] }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/cache-volumes', request: `${P}/cache-volumes`, body: { volumes: {} }, access: 'owner', why: 'mounts no cache volumes', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'PUT', path: '/api/project/:projectId/npm-cache', request: `${P}/npm-cache`, body: { enabled: false }, access: 'owner', why: 'runs no npm cache', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/project/:projectId/env', request: `${P}/env`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/env', request: `${P}/env`, body: { name: 'A', value: '1' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/project/:projectId/env/:id', request: `${P}/env/abc`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/project/:projectId/run-secrets', request: `${P}/run-secrets`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/run-secrets', request: `${P}/run-secrets`, body: { name: 'A', value: '1' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/project/:projectId/run-secrets/:id', request: `${P}/run-secrets/abc`, access: 'owner', k8s: MISSING, containerless: MISSING },
  // The admin who may also read and remove one is write-routes.test.ts's.
  { method: 'GET', path: '/api/project/:projectId/webhook', request: `${P}/webhook`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/project/:projectId/webhook', request: `${P}/webhook`, body: { url: 'https://example.com/hook' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/project/:projectId/webhook', request: `${P}/webhook`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/project/:projectId/allowlist', request: `${P}/allowlist`, access: 'reader', why: 'mediates no egress', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'PUT', path: '/api/project/:projectId/allowlist', request: `${P}/allowlist`, body: { hosts: [], defaults: true }, access: 'owner', why: 'mediates no egress', k8s: MISSING, containerless: UNSUPPORTED },
  // Which tools its owner is signed in to, for an agent that cannot tell.
  { method: 'GET', path: '/api/project/:projectId/models', request: `${P}/models`, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/project/:projectId/skills', request: `${P}/skills`, access: 'reader', k8s: OK_OR_MISSING, containerless: OK_OR_MISSING },
  { method: 'GET', path: '/api/project/:projectId/skills/body', request: `${P}/skills/body?path=x`, access: 'reader', k8s: [200, 400, 404], containerless: [200, 400, 404] },

  // The caller's own settings: the git identity their workspaces commit
  // under and the zone they run in (every substrate needs both).
  { method: 'GET', path: '/api/config/git-identity', access: 'owner', callerScoped: true, k8s: 200, containerless: 200 },
  { method: 'PUT', path: '/api/config/git-identity', body: { name: 'A', email: 'a@b.co' }, access: 'owner', callerScoped: true, k8s: 200, containerless: 200 },
  { method: 'GET', path: '/api/config/time-zone', access: 'owner', callerScoped: true, k8s: 200, containerless: 200 },
  { method: 'PUT', path: '/api/config/time-zone', body: { timeZone: 'America/New_York' }, access: 'owner', callerScoped: true, k8s: 200, containerless: 200 },

  // ── images (docs/image-builds.md) ─────────────────────────────────────
  // A containerless server builds no images, so every route refuses rather
  // than answer empty. A project's images and builds are its owner's; the
  // user image is the caller's own.
  { method: 'GET', path: '/api/image/settings', access: 'reader', why: 'builds no images', k8s: 200, containerless: UNSUPPORTED },
  { method: 'PUT', path: '/api/image/settings', body: { buildConcurrency: null }, access: 'admin', why: 'builds no images', k8s: 200, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/image/project/:projectId', request: `/api/image/project/${ID.project}`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/image/project/:projectId', request: `/api/image/project/${ID.project}`, body: { name: 'web', dockerfile: 'FROM x' }, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'PUT', path: '/api/image/project/:projectId/default', request: `/api/image/project/${ID.project}/default`, body: { imageId: ID.image }, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'PUT', path: '/api/image/project/:projectId/cache-days', request: `/api/image/project/${ID.project}/cache-days`, body: { days: null }, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/image/project/:projectId/files', request: `/api/image/project/${ID.project}/files`, body: { content: 'a' }, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/image/user', access: 'owner', callerScoped: true, why: 'builds no images', k8s: 200, containerless: UNSUPPORTED },
  { method: 'PUT', path: '/api/image/user', body: { dockerfile: 'ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\n' }, access: 'owner', callerScoped: true, why: 'builds no images', k8s: 200, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/image/user/files', body: { content: 'a' }, access: 'owner', callerScoped: true, why: 'builds no images', k8s: 200, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/image/builds', request: `/api/image/builds?projectId=${ID.project}`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/image/builds/:buildId', request: `/api/image/builds/${ID.build}`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/image/builds/:buildId/log', request: `/api/image/builds/${ID.build}/log`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/image/builds/:buildId/cancel', request: `/api/image/builds/${ID.build}/cancel`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/image/builds/:buildId/allow-host', request: `/api/image/builds/${ID.build}/allow-host`, body: { host: 'registry.example.com' }, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/image/builds/:buildId/retry', request: `/api/image/builds/${ID.build}/retry`, body: {}, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/image/:imageId', request: `/api/image/${ID.image}`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'PUT', path: '/api/image/:imageId', request: `/api/image/${ID.image}`, body: { dockerfile: 'FROM x' }, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'DELETE', path: '/api/image/:imageId', request: `/api/image/${ID.image}`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/image/:imageId/files', request: `/api/image/${ID.image}/files`, body: { content: 'a' }, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/image/:imageId/revisions', request: `/api/image/${ID.image}/revisions`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/image/:imageId/revisions/:revisionId/file', request: `/api/image/${ID.image}/revisions/${ID.revision}/file?path=a`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/image/:imageId/revisions/:revisionId/restore', request: `/api/image/${ID.image}/revisions/${ID.revision}/restore`, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/image/:imageId/builds', request: `/api/image/${ID.image}/builds`, body: {}, access: 'owner', why: 'builds no images', k8s: MISSING, containerless: UNSUPPORTED },

  // ── server health ─────────────────────────────────────────────────────
  // Both drivers report their usage: the host's, or the cluster's.
  { method: 'GET', path: '/api/server/usage', access: 'reader', k8s: 200, containerless: 200 },

  // ── workspaces: the driver-neutral half ────────────────────────────────
  { method: 'GET', path: '/api/workspace/list', access: 'reader', k8s: [200, 503], containerless: 200 },
  { method: 'GET', path: '/api/workspace/list-stopped', access: 'reader', k8s: 200, containerless: 200 },
  { method: 'POST', path: '/api/workspace/create', body: { project: ID.project }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  // An unknown workspace is a plain 404; later failures travel in the
  // NDJSON stream.
  { method: 'POST', path: '/api/workspace/restart', body: { workspaceId: ID.workspace }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/rerun', body: { workspaceId: ID.workspace }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/timeout', body: { workspaceId: ID.workspace, timeout: 30 }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/stop', body: { workspaceId: ID.workspace }, access: 'delegate', k8s: [404, 503], containerless: MISSING },
  { method: 'POST', path: '/api/workspace/delete', body: { workspaceId: ID.workspace }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/mark-death-seen', body: { projectId: ID.project, workspaceId: ID.workspace }, access: 'reader', callerScoped: true, k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/mark-waiting-seen', body: { sessionId: ID.session, waitingSinceMs: 0 }, access: 'reader', callerScoped: true, k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/mark-all-deaths-seen', body: { projectId: ID.project }, access: 'reader', callerScoped: true, k8s: MISSING, containerless: MISSING },
  // The in-workspace command channel, authenticated by the calling
  // workspace's own credential rather than a user. Containerless answers 401
  // because the matrix sends no workspace bearer token.
  { method: 'POST', path: '/api/workspace/mama', body: { command: 'list' }, access: 'public',
    why: 'the egress proxy relays a pod\'s yaac-mama calls to a listener of their own',
    k8s: UNSUPPORTED, containerless: 401 },
  // A hosted repo's remote as a workspace reaches it, identified like
  // yaac-mama.
  { method: 'GET', path: '/api/workspace/git/:repo/info/refs', request: `/api/workspace/git/${ID.project}.git/info/refs`, access: 'public',
    why: 'the egress proxy relays a pod\'s git to the yaac-mama listener', k8s: UNSUPPORTED, containerless: 401 },
  { method: 'POST', path: '/api/workspace/git/:repo/git-upload-pack', request: `/api/workspace/git/${ID.project}.git/git-upload-pack`, access: 'public',
    why: 'the egress proxy relays a pod\'s git to the yaac-mama listener', k8s: UNSUPPORTED, containerless: 401 },
  { method: 'POST', path: '/api/workspace/git/:repo/git-receive-pack', request: `/api/workspace/git/${ID.project}.git/git-receive-pack`, access: 'public',
    why: 'the egress proxy relays a pod\'s git to the yaac-mama listener', k8s: UNSUPPORTED, containerless: 401 },
  { method: 'GET', path: '/api/workspace/queue/list', access: 'reader', k8s: 200, containerless: 200 },
  { method: 'POST', path: '/api/workspace/queue/create', body: { project: ID.project, parent: ID.workspace, prompt: 'p' }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/queue/update', body: { id: ID.queued, prompt: 'p' }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/queue/discard', body: { id: ID.queued }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/queue/run', body: { id: ID.queued }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/prompt', request: `/api/workspace/prompt?id=${ID.queued}`, access: 'reader', k8s: MISSING, containerless: MISSING },
  // ── volumes (docs/workspace-volumes.md) ──────────────────────────────
  { method: 'GET', path: '/api/volume/list', request: `/api/volume/list?project=${ID.project}`, access: 'reader', why: 'volumes are cluster storage', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/volume/create', body: { project: ID.project, name: 'v' }, access: 'owner', why: 'volumes are cluster storage', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/volume/resize', body: { project: ID.project, name: 'v', size: '20Gi' }, access: 'owner', why: 'volumes are cluster storage', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/volume/delete', body: { project: ID.project, name: 'v' }, access: 'owner', why: 'volumes are cluster storage', k8s: MISSING, containerless: UNSUPPORTED },
  // ── users (docs/multi-user.md "Roles") ──────────────────────────────────
  { method: 'PUT', path: '/api/users/:userId/role', request: `/api/users/${ID.user}/role`, body: { role: 'admin' }, access: 'admin', k8s: MISSING, containerless: MISSING },

  // ── token bindings (docs/remote-hosting.md "Token access") ─────────────
  { method: 'GET', path: '/api/token', access: 'owner', callerScoped: true, k8s: 200, containerless: 200 },
  { method: 'POST', path: '/api/token', body: { kind: 'pat', label: 'matrix' }, access: 'owner', callerScoped: true, k8s: 200, containerless: 200 },
  { method: 'DELETE', path: '/api/token/:id', request: `/api/token/${ID.credential}`, access: 'owner', callerScoped: true, k8s: MISSING, containerless: MISSING },

  // ── public sites (docs/public-sites.md) ───────────────────────────────
  { method: 'GET', path: '/api/site/edge', access: 'reader', why: 'sites need a sandbox between the internet and the host', k8s: 200, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/site/list', request: `/api/site/list?project=${ID.project}`, access: 'reader', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'GET', path: '/api/site/show', request: `/api/site/show?project=${ID.project}&name=s`, access: 'reader', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/site/create', body: { project: ID.project, name: 's', port: 3000, workflow: 'w', repos: [{ repo: 'r', branch: 'main' }] }, access: 'delegate', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/site/edit', body: { project: ID.project, name: 's', port: 3001 }, access: 'delegate', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/site/publish', body: { project: ID.project, name: 's', hostname: 's.example.com' }, access: 'admin', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/site/unpublish', body: { project: ID.project, name: 's' }, access: 'owner', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/site/delete', body: { project: ID.project, name: 's' }, access: 'delegate', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/site/deploy', body: { project: ID.project, name: 's' }, access: 'delegate', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/site/stop', body: { project: ID.project, name: 's' }, access: 'delegate', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/site/start', body: { project: ID.project, name: 's' }, access: 'delegate', why: 'sites need a sandbox between the internet and the host', k8s: MISSING, containerless: UNSUPPORTED },
  // ── routines (docs/routines.md) ───────────────────────────────────────
  { method: 'GET', path: '/api/workflow/list', request: `/api/workflow/list?project=${ID.project}`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workflow/show', request: `/api/workflow/show?project=${ID.project}&name=w`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workflow/create', body: { project: ID.project, name: 'w', steps: {} }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workflow/edit', body: { project: ID.project, name: 'w', steps: {} }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workflow/delete', body: { project: ID.project, name: 'w' }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/routine/list', access: 'reader', k8s: 200, containerless: 200 },
  { method: 'GET', path: '/api/routine/runs', request: `/api/routine/runs?id=${ID.routine}`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/routine/create', body: { project: ID.project, name: 'n', cron: '@daily', prompt: 'p' }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/routine/update', body: { id: ID.routine, name: 'n' }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/routine/pause', body: { id: ID.routine }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/routine/resume', body: { id: ID.routine }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/routine/run', body: { id: ID.routine }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/routine/delete', body: { id: ID.routine }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/draft/save', body: { project: ID.project, prompt: 'p', tool: 'claude', mode: 'tui', permissionMode: 'manual' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/draft/discard', body: { id: ID.draft }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/group/list', access: 'reader', k8s: 200, containerless: 200 },
  { method: 'POST', path: '/api/workspace/group/create', body: { projectId: ID.project, name: 'g' }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/group/move', body: { projectId: ID.project, workspaceId: ID.workspace, group: null }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/group/rename', body: { projectId: ID.project, groupId: ID.group, name: 'g' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/group/set-pinned', body: { projectId: ID.project, groupId: ID.group, pinned: true }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/group/set-limit', body: { projectId: ID.project, groupId: ID.group, workspaceLimit: 2 }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/group/delete', body: { projectId: ID.project, groupId: ID.group }, access: 'owner', k8s: MISSING, containerless: MISSING },
  // Idempotent for an id with no entry.
  { method: 'POST', path: '/api/workspace/provisioning/:id/dismiss', request: `/api/workspace/provisioning/${ID.provisioning}/dismiss`, access: 'owner', k8s: 204, containerless: 204 },
  { method: 'POST', path: '/api/workspace/:id/keep-scratch-dirs', request: `${W}/keep-scratch-dirs`, body: { paths: ['target'] }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/base', request: `${W}/base`, body: { branch: 'main' }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/title', request: `${W}/title`, body: { title: 't' }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id', request: W, access: 'reader', k8s: [404, 503], containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/conversations', request: `${W}/conversations`, access: 'reader', k8s: MISSING, containerless: MISSING },
  // Reads recorded state and host files, so both drivers agree. Its 501 is
  // for a tool (opencode) whose history lives in the container.
  { method: 'GET', path: '/api/workspace/:id/conversations/:conversationId/transcript', request: `${W}/conversations/c1/transcript`, access: 'reader', k8s: MISSING, containerless: MISSING },
  // Reads acpd's record, which both drivers keep on a host path. Its 501 is
  // for a terminal (tui) conversation, which has no record of its turns.
  { method: 'GET', path: '/api/workspace/:id/conversations/:conversationId/turns', request: `${W}/conversations/c1/turns`, access: 'reader', k8s: MISSING, containerless: MISSING },
  // A session is opened in a running workspace; the others act on one of
  // its sessions, running or not.
  { method: 'POST', path: '/api/workspace/:id/sessions', request: `${W}/sessions`, body: { tool: 'claude', prompt: 'p' }, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/sessions/:sessionId/close', request: `${W}/sessions/${ID.session}/close`, access: 'delegate', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/sessions/:sessionId/resume', request: `${W}/sessions/${ID.session}/resume`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/sessions/:sessionId/agent-options', request: `${W}/sessions/${ID.session}/agent-options`, body: { idleCompaction: true }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/sessions/:sessionId/title', request: `${W}/sessions/${ID.session}/title`, body: { title: 't' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/acp-images/:hash', request: `${W}/acp-images/${'0'.repeat(64)}`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/changes', request: `${W}/changes`, access: 'reader', k8s: [404, 503], containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/changes/diff', request: `${W}/changes/diff`, body: { base: '0'.repeat(40), work: '0'.repeat(40), files: [{ path: 'a' }] }, access: 'reader', k8s: [404, 503], containerless: MISSING },
  // Run git inside the running workspace: 409 when stopped, 404 when
  // unknown.
  { method: 'GET', path: '/api/workspace/:id/compare', request: `${W}/compare?to=HEAD`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/commits', request: `${W}/commits`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/file-at', request: `${W}/file-at?path=a&rev=${'0'.repeat(40)}`, access: 'reader', k8s: MISSING, containerless: MISSING },
  // The rest of the file editor reads the checkout on the server's disk, so
  // it needs no running workspace.
  { method: 'GET', path: '/api/workspace/:id/dir', request: `${W}/dir?path=a`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/file', request: `${W}/file?path=a`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/raw', request: `${W}/raw?path=a.png`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/download', request: `${W}/download?path=a`, access: 'reader', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/workspace/:id/file', request: `${W}/file`, body: { path: 'a', content: '', baseVersion: null }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'DELETE', path: '/api/workspace/:id/file', request: `${W}/file?path=a`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'PUT', path: '/api/workspace/:id/upload', request: `${W}/upload?path=a`, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/folder', request: `${W}/folder`, body: { path: 'a' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/rename', request: `${W}/rename`, body: { from: 'a', to: 'b' }, access: 'owner', k8s: MISSING, containerless: MISSING },
  // An image pasted into a terminal pane; needs a running workspace.
  { method: 'POST', path: '/api/workspace/:id/attachments', request: `${W}/attachments`, access: 'owner', k8s: [404, 503], containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/terminals', request: `${W}/terminals`, access: 'owner', k8s: [404, 409, 503], containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/terminals/close', request: `${W}/terminals/close`, body: { target: 'window:@1' }, access: 'owner', k8s: [404, 409, 503], containerless: MISSING },
  // Steps (docs/workspace-steps.md) run under both drivers, so both answer
  // alike; the steps routes need a running workspace, the logs only a row.
  { method: 'POST', path: '/api/workspace/:id/steps', request: `${W}/steps`, body: { steps: { a: { run: 'true' } } }, access: 'delegate', k8s: [404, 409, 503], containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/steps/:name/rerun', request: `${W}/steps/a/rerun`, access: 'owner', k8s: [404, 409, 503], containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/steps/:name/cancel', request: `${W}/steps/a/cancel`, access: 'owner', k8s: [404, 409, 503], containerless: MISSING },
  // What another workspace's agent reads of it, and a message to its
  // agent; its repo's GH_TOKEN is the workspace's own alone.
  { method: 'GET', path: '/api/workspace/:id/steps', request: `${W}/steps`, access: 'reader', k8s: [404, 503], containerless: MISSING },
  { method: 'POST', path: '/api/workspace/:id/send', request: `${W}/send`, body: { message: 'hi' }, access: 'delegate', k8s: [404, 503], containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/bundle', request: `${W}/bundle?repo=${ID.project}`, access: 'reader', k8s: [404, 503], containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/history', request: `${W}/history`, access: 'reader', k8s: [404, 503], containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/history/:conversationId', request: `${W}/history/c1`, access: 'reader', k8s: [404, 503], containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/gh-token', request: `${W}/gh-token?repo=demo`, access: 'delegate', k8s: [404, 503], containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/logs', request: `${W}/logs`, access: 'delegate', k8s: [404, 503], containerless: MISSING },
  { method: 'GET', path: '/api/workspace/:id/logs/:life/:file', request: `${W}/logs/2026-11-03T01-00-00.000Z/a.log`, access: 'delegate', k8s: [404, 503], containerless: MISSING },

  // ── workspaces: egress and the port relay ──────────────────────────────
  // The feature guard runs before the id lookup, so the refusal doesn't
  // depend on the workspace existing.
  { method: 'GET', path: '/api/workspace/:id/blocked-hosts', request: `${W}/blocked-hosts`, access: 'reader', why: 'mediates no egress', k8s: [404, 503], containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/workspace/:id/allow-host', request: `${W}/allow-host`, body: { host: 'example.com' }, access: 'owner', why: 'mediates no egress', k8s: [404, 503], containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/workspace/:id/forward-port', request: `${W}/forward-port`, body: { containerPort: 3000 }, access: 'owner', why: 'relays no ports', k8s: [404, 503], containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/workspace/:id/unforward-port', request: `${W}/unforward-port`, body: { containerPort: 3000 }, access: 'owner', why: 'relays no ports', k8s: [404, 503], containerless: UNSUPPORTED },
  { method: 'POST', path: '/api/workspace/:id/dismiss-port', request: `${W}/dismiss-port`, body: { containerPort: 3000 }, access: 'owner', why: 'relays no ports', k8s: [404, 503], containerless: UNSUPPORTED },

  // ── shortcuts: the caller's own ───────────────────────────────────────
  { method: 'GET', path: '/api/shortcuts/get', access: 'owner', callerScoped: true, k8s: 200, containerless: 200 },
  { method: 'POST', path: '/api/shortcuts/set', body: { commandId: 'x', chord: null }, access: 'owner', callerScoped: true, k8s: [200, 204, 400], containerless: [200, 204, 400] },
  { method: 'POST', path: '/api/shortcuts/reset', body: {}, access: 'owner', callerScoped: true, k8s: [200, 204], containerless: [200, 204] },

  // ── auth: driver-neutral, and each caller's own credentials ───────────
  { method: 'GET', path: '/api/auth/list', access: 'owner', callerScoped: true, k8s: 200, containerless: 200 },
  { method: 'GET', path: '/api/auth/agent', access: 'owner', callerScoped: true, k8s: [200], containerless: [200] },
  { method: 'POST', path: '/api/auth/clear', body: {}, access: 'owner', callerScoped: true, k8s: [200, 204, 400], containerless: [200, 204, 400] },
  { method: 'POST', path: '/api/auth/fake', body: { kind: 'not-a-kind' }, access: 'owner', callerScoped: true, k8s: 400, containerless: 400 },
  { method: 'PUT', path: '/api/auth/:tool', request: '/api/auth/claude', body: {}, access: 'owner', callerScoped: true, k8s: 400, containerless: 400 },
  { method: 'POST', path: '/api/auth/endpoints', body: {}, access: 'owner', callerScoped: true, k8s: 400, containerless: 400 },
  { method: 'POST', path: '/api/auth/endpoints/discover', body: {}, access: 'owner', callerScoped: true, k8s: 400, containerless: 400 },
  { method: 'PATCH', path: '/api/auth/endpoints/:id', request: `/api/auth/endpoints/${ID.credential}`, body: {}, access: 'owner', callerScoped: true, k8s: 404, containerless: 404 },
  { method: 'DELETE', path: '/api/auth/endpoints/:id', request: `/api/auth/endpoints/${ID.credential}`, access: 'owner', callerScoped: true, k8s: 404, containerless: 404 },
  { method: 'POST', path: '/api/auth/claude/usage/refresh', body: {}, access: 'owner', callerScoped: true, k8s: [200, 204, 400, 401, 404], containerless: [200, 204, 400, 401, 404] },
  { method: 'POST', path: '/api/auth/git/credentials', body: {}, access: 'owner', callerScoped: true, k8s: 400, containerless: 400 },
  { method: 'POST', path: '/api/auth/git/ssh-keys', body: {}, access: 'owner', callerScoped: true, k8s: 400, containerless: 400 },
  { method: 'PATCH', path: '/api/auth/git/credentials/:id', request: `/api/auth/git/credentials/${ID.credential}`, body: { name: 'x' }, access: 'owner', callerScoped: true, k8s: 404, containerless: 404 },
  { method: 'POST', path: '/api/auth/git/credentials/:id/replace', request: `/api/auth/git/credentials/${ID.credential}/replace`, body: { token: 'x' }, access: 'owner', callerScoped: true, k8s: 404, containerless: 404 },
  { method: 'DELETE', path: '/api/auth/git/credentials/:id', request: `/api/auth/git/credentials/${ID.credential}`, access: 'owner', callerScoped: true, k8s: 404, containerless: 404 },
  { method: 'POST', path: '/api/auth/:tool/login/start', request: '/api/auth/claude/login/start', body: {}, access: 'owner', callerScoped: true, k8s: [200, 400], containerless: [200, 400] },
  { method: 'GET', path: '/api/auth/login/:id', request: '/api/auth/login/nope', access: 'owner', callerScoped: true, k8s: MISSING, containerless: MISSING },
  { method: 'POST', path: '/api/auth/login/:id/input', request: '/api/auth/login/nope/input', body: { text: 'x' }, access: 'owner', callerScoped: true, k8s: [400, 404], containerless: [400, 404] },
  { method: 'POST', path: '/api/auth/login/:id/cancel', request: '/api/auth/login/nope/cancel', access: 'owner', callerScoped: true, k8s: [200, 204, 404], containerless: [200, 204, 404] },
]

/**
 * Fail on any route the server registers that this table does not name,
 * or any row naming a route that no longer exists.
 */
function assertMatrixCoversEveryRoute(): void {
  const app = buildApp({ buildId: 'matrix' })
  const registered = new Set(
    (app.routes as Array<{ method: string; path: string }>)
      // `ALL` entries are middleware (auth, CORS, the feature guard on the
      // image sub-app), not routes a client can address.
      .filter((r) => r.method !== 'ALL')
      .map((r) => `${r.method} ${r.path}`),
  )
  const covered = new Set(ROUTE_MATRIX.map((r) => `${r.method} ${r.path}`))
  const missing = [...registered].filter((r) => !covered.has(r)).sort()
  const stale = [...covered].filter((r) => !registered.has(r)).sort()
  expect(
    { missing, stale },
    'Every route states its answer under BOTH drivers — add the new one to '
    + 'ROUTE_MATRIX (test/api/route-matrix.ts), or drop the row for a route '
    + 'that no longer exists.',
  ).toEqual({ missing: [], stale: [] })
}

/** The status(es) a case expects under `kind`. */
function expectedFor(route: RouteCase, kind: DriverKind): number[] {
  const want = kind === 'k8s' ? route.k8s : route.containerless
  return Array.isArray(want) ? want : [want]
}

/** A one-line label for a case, used as the test name. */
function label(route: RouteCase): string {
  return `${route.method} ${route.path}`
}

/** Request a case from `app`, as the caller `headers` make it. */
async function requestRoute(
  app: ReturnType<typeof buildApp>,
  route: RouteCase,
  headers: Record<string, string> = {},
): Promise<Response> {
  const init: RequestInit = { method: route.method, headers: { ...headers } }
  if (route.body !== undefined) {
    init.body = JSON.stringify(route.body)
    init.headers = { ...headers, 'Content-Type': 'application/json' }
  }
  return await app.request(route.request ?? route.path, init)
}

/** The tailnet name the non-owner check's requests arrive at. Its test
 *  must admit it through `YAAC_ALLOWED_HOSTS`. */
const TAILNET_HOST = 'srv.tailnet.ts.net'

/** A second user: what `tailscale serve` stamps on a teammate's request. */
const asTeammate = (): Record<string, string> => asTailnet('teammate@example.com', TAILNET_HOST)

/**
 * Give the built-in user a project holding everything `ID` names, so a
 * request as anyone else names another user's things. The group needs no
 * row: its routes refuse on the project before looking it up.
 */
async function seedOwnedFixtures(): Promise<void> {
  await recordTestProject(ID.project)
  await recordWorkspaceCreated({ projectId: ID.project, workspaceId: ID.workspace })
  const settings = { prompt: 'p', tool: 'claude', mode: 'tui', permissionMode: 'manual' } as const
  const start = { repos: [{ repo: ID.project, branch: 'main' }], nested: false, cwd: ID.project }
  const db = await getDb()
  const session = await insertSession(ID.project, ID.workspace, { ...settings, cwd: '' })
  await db.update(sessions).set({ id: ID.session }).where(eq(sessions.id, session.id))
  const queued = await insertQueuedWorkspace(ID.project, { parentWorkspaceId: ID.workspace }, { ...settings, model: 'm', ...start })
  await db.update(queuedWorkspaces).set({ id: ID.queued }).where(eq(queuedWorkspaces.id, queued.id))
  const draft = await insertDraftWorkspace(ID.project, settings)
  await db.update(draftWorkspaces).set({ id: ID.draft }).where(eq(draftWorkspaces.id, draft.id))
  const routine = await insertRoutine(ID.project, {
    ...settings, name: 'n', cron: '@daily', timeZone: 'UTC', model: 'm', ...start,
  }, null)
  await db.update(routines).set({ id: ID.routine }).where(eq(routines.id, routine.id))
  const credential = await insertGitCredential({ owner: BUILT_IN_USER_ID, name: 'gh', kind: 'https', secret: 'ghp_x' })
  await db.update(gitCredentials).set({ id: ID.credential }).where(eq(gitCredentials.id, credential.id))
  registerProvisioning({ workspaceId: ID.provisioning, projectId: ID.project, tool: 'claude', kind: 'create' })
  failProvisioning(ID.provisioning, 'failed')
  await trackProjectAdd(
    { id: ID.projectAdd, owner: BUILT_IN_USER_ID, name: 'failed', remoteUrl: '', hosted: true },
    true,
    () => Promise.reject(new Error('failed')),
  ).catch(() => undefined)
  // An image of the project, its revision and a build of it.
  await db.insert(images).values({ id: ID.image, projectId: ID.project, name: 'web', currentRevisionId: ID.revision })
  await db.insert(imageRevisions).values({
    id: ID.revision, imageId: ID.image, number: 1, dockerfile: 'FROM x', contentHash: 'h', author: BUILT_IN_USER_ID,
  })
  await db.insert(imageBuilds).values({
    id: ID.build, imageId: ID.image, revisionId: ID.revision, projectId: ID.project, layer: 'project',
    tag: `yaac-proj-${ID.project}:x`, reason: 'manual', status: 'failed',
  })
}

/**
 * Every route as a teammate, a member, against a server holding another
 * user's project (`seedOwnedFixtures`): a `delegate`, `owner` or `admin`
 * route refuses with 403, unless
 * this substrate refuses the feature first, and a `reader` route admits
 * them. Caller-scoped routes act on the caller's own data, so they are
 * skipped, except that another user's git credential must read as missing.
 * A tailnet server, so the second user is just request headers.
 */
function describeNonOwner(kind: DriverKind): void {
  describe(`every route as a non-owner, ${kind}`, () => {
    const app = (): ReturnType<typeof buildApp> => buildApp({ buildId: 'matrix', access: () => 'tailnet' })

    beforeAll(() => { vi.stubEnv('YAAC_ALLOWED_HOSTS', TAILNET_HOST) })
    afterAll(() => { vi.unstubAllEnvs() })

    for (const route of ROUTE_MATRIX.filter((r) => ['delegate', 'owner', 'admin'].includes(r.access) && !r.callerScoped)) {
      const want = (kind === 'k8s' ? route.k8s : route.containerless) === UNSUPPORTED ? UNSUPPORTED : 403
      it(`${label(route)} refuses another user's (${String(want)})`, async () => {
        const res = await requestRoute(app(), route, asTeammate())
        expect(res.status, await res.text()).toBe(want)
      })
    }

    it('answers another user\'s git credential as missing', async () => {
      for (const route of ROUTE_MATRIX.filter((r) => r.request?.includes(ID.credential))) {
        const res = await requestRoute(app(), route, asTeammate())
        expect(res.status, label(route)).toBe(404)
      }
    })

    it('admits a non-owner to every reader route', async () => {
      for (const route of ROUTE_MATRIX.filter((r) => r.access === 'reader')) {
        const res = await requestRoute(app(), route, asTeammate())
        expect([401, 403], `${label(route)} → ${String(res.status)}`).not.toContain(res.status)
      }
    })
  })
}

/** A delegate of the fixtures' owner, as `callingWorkspace` builds one,
 *  scoped to `projectId` when given. */
function ownersDelegate(projectId?: string): Delegate {
  return {
    kind: 'delegate',
    userId: BUILT_IN_USER_ID,
    login: null,
    // The fixtures' workspace itself, whose own repo token it may ask for.
    via: { kind: 'workspace', id: ID.workspace, label: `workspace ${ID.workspace.slice(0, 8)}` },
    ...(projectId !== undefined ? { projectId } : {}),
    ceiling: 'bypass',
  }
}

/**
 * Every route as a delegate of the owner of everything `ID` names, through
 * `delegateApp` (`seedOwnedFixtures`). With no project of its own it is
 * refused every `owner`, `admin` and caller-scoped route with 403 (or the
 * substrate's 501), and admitted to every other `reader` and `delegate`
 * route. Scoped to another project, it is refused every `reader` and
 * `delegate` route, which is what catches a read that names its project
 * some way the gate does not see; `/whoami` names no project and answers
 * it.
 */
function describeDelegate(kind: DriverKind): void {
  describe(`every route as the owner's delegate, ${kind}`, () => {
    const app = (delegate: Delegate): ReturnType<typeof delegateApp> =>
      delegateApp(() => Promise.resolve(delegate), { buildId: 'matrix' })
    const unsupported = (route: RouteCase): boolean => (kind === 'k8s' ? route.k8s : route.containerless) === UNSUPPORTED

    for (const route of ROUTE_MATRIX.filter((r) => r.access === 'owner' || r.access === 'admin' || r.callerScoped)) {
      const want = unsupported(route) && !route.callerScoped ? UNSUPPORTED : 403
      it(`${label(route)} refuses it (${String(want)})`, async () => {
        const res = await requestRoute(app(ownersDelegate()), route)
        expect(res.status, await res.text()).toBe(want)
      })
    }

    // A workspace it cannot find in its own project is not found, whether
    // or not another project has it, so it learns nothing of the others.
    it('refuses one scoped to another project every reader and delegate route', async () => {
      const elsewhere = ownersDelegate('0f1e2d3c-4b5a-4968-8776-655443322110')
      for (const route of ROUTE_MATRIX.filter((r) => (r.access === 'delegate' || r.access === 'reader') && r.path !== '/api/whoami')) {
        const res = await requestRoute(app(elsewhere), route)
        const refusal = route.path.startsWith('/api/workspace/:id') ? 404 : 403
        expect(unsupported(route) ? [refusal, UNSUPPORTED] : [refusal], `${label(route)} → ${String(res.status)}`).toContain(res.status)
      }
      expect((await requestRoute(app(elsewhere), ROUTE_MATRIX.find((r) => r.path === '/api/whoami')!)).status).toBe(200)
    })

    it('answers a request it resolves no delegate for with 401 and a Bearer challenge', async () => {
      const res = await delegateApp(() => Promise.resolve(undefined), { buildId: 'matrix' }).request('/api/health')
      expect(res.status).toBe(401)
      expect(res.headers.get('www-authenticate')).toBe('Bearer')
    })

    // Last, since what it admits really runs (a queued entry is discarded).
    it('admits it to every delegate route and every reader route not caller-scoped', async () => {
      for (const route of ROUTE_MATRIX.filter((r) => (r.access === 'delegate' || r.access === 'reader') && !r.callerScoped)) {
        const res = await requestRoute(app(ownersDelegate()), route)
        expect([401, 403], `${label(route)} → ${String(res.status)}`).not.toContain(res.status)
      }
    })
  })
}

/**
 * Every route against a server on `kind`'s driver: each answers as its
 * column says, and each refusal of a feature this substrate lacks says why,
 * since a client that renders per driver never asks, so whoever sees one is
 * a human. Under k8s with no cluster up, a route that reaches the substrate
 * answers RUNTIME_UNAVAILABLE, which is why several rows allow 503 beside
 * 404. Then the non-owner checks.
 */
export function defineRouteSuite(kind: DriverKind): void {
  const app = (): ReturnType<typeof buildApp> => buildApp({ buildId: 'matrix' })

  describe(`every route, ${kind}`, () => {
    it('the matrix names every route the server registers', () => {
      assertMatrixCoversEveryRoute()
    })

    it(`runs against the ${kind} driver`, () => {
      expect(workspaceDriver().kind).toBe(kind)
    })

    for (const route of ROUTE_MATRIX) {
      it(`${label(route)} answers as the matrix says`, async () => {
        const res = await requestRoute(app(), route)
        expect(expectedFor(route, kind), `${label(route)} → ${String(res.status)}`).toContain(res.status)
        if (res.status !== UNSUPPORTED) return
        const body = await res.json() as { error?: { code?: string; message?: string } }
        expect(body.error?.code).toBe('NOT_SUPPORTED')
        expect(body.error?.message).toMatch(/This server /)
      })
    }
  })

  // One server holding the built-in user's project for both (the build
  // feed's ids run on across a process, so it is seeded once).
  describe(`every route against another user's project, ${kind}`, () => {
    let tmpDir: string
    beforeAll(async () => {
      await closeDb()
      tmpDir = await createTempDataDir()
      await seedOwnedFixtures()
    })
    afterAll(async () => {
      clearAllProvisioningForTests()
      await closeDb()
      await cleanupTempDir(tmpDir)
    })

    describeNonOwner(kind)
    describeDelegate(kind)
  })
}
