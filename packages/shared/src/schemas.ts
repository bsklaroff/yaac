/**
 * The zod schemas behind the wire and stored types in `./types`, which
 * exports their inferred types. Apart from them so the webapp, which needs
 * only types and constants, carries no zod.
 */
import { z } from 'zod'
import {
  AGENT_MODES, AGENT_OPTION_NAMES, AGENT_TOOLS, EFFORT_RE, MAX_DEPLOY_TIMEOUT_MINUTES, MAX_PROJECT_REPOS,
  MODEL_RE, PERMISSION_MODES, PROMPT_TOO_LONG, promptFits,
  type AgentOption,
} from './types'
import {
  CUSTOM_PROVIDER, ENDPOINT_EFFORTS, parseOmpProvider, parseOpencodeProvider, parsePiProvider,
} from '#tool-providers'

export const effortSchema = z.string().regex(EFFORT_RE).max(32)

/**
 * An agent conversation id from outside the server, checked before it is
 * joined into a path (`acp/<ws>/<id>.jsonl`) or a launch command
 * (`--resume <id>`). It must start with a letter or digit so it can't be read
 * as a flag. Fits UUIDs (claude, codex, pi) and opencode's `ses_…` ids.
 */
export const conversationIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/)

export const agentOptionsSchema = z.partialRecord(z.enum(AGENT_OPTION_NAMES as [AgentOption, ...AgentOption[]]), z.boolean())

/**
 * Claude Code's native OAuth bundle, under the "claudeAiOauth" key in both
 * Claude's `.credentials.json` and yaac's host-side copy. `refreshToken` and
 * `expiresAt` may be empty when `saveToolAuth` got a bare access token; the
 * proxy refreshes on first use.
 */
export const claudeOAuthBundleSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string(),
  /** Unix epoch in milliseconds. */
  expiresAt: z.number(),
  scopes: z.array(z.string()),
  subscriptionType: z.string().optional(),
})

/**
 * Codex's "Sign in with ChatGPT" OAuth bundle, under the "codexOauth" key in
 * yaac's `codex.json`. Holds the parts of Codex's `auth.json` the proxy needs
 * to swap placeholders and refresh.
 */
export const codexOAuthBundleSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  /** Full signed JWT; an identity assertion, not a bearer credential, so it
   *  goes into the container's auth.json unmodified. */
  idTokenRawJwt: z.string().min(1),
  /** Unix epoch ms from the access token's `exp`, else now + 28d (Codex's
   *  proactive-refresh window). */
  expiresAt: z.number(),
  /** ISO timestamp matching Codex's `last_refresh`. */
  lastRefresh: z.string(),
  /** `tokens.account_id` from Codex's auth.json (not the id_token's
   *  `chatgpt_account_id` claim). Codex sends it as the `ChatGPT-Account-Id`
   *  header, so it reaches the container unchanged. */
  accountId: z.string().optional(),
})

/** A stored or submitted api key; the shape every tool accepts. */
const apiKeyCredentialSchema = z.object({
  kind: z.literal('api-key'),
  apiKey: z.string().min(1),
})

const savedAt = z.string()

/**
 * Shape of a user's stored claude sign-in (the server's `tool_credentials`):
 * OAuth with a full bundle, or a single sk-ant-api03-… API key.
 */
export const claudeCredentialsFileSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('oauth'), savedAt, claudeAiOauth: claudeOAuthBundleSchema }),
  apiKeyCredentialSchema.extend({ savedAt }),
])

/**
 * Shape of a user's stored codex sign-in (the server's `tool_credentials`):
 * OAuth with a full bundle, or an API key.
 */
export const codexCredentialsFileSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('oauth'), savedAt, codexOauth: codexOAuthBundleSchema }),
  apiKeyCredentialSchema.extend({ savedAt }),
])

/** An http(s) URL, as a custom endpoint's base URL. */
const endpointUrlSchema = z.string().trim().max(2000).refine((v) => {
  try {
    return ['http:', 'https:'].includes(new URL(v).protocol)
  } catch {
    return false
  }
}, 'the endpoint must be an http(s) URL')

const endpointEffortSchema = z.enum(ENDPOINT_EFFORTS)

/** One model of a custom endpoint (`EndpointModel`), as stored and sent. */
export const endpointModelSchema = z.object({
  // Each id launches as `custom/<id>`, so it must pass the create form's
  // model check, which also keeps it shell-safe.
  id: z.string().trim().regex(MODEL_RE, 'a model id is letters, digits and . _ : / -, starting with a letter or digit')
    .max(100 - `${CUSTOM_PROVIDER}/`.length),
  name: z.string().trim().min(1).max(200).optional(),
  efforts: z.object({
    levels: z.array(endpointEffortSchema).min(1, 'list at least one level')
      .refine((l) => new Set(l).size === l.length, 'a level is listed twice'),
    default: endpointEffortSchema,
  }).strict().refine((e) => e.levels.includes(e.default), { message: 'the default is not one of the levels', path: ['default'] })
    .optional(),
}).strict()

/** A custom endpoint's model list: at least one, ids unique. */
export const endpointModelsSchema = z.array(endpointModelSchema)
  .min(1, 'list at least one model the endpoint serves')
  .superRefine((models, ctx) => {
    const seen = new Set<string>()
    models.forEach((m, i) => {
      if (seen.has(m.id)) ctx.addIssue({ code: 'custom', message: `"${m.id}" is listed twice`, path: [i, 'id'] })
      seen.add(m.id)
    })
  })

/** The `POST /auth/endpoints` body. `apiKey` may be omitted for an
 *  endpoint that takes none. */
export const customEndpointCreateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  baseUrl: endpointUrlSchema,
  apiKey: z.string().trim().max(4000).optional(),
  models: endpointModelsSchema,
})

/** The `PATCH /auth/endpoints/:id` body: what changes. An omitted `apiKey`
 *  keeps the stored one and `''` removes it. */
export const customEndpointPatchSchema = customEndpointCreateSchema.partial()

/** The `POST /auth/endpoints/discover` body: a URL and key to try, or a
 *  stored endpoint whose URL and key to use. */
export const endpointDiscoverSchema = z.union([
  z.object({ endpointId: z.string().uuid() }).strict(),
  z.object({ baseUrl: endpointUrlSchema, apiKey: z.string().trim().max(4000).optional() }).strict(),
])

/**
 * A custom sign-in's endpoint inside its credential file: filled in from
 * the endpoint for the runtime, which needs only where to send the key, and
 * written whole (with model ids) by servers that kept the endpoint on the
 * credential (docs/legacy-compat-shims.md).
 */
const embeddedEndpointSchema = z.object({
  baseUrl: endpointUrlSchema,
  models: z.array(z.string()).optional(),
})

/**
 * Shape of a user's stored opencode, pi or omp sign-in (the server's
 * `tool_credentials`): an api key for one provider in the tool's registry
 * (`tool-providers.ts`). `provider` picks the env var and the host the proxy
 * swaps the key on; a sign-in whose provider is missing or unknown fails to
 * parse rather than defaulting, which could send the key to the wrong
 * vendor. The `custom` provider names one of the user's custom endpoints,
 * which holds the URL and key, so its own key is empty.
 */
function apiKeyToolCredentialsFileSchema<P extends string>(parse: (v: string | undefined) => P | undefined) {
  return z.object({
    kind: z.literal('api-key'),
    apiKey: z.string(),
    savedAt,
    provider: z.custom<P>(
      (v) => typeof v === 'string' && parse(v) !== undefined,
      'provider is missing or not in this build\'s registry',
    ),
    endpointId: z.string().uuid().optional(),
    endpoint: embeddedEndpointSchema.optional(),
  })
    .refine(
      (c) => (c.provider === CUSTOM_PROVIDER) === (c.endpointId !== undefined || c.endpoint !== undefined),
      'only the custom provider has an endpoint, and it needs one',
    )
    .refine((c) => c.apiKey !== '' || c.provider === CUSTOM_PROVIDER, 'an api key is required')
}

export const opencodeCredentialsFileSchema = apiKeyToolCredentialsFileSchema(parseOpencodeProvider)

export const piCredentialsFileSchema = apiKeyToolCredentialsFileSchema(parsePiProvider)

export const ompCredentialsFileSchema = apiKeyToolCredentialsFileSchema(parseOmpProvider)

/**
 * The `PUT /auth/:tool` body. The server checks it against the named tool:
 * an OAuth bundle must be that tool's, an api-key tool needs a provider
 * from its registry, rejected rather than defaulted when missing or unknown,
 * and only its `custom` provider takes an `endpointId` (one of the caller's
 * custom endpoints) in place of a key.
 */
export const toolAuthPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('api-key'),
    apiKey: z.string(),
    provider: z.string().optional(),
    endpointId: z.string().uuid().optional(),
  }),
  z.object({
    kind: z.literal('oauth'),
    bundle: z.union([claudeOAuthBundleSchema, codexOAuthBundleSchema]),
  }),
])

export const repoStartSchema = z.object({
  repo: z.string().min(1).max(255),
  branch: z.string().min(1).max(255).optional(),
  commit: z.string().min(1).max(64).optional(),
})

/**
 * What a create starts with, as every create-shaped request takes it: the
 * repos (absent takes the ones the project last included, `[]` none),
 * whether a lone repo sits in a folder of its own rather than at the
 * workspace root, and where the agent starts (`.` for the workspace root,
 * else a selected repo). `branch` and `commit` are shorthand for the
 * start of a selection of exactly one repo.
 */
export const repoSelectionShape = {
  repos: z.array(repoStartSchema).max(MAX_PROJECT_REPOS).optional(),
  nested: z.boolean().optional(),
  cwd: z.string().min(1).max(255).optional(),
  branch: z.string().min(1).max(255).optional(),
  commit: z.string().min(1).max(64).optional(),
}

/** A prompt as a write takes it (`promptFits`). */
export const promptText = z.string().refine(promptFits, PROMPT_TOO_LONG)

/**
 * A timeout in whole minutes (docs/routines.md "Timeouts"), up to a year.
 * The server acts on its minute resync, so nothing finer is offered.
 */
export const timeoutMinutesSchema = z.number().int().min(1).max(525_600)

/**
 * A site deploy's timeout in whole minutes, up to a day: a deploy holds its
 * site until it ends (docs/public-sites.md "Deploys").
 */
export const deployTimeoutMinutesSchema = z.number().int().min(1).max(MAX_DEPLOY_TIMEOUT_MINUTES)

/**
 * A queued workspace's settings as a queue write takes them. A present field
 * overrides what would otherwise be resolved at launch; blank `title` leaves
 * the workspace to be auto-titled.
 */
export const queuedWorkspaceSettingsSchema = z.object({
  prompt: promptText.min(1),
  ...repoSelectionShape,
  /** The step graph to start with, checked by the server; null for none
   *  (docs/workspace-steps.md). */
  steps: z.unknown().optional(),
  /** A named workflow to start with in place of `steps`, followed until it
   *  launches (docs/workflows.md). */
  workflow: z.string().min(1).max(200).optional(),
  /** Run `steps` untouched, with no prompt or session. */
  nonInteractive: z.boolean().optional(),
  tool: z.enum(AGENT_TOOLS).optional(),
  model: z.string().regex(MODEL_RE).max(100).optional(),
  mode: z.enum(AGENT_MODES).optional(),
  permissionMode: z.enum(PERMISSION_MODES).optional(),
  effort: effortSchema.optional(),
  /** Options the tool lacks are refused. Unnamed ones resolve as a create's. */
  agentOptions: agentOptionsSchema.optional(),
  /** The image to launch, or `STOCK_IMAGE_ID`; absent is the project's
   *  default at launch (docs/image-builds.md). */
  imageId: z.uuid().optional(),
  title: z.string().max(500).optional(),
  /** Minutes until the server stops the workspace. */
  timeout: timeoutMinutesSchema.optional(),
})

/**
 * A routine as a create or update takes it (docs/routines.md). Settings
 * left out resolve as a scheduled workspace's do. An absent `group` on a
 * create files runs under a group named after the routine; null is the
 * default list. A null `timeout` stops each run at the next tick.
 */
export const routineSettingsSchema = z.object({
  name: z.string().trim().min(1).max(200),
  cron: z.string().trim().min(1).max(100),
  /** IANA zone the cron is read in; absent is the user's. */
  timeZone: z.string().min(1).max(64).optional(),
  /** Absent only for a non-interactive routine. */
  prompt: promptText.min(1).optional(),
  ...repoSelectionShape,
  /** A named workflow each run starts with (docs/workflows.md); null on an
   *  edit runs the project's init steps instead. */
  workflow: z.string().min(1).max(200).nullable().optional(),
  nonInteractive: z.boolean().optional(),
  tool: z.enum(AGENT_TOOLS).optional(),
  model: z.string().regex(MODEL_RE).max(100).optional(),
  mode: z.enum(AGENT_MODES).optional(),
  permissionMode: z.enum(PERMISSION_MODES).optional(),
  effort: effortSchema.optional(),
  /** Options the tool lacks are refused. Unnamed ones resolve as a create's. */
  agentOptions: agentOptionsSchema.optional(),
  /** The image each run launches, or `STOCK_IMAGE_ID`; absent or null is
   *  the project's default at each launch. */
  imageId: z.uuid().nullable().optional(),
  group: z.string().min(1).max(500).nullable().optional(),
  timeout: timeoutMinutesSchema.nullable().optional(),
})

/**
 * The new-workspace pane's fields as a draft keeps them
 * (docs/draft-workspaces.md). `model`, and `repos` (each row's repo, by id
 * or folder, with its branch), `nested` and `cwd`, are absent if the pane
 * hadn't resolved them; `startAfter` is the parent workspace or queued entry
 * id, absent for "Now"; `title` is absent if left blank.
 */
export const draftWorkspaceSettingsSchema = queuedWorkspaceSettingsSchema.omit({ branch: true, commit: true, steps: true, nonInteractive: true }).extend({
  tool: z.enum(AGENT_TOOLS),
  mode: z.enum(AGENT_MODES),
  permissionMode: z.enum(PERMISSION_MODES),
  startAfter: z.string().min(1).optional(),
  groupId: z.string().min(1).optional(),
  /** An `At a time…` Start, as an ISO instant. */
  startAt: z.iso.datetime({ offset: true }).optional(),
  /** An `On a schedule…` Start: the routine's cron and zone, checked only
   *  when a routine is created from the draft. */
  cron: z.string().min(1).max(100).optional(),
  timeZone: z.string().min(1).max(64).optional(),
  /** A running workspace to open the agent in rather than create one
   *  (docs/sessions.md), and the checkout path it starts in, '' for the
   *  workspace root. Not a live reference: a target no longer running
   *  reopens as a new workspace. */
  inWorkspace: z.string().min(1).optional(),
  sessionCwd: z.string().max(255).optional(),
})
