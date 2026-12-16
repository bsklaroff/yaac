import { Command, Argument, Option, type Help } from 'commander'
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- the repo-root package.json is the published @bsklaroff/yaac manifest and the single source of truth for the CLI version (inlined by tsup at build time).
import pkg from '../../../package.json' with { type: 'json' }
import { exitOnApiError } from '@yaac/shared/server-api'
import { AGENT_MODES, DEFAULT_IMAGE_CACHE_DAYS, PERMISSION_MODES } from '@yaac/shared/types'
import { projectAdd } from '#commands/project-add'
import { userList, userRole } from '#commands/user'
import { tokenBind, tokenCreate, tokenDelete, tokenList, type TokenBindOptions, type TokenCreateOptions } from '#commands/token'
import { projectList } from '#commands/project-list'
import { projectCreate } from '#commands/project-create'
import { projectClone } from '#commands/project-clone'
import { projectMove } from '#commands/project-move'
import {
  projectRepoAdd,
  projectRepoGhToken,
  projectRepoList,
  projectRepoReadOnly,
  projectRepoRemove,
  projectRepoRename,
  type ProjectRepoAddOptions,
} from '#commands/project-repo'
import { repoDelete, repoList, repoReadOnly, repoShare, repoUnshare, repoUpstream } from '#commands/repo'
import { groupCreate, groupDelete, groupList, groupMove, groupSetLimit } from '#commands/group'
import { AGENT_OPTION_HELP, agentOptionArg, workspaceCreate } from '#commands/workspace-create'
import { scopeToUser } from '#commands/api'
import {
  imageBuild,
  imageBuilds,
  imageCreate,
  imageDefault,
  imageEdit,
  imageList,
  imageLogs,
  imageRestore,
  imageRevisions,
  imageRm,
  imageShow,
  imageUserBuilds,
  imageUserEdit,
  projectImage,
  userImage,
  type ImageContentOptions,
} from '#commands/image'
import { selectionOptions } from '#commands/repo-selection'
import { workspaceList } from '#commands/workspace-list'
import { workspaceRename } from '#commands/workspace-rename'
import { workspaceSend } from '#commands/workspace-send'
import { workspaceStop } from '#commands/workspace-stop'
import { workspaceDelete } from '#commands/workspace-delete'
import { workspaceRunQueued } from '#commands/workspace-run-queued'
import { workspaceRerun, workspaceRestart } from '#commands/workspace-restart'
import { stepAdd, stepCancel, stepRerun, type StepAddOptions } from '#commands/workspace-steps'
import { workspaceLogs } from '#commands/workspace-logs'
import { volumeCreate, volumeDelete, volumeList, volumeResize } from '#commands/volume'
import { siteCreate, siteDelete, siteDeploy, siteEdit, siteList, sitePublish, siteShow, siteStart, siteStop, siteUnpublish } from '#commands/site'
import { workflowCreate, workflowDelete, workflowEdit, workflowList, workflowShow } from '#commands/workflow'
import { workspaceTimeout } from '#commands/workspace-timeout'
import { routineCreate, routineDelete, routineEdit, routineList, routinePause, routineResume, routineRun, type RoutineOptions } from '#commands/routine'
import { workspaceAttach } from '#commands/workspace-attach'
import { forward } from '#commands/forward'
import { workspaceConversations } from '#commands/workspace-conversations'
import { authUpdate } from '#commands/auth-update'
import { authClear } from '#commands/auth-clear'
import { authList } from '#commands/auth-list'
import { configBuildConcurrency, configImageCacheDays } from '#commands/config-image-builds'
import { configIcon } from '#commands/config-icon'
import { configCacheVolumes, configNpmCache, configPortForwards } from '#commands/config-launch-settings'
import { configShow } from '#commands/config-show'
import { configGitIdentity } from '#commands/config-git-identity'
import { feedback } from '#commands/feedback'
import { configWorkspaceAutoDelete } from '#commands/config-workspace-auto-delete'
import { configWebhook } from '#commands/config-webhook'
import { configScratchDirs } from '#commands/config-scratch-dirs'
import { configInitWorkflows } from '#commands/config-init-workflows'
import { configEnv } from '#commands/config-env'
import { configEgressAllowlist } from '#commands/config-egress-allowlist'
import { configKeptIgnoredPaths } from '#commands/config-kept-ignored-paths'
import { configDefaultBranch } from '#commands/config-default-branch'
import { configDefaultBranchGuard } from '#commands/config-default-branch-guard'
import { configUpstreamRebase } from '#commands/config-upstream-rebase'
import { configGitCredential } from '#commands/config-git-credential'
import { configTimeZone } from '#commands/config-time-zone'
import { authFake } from '#commands/auth-fake'
import { authEndpointAdd, authEndpointEdit, authEndpointModels, authEndpointRefresh, authEndpointRemove } from '#commands/auth-endpoint'
import { remoteAdd, remoteConnect, remoteDisconnect, remoteList, remoteRemove } from '#commands/remote'
import {
  clusterStatus,
  serverLogs,
  serverRestart,
  serverStart,
  serverStatus,
  serverStop,
  type ServerAccessOptions,
  type ServerLogsOptions,
} from '#commands/server-lifecycle'
import { DEFAULT_SERVER_PORT } from '@yaac/shared/server-port'
import { FAKE_AUTH_KINDS } from '@yaac/shared/types'
import { clusterDataDir } from '@yaac/shared/install-record'
import { useInstallDataDir } from '@yaac/shared/paths'
import type { ClusterInstallArgs } from '@yaac/server/drivers/k8s/install'
import { ensureRootfulPodmanHost } from '@yaac/server/drivers/k8s/install/podman'
/* eslint-disable no-restricted-syntax -- The repo bans dynamic import, but
   here every `import()` defers a costly module graph. See the note below. */

// `#commands/cluster`, `#commands/host-check` and `@yaac/server/main/*` are
// imported inside the actions that need them: each loads the server or
// `@kubernetes/client-node` (about 2s), which most commands never use.
// Every static import here slows down every invocation, so only type
// imports may name the server, and the import-free podman module.
// `scripts/check-cli-externals.ts` fails the build if one reaches the
// kubernetes client.

// On Linux, point every command at the rootful podman engine through
// CONTAINER_HOST. kind inherits it, and so do a host server's workspaces,
// whose hand-run podman and kind then use the engine the cluster runs on.
// No-op on macOS.
ensureRootfulPodmanHost()

/** commander's accumulator for a repeatable option. */
function collect(value: string, previous: string[]): string[] {
  return [...previous, value]
}

/**
 * Help output with each subcommand's options nested under it. Set on the
 * root program, so every command inherits it.
 */
function nestedHelp(cmd: Command, helper: Help): string {
  const termWidth = helper.padWidth(cmd, helper)
  const output: string[] = []

  output.push(`Usage: ${helper.commandUsage(cmd)}`, '')

  const desc = helper.commandDescription(cmd)
  if (desc) output.push(desc, '')

  const args = helper.visibleArguments(cmd)
  if (args.length) {
    output.push('Arguments:')
    for (const arg of args)
      output.push(helper.formatItem(helper.argumentTerm(arg), termWidth, helper.argumentDescription(arg), helper))
    output.push('')
  }

  const opts = helper.visibleOptions(cmd)
  if (opts.length) {
    output.push('Options:')
    for (const opt of opts)
      output.push(helper.formatItem(helper.optionTerm(opt), termWidth, helper.optionDescription(opt), helper))
    output.push('')
  }

  const cmds = helper.visibleCommands(cmd)
  if (cmds.length) {
    output.push('Commands:')
    for (const sub of cmds) {
      output.push(helper.formatItem(helper.subcommandTerm(sub), termWidth, helper.subcommandDescription(sub), helper))
      for (const opt of sub.options.filter((o) => !o.hidden))
        output.push(helper.formatItem('  ' + helper.optionTerm(opt), termWidth, helper.optionDescription(opt), helper))
    }
    output.push('')
  }

  return output.join('\n')
}

const program = new Command()
  .name('yaac')
  .description('Agent sandbox manager')
  .version(pkg.version)
  .configureHelp({ formatHelp: nestedHelp })
  .option('--user <user>', 'Act on this user\'s projects (login, name or id) rather than your own: project names and id prefixes, and the project, workspace and group listings, then mean theirs')
  .hook('preAction', () => scopeToUser(program.opts<{ user?: string }>().user))

const TAILNET_HELP = 'Serve tailnet users through `tailscale serve` at this MagicDNS name (e.g. srv.<tailnet>.ts.net) instead of only this machine. The install records the mode, and every later start must name it again'
const ADMIN_HELP = 'With --tailnet: make exactly these tailnet logins (repeat the flag for several) the install\'s admins, who alone publish sites and set roles. A fresh install needs at least one; switching a local install to tailnet takes exactly one, who gets its projects and settings. Asks before revoking anyone else\'s'

const TOKEN_LISTEN_HELP = 'Also serve the API over HTTPS at this one IP address and port, to programs holding a token (`yaac token create`) and nothing else. Given on every start; the start generates the certificate and prints its key fingerprint'

const server = program
  .command('server')
  .description('Manage the host yaac server, which runs workspaces as processes on this machine (a cluster\'s server is `yaac cluster`\'s)')

server
  .command('run')
  .description('Run the server in the foreground (used internally by `start`)')
  .option('-p, --port <port>', `Preferred port on 127.0.0.1 (default: ${DEFAULT_SERVER_PORT}; increments if in use)`, (v) => Number.parseInt(v, 10))
  .action(async (options: { port?: number }) => {
    const { runServer } = await import('@yaac/server/main/server-run')
    await runServer({ port: options.port })
  })

server
  .command('start')
  .description('Start the server in the background')
  .option('--tailnet <host>', TAILNET_HELP)
  .option('--admin <login>', ADMIN_HELP, collect, [])
  .option('-y, --yes', 'Revoke admin from logins --admin leaves out without asking')
  .option('--token-listen <addr:port>', TOKEN_LISTEN_HELP)
  .action((options: ServerAccessOptions) => serverStart(options))

server
  .command('stop')
  .description('Stop the running server')
  .action(() => serverStop())

server
  .command('restart')
  .description('Restart the server (stop, then start)')
  .option('--tailnet <host>', TAILNET_HELP)
  .option('--admin <login>', ADMIN_HELP, collect, [])
  .option('-y, --yes', 'Revoke admin from logins --admin leaves out without asking')
  .option('--token-listen <addr:port>', TOKEN_LISTEN_HELP)
  .action((options: ServerAccessOptions) => serverRestart(options))

server
  .command('status')
  .description('Show whether the server is running, refused to start, or runs another build')
  .option('--json', 'Print the status as JSON (what the desktop app reads)')
  .action(serverStatus)

server
  .command('logs')
  .description('Print the server log (~/.yaac-server/server-local/server.log)')
  .option('-f, --follow', 'Keep printing new lines as they are appended')
  .option('-n, --lines <n>', 'Print only the last N lines', (v) => Number.parseInt(v, 10))
  .action((options: ServerLogsOptions) => serverLogs(options))

// Every `yaac cluster` command acts on the cluster install's data dir
// (`clusterDataDir`), while clients keep the shared `server.json`.
const cluster = program
  .command('cluster')
  .description('Manage the kubernetes cluster yaac runs workspaces on, and its server (data dir ~/.yaac-cluster)')
  .hook('preAction', async () => {
    useInstallDataDir(await clusterDataDir())
  })

cluster
  .command('check')
  .description('Verify cluster prerequisites (kubectl, registry, hostPath wiring)')
  .action(async () => {
    const { clusterCheck } = await import('#commands/cluster')
    await clusterCheck()
  })

cluster
  .command('install')
  .description('Converge this machine and its cluster to the installed yaac version: the kind cluster and CNI if there is none, the kind node fixups, every built-in image, and the in-cluster layers. Safe to re-run; never destructive.')
  .option('--nodes <count>', 'Number of kind nodes to create (default 1; workspaces run on the workers, so 3 is the smallest real multi-node rehearsal). Ignored when the cluster already exists')
  .option('--byo', 'Bring your own cluster: install into the cluster your kubeconfig points at instead of creating one — gated on its nodes, its Calico, the Tailscale operator and its storage classes; the server is published on the tailnet')
  .option('--rwx-storage-class <name>', 'With --byo (required): the NFS-family StorageClass the shared yaac-global claim is provisioned from')
  .option('--rwo-storage-class <name>', 'With --byo: the StorageClass the server\'s own yaac-server-local claim is provisioned from (default: the cluster\'s default class)')
  .option('--tailnet [host]', 'Publish the server on your Tailscale tailnet instead of at 127.0.0.1, at an https origin whose callers are identified by their tailnet user. With <host> (this machine\'s MagicDNS name), through this machine\'s own `tailscale serve`; without, through the Tailscale Kubernetes operator, which install sets up from TS_OAUTH_CLIENT_ID / TS_OAUTH_CLIENT_SECRET when the cluster lacks it')
  .option('--admin <login>', 'With --tailnet (or --byo): make exactly these tailnet logins (repeat the flag for several) the install\'s admins, who alone publish sites and set roles. A fresh install needs at least one; switching a local install to tailnet takes exactly one, who gets its projects and settings. Asks before revoking anyone else\'s', collect, [])
  .option('-y, --yes', 'Revoke admin from logins --admin leaves out without asking')
  .option('--site-domain <zone>', 'With --tailnet (or --byo): a DNS zone you own whose names are tailnet sites, served only to your tailnet with each caller\'s tailnet login. TS_SITE_AUTHKEY (a Tailscale auth key for a tag) joins the tunnel that serves them; the zone\'s wildcard certificate goes in the Secret yaac-site-tunnel-tailnet-tls. Both are kept for later installs; the zone is fixed once set (change it by deleting that Secret, after moving its sites)')
  .option('--server-name <host>', 'With --site-domain (given now or by an earlier install): also serve the yaac server to tailnet users at this name, one label under the site domain (e.g. yaac.apps.example.com), through the tailnet site tunnel and its certificate. Kept for later installs; the --tailnet origin keeps working beside it')
  .option('--no-server-name', 'Stop serving the yaac server at the name an earlier --server-name recorded')
  .option('--token-listen <addr:port>', 'Also serve the API over HTTPS at this one IPv4 address and port, to programs holding a token (`yaac token create`) and nothing else: on kind an address of this machine, on --byo one a node reports (its InternalIP). Prints the generated certificate\'s key fingerprint. Kept for later installs')
  .option('--no-token-listen', 'Remove the token endpoint an earlier --token-listen set up')
  // `--nodes` stays a string so the install reports what the user typed
  // rather than `NaN`. A failed finishing check exits 1.
  .action(async (options: ClusterInstallArgs) => {
    const { clusterInstall } = await import('#commands/cluster')
    await clusterInstall(options)
  })

cluster
  .command('delete')
  .description(
    'Delete the kind cluster, including the in-cluster registry and its '
    + 'images (keeps workspaces and their checkouts)',
  )
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(async (options: { yes?: boolean }) => {
    const { clusterDelete } = await import('#commands/cluster')
    await clusterDelete(options)
  })

cluster
  .command('start')
  .description('Start the cluster\'s server (scale its Deployment back up) and select it')
  .action(async () => {
    const { clusterServerVerb } = await import('#commands/cluster')
    await clusterServerVerb('start')
  })

cluster
  .command('stop')
  .description('Stop the cluster\'s server (scale its Deployment to zero; workspaces keep running)')
  .action(async () => {
    const { clusterServerVerb } = await import('#commands/cluster')
    await clusterServerVerb('stop')
  })

cluster
  .command('restart')
  .description('Restart the cluster\'s server pod on the image it runs (`cluster install` updates it)')
  .action(async () => {
    const { clusterServerVerb } = await import('#commands/cluster')
    await clusterServerVerb('restart')
  })

cluster
  .command('status')
  .description('Show whether the cluster\'s server is running, refused to start, or runs another build')
  .option('--json', 'Print the status as JSON (what the desktop app reads)')
  .action(async (options: { json?: boolean }) => {
    await clusterStatus(options)
    // Read from the cluster, so the kubernetes client is loaded for it
    // alone, and never for the JSON the desktop app polls.
    if (options.json) return
    const { clusterTokenStatus } = await import('#commands/cluster')
    await clusterTokenStatus().catch(() => undefined)
  })

cluster
  .command('logs')
  .description('Print the cluster\'s server log (read through the cluster on a --byo install)')
  .option('-f, --follow', 'Keep printing new lines as they are appended')
  .option('-n, --lines <n>', 'Print only the last N lines', (v) => Number.parseInt(v, 10))
  .action(async (options: ServerLogsOptions) => {
    const { clusterServerVerb } = await import('#commands/cluster')
    await clusterServerVerb('logs', options)
  })

const host = program
  .command('host')
  .description('Inspect the host yaac runs containerless workspaces on')

host
  .command('check')
  .description('Verify this machine can run containerless workspaces (tmux, git, and the npm that installs its pinned agents)')
  .action(async () => {
    const { hostCheck } = await import('#commands/host-check')
    await hostCheck()
  })

const user = program
  .command('user')
  .description('See the install\'s users, and set their roles')

user
  .command('list')
  .description('List the install\'s users and their roles: an admin publishes sites and sets roles, a member does neither')
  .action(userList)

user
  .command('role')
  .description('Set a user\'s role (admins only). The install\'s last admin cannot be made a member')
  .argument('<user>', 'The user: a login, name or id (see `yaac user list`)')
  .addArgument(new Argument('<role>', 'The role').choices(['admin', 'member']))
  .action(userRole)

const token = program
  .command('token')
  .description('Manage your token bindings, which let a program reach this server\'s token listener as you (see --token-listen)')

const TOKEN_EXPIRES_HELP = 'Stop working after this long (e.g. 30d, 12h); default never'
const TOKEN_MODE_HELP = 'The most permissive permission mode anything it starts or messages may run in (default: the driver\'s default mode)'

token
  .command('list')
  .description('List your tokens with their last use (another user\'s with --user, for an admin), and the listener\'s key fingerprint')
  .action(tokenList)

token
  .command('create')
  .description('Make a personal access token, printed once')
  .argument('<label>', 'A name for it, shown in logs and listings')
  .option('--expires <duration>', TOKEN_EXPIRES_HELP)
  .option('--permission-mode <mode>', TOKEN_MODE_HELP)
  .action((label: string, opts: TokenCreateOptions) => tokenCreate(label, opts))

token
  .command('bind')
  .description('Let tokens an OIDC issuer mints for one subject act as you; prints the audience they must name')
  .argument('<label>', 'A name for it, shown in logs and listings')
  .requiredOption('--issuer <url>', 'The issuer, exactly as its tokens\' `iss` names it (e.g. https://accounts.google.com)')
  .requiredOption('--subject <sub>', 'The exact `sub` its tokens must carry')
  .option('--claim <name=value>', 'A further claim its tokens must carry exactly (repeat for several); GitHub Actions needs repository_id and repository_owner_id', collect, [])
  .option('--expires <duration>', TOKEN_EXPIRES_HELP)
  .option('--permission-mode <mode>', TOKEN_MODE_HELP)
  .action((label: string, opts: TokenBindOptions) => tokenBind(label, opts))

token
  .command('delete')
  .description('Delete a token, which stops it at once (another user\'s with --user, for an admin)')
  .argument('<label>', 'The token\'s label')
  .action((label: string) => tokenDelete(label))

const REPO_HELP = 'Which of the project\'s repos, by its folder (see `yaac project repo list`); needed when it has several'
const REPO_REF_HELP = 'The repo: an id or unique id prefix (see `yaac repo list`), a remote URL, or <project>/<folder>'

const project = program
  .command('project')
  .description('Manage projects')

project
  .command('list')
  .description('List your projects (or --user\'s)')
  .action(projectList)

/** The options a remote is added with, by `project add` and `project repo
 *  add` alike (docs/repo-forks.md). */
function withRepoAddOptions(command: Command): Command {
  return command
    .option('--read-only', 'Workspaces only read the repo and never push to it; needs no credential for a public https remote')
    .option('--fork', 'Link a fork yaac hosts, which workspaces push to, with the remote as its upstream; needs no credential for a public https remote')
    .option('--upstream <upstream>', 'The repo this one is a fork of, whose history workspaces fetch as upstream/*: one of your repos (see `yaac repo list`) or a remote URL')
    .option('--upstream-credential <credential>', 'Name of the git credential that reads the --upstream remote (default: none, read anonymously)')
}

withRepoAddOptions(project
  .command('add')
  .description('Add a project around one git remote, cloned with — and assigned — the named git credential, or around one of your repos (--repo-id); a remote you already have a repo for reuses that repo and its clone. A remote the credential cannot push to is refused unless added --read-only or as a --fork')
  .argument('[remote-url]', 'Git remote URL')
  .argument('[credential]', 'Name of the git credential to clone with and assign (see `yaac auth list`); optional with --read-only or --fork')
  .option('--repo-id <id>', 'Add the project around this repo of yours, as `yaac repo list` prints it, instead of a remote'))
  .action(projectAdd)

project
  .command('create')
  .description('Create a project with one empty repo whose git remote yaac hosts')
  .argument('<name>', 'Project name')
  .option('--id <uuid>', 'Use this uuid as the project id (default: generated); it must not name any project, past or present')
  .action(projectCreate)

project
  .command('clone')
  .description('Clone a project\'s yaac-hosted repo to this machine')
  .argument('<project>', 'Project name or id')
  .argument('[dir]', 'Directory to clone into (default: the project name, or the repo\'s folder in a project with several repos)')
  .option('--repo <dir>', REPO_HELP)
  .action(projectClone)

project
  .command('move')
  .description('Move a project\'s repo between yaac and a git host, stopping every workspace holding a checkout of it (other users\' too) first. With a remote: push a yaac-hosted repo\'s every branch and tag to an empty remote and use it from then on; its shares end, each user it was shared with gets a repo of their own, and yaac keeps its copy, read-only, until removed in Settings. With --hosted: move a repo on a git host onto yaac, which makes the remote its upstream. With --upstream: move a fork back onto its upstream once its credential can push there. Asks for confirmation')
  .argument('<project>', 'Project name or id')
  .argument('[remote-url]', 'Git remote URL to push to: an empty repository, e.g. a new GitHub one with no README')
  .argument('[credential]', 'Name of the git credential that can push there, assigned to the repo (see `yaac auth list`)')
  .option('--repo <dir>', REPO_HELP)
  .option('--hosted', 'Move the repo from its git host onto yaac; the remote it leaves becomes its upstream')
  .option('--upstream', 'Move a fork back onto its upstream, pushing the branches chosen with --push, --push-all and --leave-rest')
  .option('--push <branch>', 'With --upstream: push this branch of the fork, or `<branch>=<name>` to push it as another name (repeatable)', (value: string, all: string[] = []) => [...all, value])
  .option('--push-all', 'With --upstream: push every branch that can be pushed')
  .option('--leave-rest', 'With --upstream: leave every branch not pushed behind, where the fork was')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(projectMove)

const projectRepo = project
  .command('repo')
  .description('Manage the git repos a project links; each workspace starts with some of them (see `yaac workspace create --repo`)')

withRepoAddOptions(projectRepo
  .command('add')
  .description('Link a repo into a project: a git remote cloned with the named credential (reusing the repo you already have for that remote), a repo of yours or one shared with you (--repo-id), or a new empty repo yaac hosts (--hosted)')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[remote-url]', 'Git remote URL')
  .argument('[credential]', 'Name of the git credential to clone with and assign (see `yaac auth list`); optional with --read-only or --fork')
  .option('--repo-id <id>', 'Link this repo, as `yaac repo list` prints it, instead of a remote')
  .option('--hosted', 'Link a new, empty repo yaac hosts instead of a remote')
  .option('--dir <name>', 'The folder its checkout takes in a workspace with several repos: letters, digits, ".", "_" and "-" (default: the repo\'s name)'))
  .action((project: string, remoteUrl: string | undefined, credential: string | undefined, opts: ProjectRepoAddOptions) =>
    projectRepoAdd(project, remoteUrl, credential, opts))

projectRepo
  .command('remove')
  .description('Unlink a repo from a project. The repo stays among its owner\'s (`yaac repo list`), and workspaces keep their checkouts of it')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<repo>', 'The repo\'s folder in the project, or its id')
  .action(projectRepoRemove)

projectRepo
  .command('list')
  .description('List a project\'s repos: each one\'s folder, credential and remote')
  .argument('<project>', 'Project name, id, or id prefix')
  .action(projectRepoList)

projectRepo
  .command('rename')
  .description('Change the folder a repo\'s checkout takes in workspaces created from now on; existing workspaces keep theirs')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<repo>', 'The repo\'s folder in the project, or its id')
  .argument('<dir>', 'The new folder name')
  .action(projectRepoRename)

projectRepo
  .command('read-only')
  .description('Show or set whether a project\'s workspaces may only read a repo: on, the egress proxy refuses their pushes and LFS uploads to it, and its token is never GH_TOKEN (k8s servers only)')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<repo>', 'The repo\'s folder in the project, or its id')
  .addArgument(new Argument('[on|off]').choices(['on', 'off']))
  .action(projectRepoReadOnly)

projectRepo
  .command('gh-token')
  .description('Show or set whether an https GitHub repo\'s token may be the GH_TOKEN of a project\'s workspaces, which reaches whatever the token can at GitHub, not only this repo (k8s servers only)')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<repo>', 'The repo\'s folder in the project, or its id')
  .addArgument(new Argument('[on|off]').choices(['on', 'off']))
  .action(projectRepoGhToken)

const repo = program
  .command('repo')
  .description('Manage your git repos, whatever projects link them: one remote each, with its credential and its clone on the server')

repo
  .command('list')
  .description('List your repos (or --user\'s) and those shared with you: each one\'s remote, credential, the projects linking it and whom it is shared with. Repos no project links come first; a deleted one stays listed while workspaces hold checkouts of it')
  .action(repoList)

repo
  .command('read-only')
  .description('Show or set whether a repo is read-only: on, no workspace in any project pushes to it (their checkouts\' push URL is not a repository, and the egress proxy refuses pushes)')
  .argument('<repo>', REPO_REF_HELP)
  .addArgument(new Argument('[on|off]').choices(['on', 'off']))
  .action(repoReadOnly)

repo
  .command('upstream')
  .description('Show or set the repo a repo is a fork of: its history is fetched into the fork\'s clone and reaches workspaces as upstream/*, a remote they can only fetch')
  .argument('<repo>', REPO_REF_HELP)
  .argument('[upstream]', 'One of your repos (an id, prefix, URL or <project>/<folder>), or a remote URL, recorded without a clone')
  .argument('[credential]', 'Name of the git credential that reads the upstream remote (default: none, read anonymously)')
  .option('--none', 'Remove the upstream')
  .action(repoUpstream)

repo
  .command('share')
  .description('Share a repo yaac hosts with another user, who can then link it into their own projects and push to it')
  .argument('<repo>', REPO_REF_HELP)
  .argument('<user>', 'The user: a login, name or id (see `yaac user list`)')
  .action(repoShare)

repo
  .command('unshare')
  .description('End a user\'s share of a repo, stopping their running workspaces that hold a checkout of it; their projects keep the link, which works again if the repo is shared again')
  .argument('<repo>', REPO_REF_HELP)
  .argument('<user>', 'The user: a login, name or id (see `yaac user list`)')
  .action(repoUnshare)

repo
  .command('delete')
  .description('Delete a repo: unlink it from every project (other users\' too), end its shares and, for a repo yaac hosts, delete the repository itself. No workspace is deleted; while any holds a checkout of it, its clone stays on the server and the command lists them')
  .argument('<repo>', REPO_REF_HELP)
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(repoDelete)

const group = program
  .command('group')
  .description('Manage the named groups a project\'s workspaces are filed under in the sidebar')

group
  .command('create')
  .description('Create an empty group (pinned, so it stays listed until it has workspaces)')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Group name')
  .action(groupCreate)

group
  .command('list')
  .description('List your projects\' (or --user\'s) workspace groups, how many running workspaces each holds, and its workspace limit')
  .argument('[project]', 'Filter by project name, id, or id prefix')
  .action(groupList)

group
  .command('move')
  .description('File a workspace under a group, creating the group if needed')
  .argument('<workspace-id>', 'Workspace ID (or its unique prefix)')
  // Optional rather than a `--none` sentinel: commander eats a bare `--` as
  // its end-of-options marker, so it could never reach the handler.
  .argument('[group]', 'Group name; omit it to return the workspace to the default list')
  .option('--project <project>', 'Project (name, id, or id prefix) the workspace belongs to (required for a stopped workspace)')
  .action(groupMove)

group
  .command('set-limit')
  .description('Cap how many of a group\'s workspaces run or start at once; queued workspaces with no parent wait for room')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<group>', 'Group name')
  .argument('<limit>', 'A whole number of workspaces, or "none" to remove the cap')
  .action(groupSetLimit)

group
  .command('delete')
  .description('Delete a group; its workspaces return to the default list (nothing is stopped)')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<group>', 'Group name')
  .action(groupDelete)

const workspace = program
  .command('workspace')
  .description('Manage workspaces — a git clone plus the container and the agents running in it')

selectionOptions(workspace
  .command('create')
  .description('Create a new workspace for a project, with an agent in it; or with --workspace, start another agent in a running workspace')
  .argument('[project]', 'Project name, id, or id prefix (omit with --workspace)')
  .option('-w, --workspace <workspace-id>', 'Start the agent in this running workspace (id or unique prefix) instead of a new one. Takes the agent options and --cwd (one of its checkouts\' folders, or . for its root), but not --repo, --branch, --group, --timeout, --start-at or --start-in')
  .option('--resume <conversation>', 'With --workspace: start the agent on one of that workspace\'s conversations (see `yaac workspace conversations`) instead of a new one')
  .option('--no-agent', 'Create the workspace with no agent; it takes no prompt or agent options')
  .option('-t, --tool <tool>', 'Agent tool to use (claude, codex, opencode, pi, or omp). Defaults to the agent this project was last created with, else claude')
  .option('-b, --branch <branch>', 'Reference branch for a workspace that starts with one repo (defaults to the remote default branch); with several, name each repo\'s with --repo')
  .option('--commit <sha>', 'Start a workspace that starts with one repo at this full commit (40 hex digits) instead of a branch\'s tip; its checkout then has no base branch. Not with --branch')
  .option('--steps <file>', 'A JSON file of the steps to start with, in place of the project\'s init workflows (docs/workspace-steps.md)')
  .option('--no-steps', 'Start with no steps at all, not even the project\'s init workflows')
  .option('--workflow <name>', 'Start with this named workflow, in place of --steps (docs/workflows.md). Non-interactive, it gets the run secrets the workflow names, and its launch, now or scheduled, approves its commits for them; non-interactive, its runs go in the workflow\'s own group unless --group names one')
  .option('--non-interactive', 'Run --steps untouched, with no agent, and stop when they finish: a CI run. Nothing can change it while it runs; it can only be stopped, and is rerun rather than restarted')
  .option('--wait', 'With --non-interactive: wait for its steps to finish, exiting non-zero unless they all succeeded')
  .option('-p, --prompt <text>', 'Initial prompt the agent is launched with; - reads it from stdin')
  .option('--prompt-file <path>', 'Read the initial prompt from this file, in place of --prompt, so a long brief needs no shell quoting. A prompt can be up to 130 KB')
  .option('-m, --model <model>', 'Model for the agent: an id or alias for claude/codex (e.g. opus), provider/model for opencode, pi and omp. Defaults to the model this project last used for the tool, else a per-tool default')
  .option('-e, --effort <level>', 'How hard the model thinks, in the agent\'s own levels (e.g. low, high, xhigh; opencode\'s default is no variant). The model must offer it. Defaults to the level last picked in this project for that model, else the model\'s default')
  .option('--agent-option <name=on|off>', AGENT_OPTION_HELP, agentOptionArg)
  .addOption(new Option('--mode <mode>', 'How the agent is driven: tui runs its terminal UI, acp drives it over the Agent Client Protocol and renders a chat pane in the web app. Every tool has an adapter; a tool\'s adapter may offer fewer permission modes than its terminal UI. Defaults to this project\'s last choice for the tool, else acp; an acp workspace is not attached, so open it in the web app').choices([...AGENT_MODES]))
  .addOption(new Option('--permission-mode <mode>', 'How much the agent may do before it asks: bypass acts freely, auto lets a reviewer model judge each action, accept-edits edits without asking but asks for the rest, manual asks for everything, plan explores and asks to act on a plan, read-only (codex\'s strictest, in place of plan) asks before any edit. Defaults to this project\'s last choice for the tool, else bypass in a container and accept-edits on the host. Not every tool has every mode (pi has only bypass)').choices([...PERMISSION_MODES]))
  .option('-g, --group <group>', 'File the workspace under this sidebar group (by name; created if it does not exist)')
  .option('--timeout <duration>', 'Stop the workspace this long after it starts, like 45m, 2h or 1h30m (whole minutes; the server checks every minute)')
  .option('--start-at <time>', 'Queue it to start at this time instead of now: HH:MM (its next occurrence), YYYY-MM-DD HH:MM, or ISO 8601, read in your yaac time zone. Needs --prompt')
  .option('--start-in <duration>', 'Queue it to start this long from now, like 30m or 2h. Needs --prompt')
  .option('--volume <name>', 'Mount this project\'s volume at $YAAC_VOLUME_DIR (see `yaac volume`); refused while another running workspace has it')
  .option('--use-image <name>', 'Launch this image of the project (see `yaac image list`; yaac is the stock image) instead of its default, at its last built revision')
  .option('--await-build', 'Launch the image\'s current revision once its build finishes, rather than the last one built; the create fails if that build does'), 'the workspace')
  .action(workspaceCreate)

workspace
  .command('list')
  .description('List the running workspaces of your projects (or --user\'s)')
  .argument('[project]', 'Filter by project name, id, or id prefix')
  .option('-s, --stopped', 'List stopped workspaces (their checkouts are kept, and they can be restarted)')
  .option('-n, --num <n>', 'With -s, cap stopped results to N rows (default 25)', (v) => Number.parseInt(v, 10))
  .option('-a, --all', 'With -s, show all stopped rows without a cap')
  .action(workspaceList)

workspace
  .command('rename')
  .description('Set a workspace\'s title — the label the sidebar shows in place of its id')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .argument('<title>', 'New title (quote it if it has spaces)')
  .action(workspaceRename)

workspace
  .command('send')
  .description('Message a running workspace\'s agent as if you typed it: its first agent, or the one --agent or --conversation names')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .option('-p, --prompt <text>', 'The message; - reads it from stdin')
  .option('--prompt-file <file>', 'Read the message from a file')
  .option('--agent <id>', 'The running agent to send to, by ID or unique prefix')
  .option('--conversation <id>', 'The conversation whose session to send to, by ID or unique prefix')
  .action(workspaceSend)

workspace
  .command('stop')
  .description('Stop a workspace: tear down its container, keep its checkout and diff (less its gitignored files). With --agent, stop one of its agents instead; the workspace keeps running')
  .argument('<id>', 'Workspace ID or unique prefix; with --agent, an agent ID or unique prefix')
  .option('--agent', 'Stop the agent <id> names and keep its conversations, leaving the workspace running')
  .action(workspaceStop)

workspace
  .command('delete')
  .description('Delete a stopped workspace: its checkout and local branches (anything pushed stays on the remote), unpushed commits, uncommitted changes and conversation history. Given a queued workspace\'s id (one scheduled for later, say), discards it')
  .argument('<workspace-id>', 'Workspace or queued workspace ID, or unique prefix')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(workspaceDelete)

workspace
  .command('run-queued')
  .description('Run a queued workspace now, as the webapp\'s Run now does; for one awaiting a person\'s approval, shows what it would run and asks before approving it')
  .argument('<queued-id>', 'Queued workspace ID or unique prefix')
  .option('-y, --yes', 'Approve without asking, having reviewed what it runs')
  .action(workspaceRunQueued)

workspace
  .command('restart')
  .description('Restart a workspace: kill its container, reuse its checkout, resume the agents it had open')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .option('--timeout <duration>', 'Stop it this long after the restart, like 2h; without one the restart clears any timeout it had')
  .option('--volume <name>', 'Attach this volume instead of the one it last held')
  .option('--no-volume', 'Restart without the volume it last held, and forget it')
  .option('--restore-newest', 'If its last checkpoint is unreadable or its files on a node cannot be saved, restore the newest readable state rather than refuse (cluster servers only)')
  .action(workspaceRestart)

workspace
  .command('rerun')
  .description('Start a new non-interactive workspace running a non-interactive one\'s steps again, at the commit it ran at; a non-interactive workspace is rerun, never restarted')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .option('--interactive', 'Start an interactive workspace there instead, with those steps as its start steps, to reproduce a failure in')
  .option('--wait', 'Wait for its steps to finish, exiting non-zero unless they all succeeded')
  .action(workspaceRerun)

const step = workspace
  .command('step')
  .description('Manage a running workspace\'s steps: named commands run in tmux windows of their own (docs/workspace-steps.md)')

step
  .command('add')
  .description('Add a step to a running workspace, as a workflow of its own named _added-N; it starts once the steps it needs have succeeded. Prints its full name, <workflow>.<step>')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .option('--run <command>', 'A command to run (repeatable: they run in order in one shell, stopping at the first that fails)', collect, [])
  .option('--name <name>', 'Its name within its workflow (default: run)')
  .option('--needs <steps>', 'Comma-separated steps of the workspace that must succeed (a service: be ready) first, each <workflow>.<step>, or a bare name while one workflow has it')
  .option('--repo <dir>', 'Run in this repo\'s checkout, by its folder (repeatable: several run at the workspace root); refused if the workspace has none', collect, [])
  .option('--service', 'It keeps running: its last command is the process, and it never finishes')
  .option('--ready <command>', 'With --service: a check run every two seconds; steps that need it start once it passes')
  .option('--workflow <name>', 'Add a named workflow\'s steps instead, as they are (docs/workflows.md)')
  .action((workspaceId: string, opts: StepAddOptions) => stepAdd(workspaceId, opts))

step
  .command('rerun')
  .description('Run a finished step again, with the steps it caused to be skipped')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .argument('<name>', 'Step name, <workflow>.<step>, or a bare one while one workflow has it')
  .action(stepRerun)

step
  .command('cancel')
  .description('Stop a step that has not finished; the steps that need it are skipped')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .argument('<name>', 'Step name, <workflow>.<step>, or a bare one while one workflow has it')
  .action(stepCancel)

workspace
  .command('logs')
  .description('Print a workspace\'s terminal logs, kept for each of its lives until it is deleted, running or stopped')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .argument('[window]', 'A step\'s full name (<workflow>.<step>), or any logged window\'s (shell, …); omit it to list the life\'s logs')
  .option('--life <n>', 'Which life: 1 (the default) is the newest, 2 the one before; or a life\'s name as the listing prints it')
  .option('--raw', 'Print the log as written, terminal escape codes and all')
  .action((workspaceId: string, window: string | undefined, opts: { life?: string; raw?: boolean }) => workspaceLogs(workspaceId, window, opts))

workspace
  .command('timeout')
  .description('Stop a running workspace this long from now, or never')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .argument('<duration>', 'Like 45m, 2h or 1h30m, or "none" to clear its timeout')
  .action(workspaceTimeout)

workspace
  .command('conversations')
  .description('List the agent conversations a workspace has held (live ones first)')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .action(workspaceConversations)

workspace
  .command('attach')
  .description('Attach to the workspace\'s tmux session, on an agent\'s window (its first, unless --agent names one)')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .option('-a, --agent <agent-id>', 'Open on this agent\'s window (id or unique prefix)')
  .addHelpText('after', '\nTmux shortcuts:\n  Ctrl-B C  Open a new shell\n  Ctrl-B N  Switch to the next window\n  Ctrl-B P  Switch to the previous window')
  .action((workspaceId: string, opts: { agent?: string }) => workspaceAttach(workspaceId, 'native', opts))

workspace
  .command('shell')
  .description('Open an interactive zsh shell in the workspace container')
  .argument('<workspace-id>', 'Workspace ID or unique prefix')
  .action((workspaceId: string) => workspaceAttach(workspaceId, 'shell'))

const routine = program
  .command('routine')
  .description('Manage routines: workspaces started on a cron schedule, each stopped by the next run unless given a timeout')

/** The options `routine create` and `routine edit` share. */
function routineOptions(cmd: Command): Command {
  return selectionOptions(cmd, 'each run')
    .option('--name <name>', 'Its name: heads each run\'s title, and names the group runs are filed under by default')
    .option('--cron <expr>', 'When it runs: a 5-field cron expression (minute hour day month weekday, e.g. "0 9 * * 1-5") or a nickname like @daily')
    .option('-p, --prompt <text>', 'The prompt each run starts with; - reads it from stdin')
    .option('--prompt-file <path>', 'Read the prompt from this file instead, for one too long for an argument')
    .option('--tz <zone>', 'IANA time zone the cron is read in (default: your yaac time zone)')
    .option('--timeout <duration>', 'Stop each run this long after it starts, like 2h; "next" (the default) stops it when the next run starts')
    .option('-t, --tool <tool>', 'Agent tool (claude, codex, opencode, pi, or omp); defaults as for workspace create')
    .option('-m, --model <model>', 'Model for the agent; defaults as for workspace create')
    .option('-e, --effort <level>', 'Effort level, which the model must offer')
    .option('--agent-option <name=on|off>', 'Turn an agent option on or off for each run; repeatable, as for workspace create', agentOptionArg)
    .addOption(new Option('--mode <mode>', 'How the agent is driven (tui or acp)').choices([...AGENT_MODES]))
    .addOption(new Option('--permission-mode <mode>', 'How much each run may do before it asks; a run that asks waits until it is stopped').choices([...PERMISSION_MODES]))
    .option('-b, --branch <branch>', 'Reference branch each run forks from, for runs that start with one repo')
    .option('--commit <sha>', 'A full commit every run starts at instead of a branch\'s tip, for runs that start with one repo. Not with --branch')
    .option('--workflow <name>', 'Each run starts with this named workflow, in place of the project\'s init workflows (docs/workflows.md); saving it with --non-interactive approves the commit or branch each repo runs on for the workflow\'s run secrets, which on a branch means whatever anyone pushes there')
    .option('--non-interactive', 'Each run runs its --workflow untouched, with no prompt or agent, and stops when it finishes')
    .option('-g, --group <group>', 'Sidebar group runs are filed under (by name or id; created if it does not exist). Defaults to a group named after the routine')
    .option('--no-group', 'File runs in the default list instead of a group')
}

routineOptions(routine
  .command('create')
  .description('Create a routine in a project')
  .argument('<project>', 'Project name, id, or id prefix'))
  .action((project: string, opts: RoutineOptions) => routineCreate(project, opts))

routine
  .command('list')
  .description('List your projects\' (or --user\'s) routines with their next runs')
  .argument('[project]', 'Filter by project name, id, or id prefix')
  .action(routineList)

routineOptions(routine
  .command('edit')
  .description('Change a routine; a new cron or zone takes effect from its next tick, and runs already started are unaffected')
  .argument('<routine-id>', 'Routine ID or unique prefix'))
  .action((id: string, opts: RoutineOptions) => routineEdit(id, opts))

routine
  .command('pause')
  .description('Stop a routine from starting runs until it is resumed')
  .argument('<routine-id>', 'Routine ID or unique prefix')
  .action(routinePause)

routine
  .command('resume')
  .description('Resume a paused routine from its next tick (missed ticks are not caught up)')
  .argument('<routine-id>', 'Routine ID or unique prefix')
  .action(routineResume)

routine
  .command('run')
  .description('Start a run now, outside the schedule; it stops at the next scheduled run unless the routine has a timeout')
  .argument('<routine-id>', 'Routine ID or unique prefix')
  .action(routineRun)

routine
  .command('delete')
  .description('Delete a routine; runs already started keep going until their stop time')
  .argument('<routine-id>', 'Routine ID or unique prefix')
  .action(routineDelete)

const volume = program
  .command('volume')
  .description('Manage a project\'s volumes: named storage that one running workspace at a time mounts, kept across its stops and restarts (cluster servers only)')

volume
  .command('create')
  .description('Create a volume in a project')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Volume name: 1-40 of a-z, 0-9 and -')
  .option('--size <size>', 'Size, like 10Gi (the default) or 500Mi; enforced where the cluster gives each volume its own disk')
  .action(volumeCreate)

volume
  .command('list')
  .description('List a project\'s volumes, and the workspace each is attached to')
  .argument('<project>', 'Project name, id, or id prefix')
  .action(volumeList)

volume
  .command('resize')
  .description('Grow a volume; a volume never shrinks')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Volume name')
  .argument('<size>', 'New size, like 20Gi')
  .action(volumeResize)

volume
  .command('delete')
  .description('Delete a volume and its data; refused while a running workspace has it')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Volume name')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(volumeDelete)

const site = program
  .command('site')
  .description('Manage a project\'s sites: an app served by a locked workspace, its release, which only you reach until a person publishes it at a hostname, on the internet through the install\'s Cloudflare tunnel or on its tailnet (cluster servers only)')

/** The options `site create` and `site edit` share. */
function siteOptions(cmd: Command, required: boolean): Command {
  const option = (flags: string, description: string): Command =>
    required ? cmd.requiredOption(flags, description) : cmd.option(flags, description)
  option('--port <n>', 'The port its releases serve on')
  option('--workflow <name>', 'The named workflow each release runs, one of its steps a service (docs/workflows.md); your deploy approves its commits, and following its branches, once the site is published or the workflow names run secrets')
  return cmd
    .option('--repo <dir@ref>', 'A repo each release starts with, by folder, at a branch on origin or a full commit (repeatable: one sits at the release\'s root, several in their folders); on edit, the whole list', collect, [])
    .option('--admin-port <n>', 'A port of each release that only you can reach, by `yaac forward` or a preview, never the internet')
    .option('--volume <name>', 'A project volume each release mounts at $YAAC_VOLUME_DIR (see `yaac volume`)')
    .option('--image <name>', 'The project\'s image each release launches (see `yaac image list`; yaac is the stock image) instead of its default')
    .option('--deploy-timeout <duration>', 'Fail a deploy whose release is not ready this long after it starts, like 30m or 2h, at most 1d (default 1h); `site deploy --timeout` overrides it for one deploy')
    .addOption(new Option('--no-repos', 'Refused: a site starts with at least one repo').hideHelp())
    .option('--follow', 'Deploy whenever a branch in --repo moves while the site serves, so whoever can push one, the project\'s agents included, publishes unless the remote\'s branch protection stops them; what fails to deploy leaves the last good release serving')
}

siteOptions(site
  .command('create')
  .description('Create a site, unpublished: deploy it with `site deploy`, preview it with `yaac forward`, then put it at a hostname with `site publish`')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Site name, unique in the project'), true)
  .action(siteCreate)

siteOptions(site
  .command('edit')
  .description('Change how a site is built; the next deploy uses the new settings, and needs a person\'s approval once the site is published')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Site name'), false)
  .option('--no-admin-port', 'Offer no admin port')
  .option('--no-volume', 'Mount no volume')
  .option('--no-image', 'Launch the project\'s default image')
  .option('--no-follow', 'Deploy only when asked; allowed mid-deploy, to whoever may stop the site')
  .action(siteEdit)

site
  .command('list')
  .description('List a project\'s sites, with each one\'s live release and deploy')
  .argument('<project>', 'Project name, id, or id prefix')
  .action(siteList)

site
  .command('show')
  .description('Show a site and its recent releases')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Site name')
  .action(siteShow)

site
  .command('publish')
  .description('Put a site at a hostname, or move it to another; approves the release it serves, and the branches it follows (admins only)')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Site name')
  .requiredOption('--hostname <host>', 'The hostname it serves: a public one the install\'s Cloudflare tunnel must route, or one under the site domain for a tailnet site')
  .option('--release <id>', 'The release you previewed, by id or prefix; refused unless it is the one serving')
  .action(sitePublish)

site
  .command('unpublish')
  .description('Stop routing a site\'s hostname and let it go; its releases keep running for your forward')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Site name')
  .action(siteUnpublish)

site
  .command('deploy')
  .description('Start a release with each repo at a commit; once it is ready the site moves to it and the old release stops. Approves what it deploys; an unapproved deploy of a published site by anyone else waits as the site\'s requested deploy')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Site name')
  .option('--ref <[dir@]ref>', 'A branch or full commit to deploy a repo at, as <dir>@<ref> (a bare <ref> for a site of one repo; repeatable); a repo not named deploys at its --repo setting', collect, [])
  .option('--timeout <duration>', 'Fail the deploy if its release is not ready this long after it starts, like 30m (default the site\'s --deploy-timeout)')
  .option('--wait', 'Wait for the deploy to finish, exiting non-zero unless it succeeded')
  .option('--approve <workflow-id>', 'Deploy the site\'s requested deploy, shown again and asked about first, approving that workflow\'s content and exactly its commits; refused if either changed since')
  .option('-y, --yes', 'With --approve, approve without asking')
  .action(siteDeploy)

site
  .command('stop')
  .description('Stop the live release; a published site\'s hostname answers 503 until a start or deploy')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Site name')
  .action(siteStop)

site
  .command('start')
  .description('Start a replacement of the last release, at its commits')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Site name')
  .action(siteStart)

site
  .command('delete')
  .description('Delete a site, stopping its release; its releases keep their logs')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Site name')
  .action(siteDelete)

const workflow = program
  .command('workflow')
  .description('Manage a project\'s named workflows: step graphs that routines, sites, creates and queued workspaces run by name, and the run secrets each gets (docs/workflows.md)')

workflow
  .command('create')
  .description('Create a workflow from a JSON file of steps')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Workflow name, unique in the project')
  .requiredOption('--file <path>', 'A JSON file of its steps')
  .option('--secret <name>', 'A run secret its runs get, once a person approved what they run (repeatable; see `yaac config env --run-secret`)', collect, [])
  .option('--repo <dir>', 'A repo its steps are written for, by folder (repeatable): they start in its checkout (the workspace root for several), and it runs only in a workspace with each', collect, [])
  .option('--init', 'Make it an init workflow: every workspace that brings no steps of its own and has its repos starts it')
  .action(workflowCreate)

workflow
  .command('edit')
  .description('Change a workflow\'s steps, run secrets or repos, or whether it is an init workflow; workspaces already started keep what they started with')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Workflow name')
  .option('--file <path>', 'A JSON file of its new steps')
  .option('--secret <name>', 'A run secret its runs get, replacing those it had (repeatable)', collect, [])
  .option('--no-secrets', 'Give its runs no run secrets')
  .option('--repo <dir>', 'A repo its steps are written for, replacing those it named (repeatable)', collect, [])
  .option('--no-repos', 'Name no repos: its steps start in the workspace\'s cwd')
  .option('--init', 'Make it an init workflow')
  .option('--no-init', 'Make it no longer an init workflow')
  .action(workflowEdit)

workflow
  .command('list')
  .description('List a project\'s workflows with their steps, repos, run secrets, and which are init workflows')
  .argument('<project>', 'Project name, id, or id prefix')
  .action(workflowList)

workflow
  .command('show')
  .description('Show a workflow\'s steps, repos, run secrets and approvals, and whether it is an init workflow')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Workflow name')
  .action(workflowShow)

workflow
  .command('delete')
  .description('Delete a workflow no routine, site or queued workspace follows; deleting an init workflow stops it running')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<name>', 'Workflow name')
  .action(workflowDelete)

const IMAGE_HELP = 'Image name in the project (see `yaac image list`)'

const image = program
  .command('image')
  .description('Manage a project\'s workspace images, and your own Dockerfile.user: each a Dockerfile with support files, saved as revisions and built in the cluster (k8s only)')

/** The options a save takes. */
function imageContentOptions(cmd: Command): Command {
  return cmd
    .requiredOption('--file <path>', 'The Dockerfile, or - to read it from stdin')
    .option('--context <dir>', 'Upload this directory\'s files, less those its .containerignore lists, as the support files the Dockerfile can COPY; on an edit without it, the current revision\'s files are kept')
    .option('--note <text>', 'A note on the revision it saves')
}

/** The options a build takes. */
function imageBuildOptions(cmd: Command): Command {
  return cmd
    .option('--no-cache', 'Run every step again rather than reuse cached ones')
    .option('--wait', 'Follow the build\'s log until it ends, exiting non-zero unless it succeeded')
}

image
  .command('list')
  .description('List a project\'s images, the stock yaac image first: which is the default, each one\'s state, its current revision and the last one built, which creates launch')
  .argument('<project>', 'Project name, id, or id prefix')
  .action(imageList)

image
  .command('show')
  .description('Print an image\'s Dockerfile to stdout, and its revision, author and support files to stderr')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<image>', IMAGE_HELP)
  .option('--revision <n>', 'Show this revision instead of the current one')
  .action(async (project: string, name: string, opts: { revision?: string }) => imageShow(await projectImage(project, name), opts))

imageContentOptions(image
  .command('create')
  .description('Create an image in a project from a Dockerfile, and start building it; `yaac workspace create --use-image` launches it')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<image>', 'Its name: lowercase letters, digits, ".", "_" and "-", and not yaac'))
  .action(imageCreate)

imageContentOptions(image
  .command('edit')
  .description('Save new content of an image: a change makes a new revision and starts building it, while creates keep launching the last built one')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<image>', IMAGE_HELP))
  .action(async (project: string, name: string, opts: ImageContentOptions) => imageEdit(await projectImage(project, name), opts))

image
  .command('rm')
  .description('Delete an image with its revisions and builds; running workspaces keep theirs')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<image>', IMAGE_HELP)
  .action(async (project: string, name: string) => imageRm(await projectImage(project, name)))

image
  .command('default')
  .description('Show the image a project\'s creates launch when they name none, or set it')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[image]', 'An image name, or yaac for the stock image')
  .action(imageDefault)

image
  .command('revisions')
  .description('List an image\'s revisions, newest first: number, build status, author, time and note')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<image>', IMAGE_HELP)
  .action(async (project: string, name: string) => imageRevisions(await projectImage(project, name)))

image
  .command('restore')
  .description('Save an old revision\'s content as a new revision, and build it; support files no longer kept are left out, and named')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<image>', IMAGE_HELP)
  .argument('<revision>', 'The revision number (see `yaac image revisions`)')
  .action(async (project: string, name: string, revision: string) => imageRestore(await projectImage(project, name), revision))

imageBuildOptions(image
  .command('build')
  .description('Build an image now: its current revision, or another')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('<image>', IMAGE_HELP)
  .option('--revision <n>', 'Build this revision instead'))
  .action(async (project: string, name: string, opts: { cache?: boolean; revision?: string; wait?: boolean }) =>
    imageBuild(await projectImage(project, name), opts))

image
  .command('builds')
  .description('List a project\'s image builds, or one image\'s, newest first')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[image]', IMAGE_HELP)
  .action(imageBuilds)

image
  .command('logs')
  .description('Print a build\'s log')
  .argument('<build-id>', 'The build\'s id (see `yaac image builds`)')
  .option('-f, --follow', 'Keep printing it until the build ends, then its outcome, exiting non-zero unless it succeeded')
  .action(imageLogs)

const imageUser = image
  .command('user')
  .description('Your own Dockerfile.user image, layered on the default image of every project you own')

imageUser
  .command('show')
  .description('Print your Dockerfile.user to stdout, and its revision and support files to stderr')
  .option('--revision <n>', 'Show this revision instead of the current one')
  .action(async (opts: { revision?: string }) => imageShow(await userImage(), opts))

imageContentOptions(imageUser
  .command('edit')
  .description('Save your Dockerfile.user, creating it on its first save; it must use `ARG BASE_IMAGE` and `FROM ${BASE_IMAGE}`. A change makes a new revision and builds it on each of your projects'))
  .action(imageUserEdit)

imageUser
  .command('revisions')
  .description('List your Dockerfile.user\'s revisions, newest first')
  .action(async () => imageRevisions(await userImage()))

imageUser
  .command('restore')
  .description('Save an old revision of your Dockerfile.user as a new revision')
  .argument('<revision>', 'The revision number (see `yaac image user revisions`)')
  .action(async (revision: string) => imageRestore(await userImage(), revision))

imageBuildOptions(imageUser
  .command('build')
  .description('Build your Dockerfile.user now, on a project\'s default image')
  .argument('<project>', 'Project name, id, or id prefix'))
  .action(async (project: string, opts: { cache?: boolean; wait?: boolean }) => imageBuild(await userImage(), { ...opts, project }))

imageUser
  .command('builds')
  .description('List your Dockerfile.user\'s builds, newest first')
  .argument('[project]', 'Only those on this project')
  .action(imageUserBuilds)

const config = program
  .command('config')
  .description('Show or change project settings and your own; each setting prints given no value')

config
  .command('show')
  .description('Print every setting of a project, each under the name of the command that changes it')
  .argument('<project>', 'Project name, id, or id prefix')
  .action(configShow)

config
  .command('port-forwards')
  .description('Show the ports forwarded from every workspace of a project, or replace them; each workspace gets YAAC_PORT_<port>, the port its dev server should bind')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[ports...]', 'Container ports, each optionally with the host port to offer it at (or the first one free above it), e.g. 3000 5173:8080')
  .option('--none', 'Forward no ports')
  .action(configPortForwards)

config
  .command('cache-volumes')
  .description('Show a project\'s cache volumes, directories that persist across its workspaces, or replace them (k8s only)')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[volumes...]', 'Volumes as <name>=<absolute path in the workspace>, e.g. pip=/home/yaac/.cache/pip')
  .option('--none', 'Keep no cache volumes')
  .action(configCacheVolumes)

config
  .command('npm-cache')
  .description('Show whether a project\'s workspaces use the install\'s npm cache, or turn it on or off; off, they fetch from npmjs through the egress proxy (k8s only)')
  .argument('<project>', 'Project name, id, or id prefix')
  .addArgument(new Argument('[on|off]').choices(['on', 'off']))
  .action(configNpmCache)

config
  .command('build-concurrency')
  .description('Show how many image builds the install runs at once, or set it (admins only; k8s only)')
  .argument('[n]', 'Most builds at once, a whole number')
  .option('--none', 'Return to the default')
  .action(configBuildConcurrency)

config
  .command('image-cache-days')
  .description('Show how old a cached build step a project\'s image builds still reuse, or set it (k8s only)')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[days]', 'Days, a whole number from 1 to 365')
  .option('--none', `Return to the default, ${DEFAULT_IMAGE_CACHE_DAYS} days`)
  .action(configImageCacheDays)

config
  .command('icon')
  .description('Show whether a project has an icon, the picture its chip shows in the sidebar in place of its initial, save it, or replace it with an image file')
  .argument('<project>', 'Project name, id, or id prefix')
  .option('--out <path>', 'Save it to this file, or - to write it to stdout')
  .option('--file <path>', 'Replace it with this PNG, JPEG, GIF or WebP file (at most 512 KB, ideally square), or - to read it from stdin')
  .option('--none', 'Remove it, so the chip shows the project\'s initial')
  .action(configIcon)

config
  .command('git-identity')
  .description('Show the git identity workspaces commit under, or set it with --name and --email')
  .option('--name <name>', 'Git user.name to set')
  .option('--email <email>', 'Git user.email to set')
  .action(configGitIdentity)

config
  .command('workspace-auto-delete')
  .description('Show after how many days a project\'s stopped workspaces are deleted, or set it: once stopped that long, the server deletes a workspace for good (checkout, unpushed commits, uncommitted changes, conversation history). Setting it asks for confirmation, so it needs a terminal')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[days]', 'Days a workspace stays stopped before it is deleted, or off to keep stopped workspaces until deleted by hand')
  .action(configWorkspaceAutoDelete)

config
  .command('webhook')
  .description('Show where a project\'s chat agents\' events (a turn ending, an error) are posted, signed, and how the last delivery went; or set the URL, give it a new signing secret, or remove it. Only the project\'s owner sets one; the secret is printed once')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[url]', 'Where to POST each event: https, or http to localhost or a loopback address')
  .option('--rotate-secret', 'Make a new signing secret, printing it once; the old one stops verifying at once')
  .option('--unset', 'Remove the webhook, so events go nowhere')
  .action(configWebhook)

config
  .command('scratch-dirs')
  .description('Show a project\'s scratch directories, which each workspace keeps off its checkout and empties when it stops (installed packages, build output), or replace them')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[dirs...]', 'Directories relative to the checkout, e.g. node_modules target')
  .option('--none', 'Keep every directory in the checkout')
  .option('--size <GiB>', 'What a workspace\'s scratch directories may hold together, in GiB (default 32)')
  .action(configScratchDirs)

config
  .command('init-workflows')
  .description('Print a project\'s init workflows, the named workflows every workspace that brings no steps of its own and has their repos starts, each with its repos and steps; or make exactly the named ones its init workflows')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[workflows...]', 'The named workflows to be its init workflows (docs/workflows.md)')
  .option('--none', 'Make none of its workflows init workflows')
  .action(configInitWorkflows)

config
  .command('env')
  .description('List a project\'s environment variables and secrets (secrets masked, with where the egress proxy injects them), set them, or remove one. Applies to workspaces created afterwards')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[vars...]', 'Plain variables to set, each NAME=value; with --secret or --run-secret, the one secret\'s NAME')
  .option('--secret', 'Set the secret NAME, reading its value from stdin (asked for without echo on a terminal; blank keeps the stored value to change only its rule). Under k8s the workspace gets a placeholder the proxy swaps for the value on matching requests; under containerless it gets the value itself')
  .option('--host <host>', 'A host the secret is injected on, exact or a wildcard like *.example.com (repeatable; at least one)', collect, [])
  .option('--path <glob>', 'Only on request paths matching this glob (default /*)')
  .option('--header <name>', 'Inject it into this header (default authorization)')
  .option('--prefix <prefix>', 'Put this before the value in the header (default "Bearer " with the default header, none with --header)')
  .option('--body-param <name>', 'Inject it into this form or JSON body field instead of a header')
  .option('--run-secret', 'Set the run secret NAME, reading its value from stdin as for --secret: a real value, under k8s too, that only the workflows naming it get (yaac workflow edit --secret)')
  .option('--unset <name>', 'Remove this variable, secret or run secret')
  .action(configEnv)

config
  .command('egress-allowlist')
  .description('Show the hosts a project\'s workspaces may reach through the egress proxy, or replace the project\'s own and turn the defaults on or off (k8s servers only). Applies to workspaces created afterwards')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[hosts...]', 'Hosts to allow besides the defaults: exact names, or wildcards like *.example.com; * allows everything')
  .option('--none', 'Allow none besides the defaults')
  .addOption(new Option('--defaults <on|off>', 'Whether the install\'s default hosts (agent APIs, GitHub, package registries) are allowed too').choices(['on', 'off']))
  .action(configEgressAllowlist)

config
  .command('kept-ignored-paths')
  .description('Show or replace the gitignored paths a project\'s workspaces keep when they stop, which deletes every other file .gitignore matches. Applies from the next stop')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[paths...]', 'Paths relative to the repository root, each a file or a folder and everything in it, e.g. .env data/dev.db')
  .option('--none', 'Keep no ignored files')
  .action(configKeptIgnoredPaths)

config
  .command('default-branch')
  .description('Show the default branch of a project\'s repo, or set a repo yaac hosts to another existing branch')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[branch]', 'The branch clones check out and new workspaces fork from')
  .option('--repo <dir>', REPO_HELP)
  .action(configDefaultBranch)

config
  .command('default-branch-guard')
  .description('Show or set whether a project\'s repo that yaac hosts refuses pushes that delete its default branch or rewrite its history')
  .argument('<project>', 'Project name, id, or id prefix')
  .addArgument(new Argument('[on|off]', 'on refuses such pushes, off accepts them').choices(['on', 'off']))
  .option('--repo <dir>', REPO_HELP)
  .action(configDefaultBranchGuard)

config
  .command('upstream-rebase')
  .description('Show or set whether a project\'s repo that yaac hosts as a fork lets its default-branch guard through a push that rebases the branch onto the upstream\'s')
  .argument('<project>', 'Project name, id, or id prefix')
  .addArgument(new Argument('[on|off]', 'on lets a catch-up rebase through, off refuses every rewrite').choices(['on', 'off']))
  .option('--repo <dir>', REPO_HELP)
  .action(configUpstreamRebase)

config
  .command('git-credential')
  .description('Show which git credential a project\'s repo uses, or assign it one; the credential is the repo\'s, so every project linking the repo uses it')
  .argument('<project>', 'Project name, id, or id prefix')
  .argument('[credential]', 'Git credential name, as `yaac auth list` prints it')
  .option('--repo <dir>', REPO_HELP)
  .action(configGitCredential)

config
  .command('time-zone')
  .description('Show the time zone new workspaces launch in and chats show times in, or pin it; unpinned, it follows whichever device last connected')
  .argument('[zone]', 'IANA time zone to pin, e.g. Europe/Berlin')
  .option('--follow-device', 'Unpin it, starting from this machine\'s zone')
  .action(configTimeZone)

// Top-level, not under `workspace`: with no workspace named it forwards all
// running ones, as the desktop app does from its tray.
program
  .command('forward')
  .description('Bind the ports a workspace offers on this machine, tunnelling each connection to the server')
  .argument('[workspace-id]', 'Workspace ID, ID prefix, or name — omit to forward every running workspace')
  .option('-p, --port <container[:host]>', 'Forward this port instead of what the server offers (repeatable)', collect, [])
  .option('-b, --bind <address>', 'Address to bind (default 127.0.0.1)')
  .addHelpText('after', '\nThe server cannot bind ports on your machine — under the k8s driver it runs\nas a pod, and under containerless they are bound on the server\'s own machine —\nso this holds the listener and tunnels each connection to it. Against a\ncontainerless server on this machine there is nothing to tunnel and it refuses;\nan explicit --bind is taken as "I know what I am binding" and proceeds.\nRuns until interrupted.')
  .action(forward)

program
  .command('feedback')
  .description('Send feedback through the selected server to its feedback endpoint (yaac.dev unless the server sets YAAC_FEEDBACK_URL), with your name and email, the server\'s version and driver, and this CLI\'s version, Node version and OS')
  .argument('<message>', 'What to tell them')
  .option('--image <file>', 'Attach a screenshot: PNG, JPEG, GIF or WebP, 5 MB in all (repeatable)', collect, [])
  .action(feedback)

const remote = program
  .command('remote')
  .description('Choose which yaac server this machine\'s clients talk to')

remote
  .command('list')
  .description('List the saved servers, marking the selected one with *')
  .action(remoteList)

remote
  .command('add')
  .description('Save a server and select it (verifies it is reachable and identifies this device)')
  .argument('<url>', 'Server origin, e.g. https://srv.tailnet.ts.net')
  .action(remoteAdd)

remote
  .command('connect')
  .description('Select a saved server (verifies it is reachable and identifies this device)')
  .argument('<url>', 'A saved server origin, as `yaac remote list` prints it')
  .action(remoteConnect)

remote
  .command('disconnect')
  .description('Deselect the server, keeping it saved')
  .action(remoteDisconnect)

remote
  .command('remove')
  .description('Forget a saved server (the selected one is refused)')
  .argument('<url>', 'A saved server origin, as `yaac remote list` prints it')
  .action(remoteRemove)

const auth = program
  .command('auth')
  .description('Manage credentials (git credentials and tool sign-ins)')

auth
  .command('list')
  .description('List configured credentials (masked), git credentials by name')
  .action(authList)

auth
  .command('update')
  .description('Add a git credential (HTTPS token or generated SSH key), or sign in a tool (Claude Code, Codex, OpenCode, Pi, or Oh My Pi)')
  .action(authUpdate)

auth
  .command('clear')
  .description('Remove stored tool credentials (interactive)')
  .action(authClear)

const endpoint = auth
  .command('endpoint')
  .description('Manage custom endpoints: self-hosted OpenAI-compatible servers opencode, pi and omp can sign in with')

endpoint
  .command('add')
  .description('Add a custom endpoint, listing its models from its /models unless --models-file names them')
  .argument('<name>', 'Name for the endpoint')
  .argument('<url>', 'Its OpenAI-compatible base URL, e.g. http://my-box:8080/v1')
  .option('--key-stdin', 'Read its api key from stdin')
  .option('--models-file <path>', 'Its models as JSON (see `yaac auth endpoint models`), or - for stdin')
  .action(authEndpointAdd)

endpoint
  .command('edit')
  .description('Edit a custom endpoint: with no option, its models in $VISUAL/$EDITOR')
  .argument('<name>', 'The endpoint, as `yaac auth list` names it')
  .option('--models-file <path>', 'Replace its models with this JSON, or - for stdin')
  .option('--rename <name>', 'Rename it')
  .option('--url <url>', 'Change its base URL')
  .option('--key-stdin', 'Replace its api key with one read from stdin')
  .option('--clear-key', 'Remove its api key')
  .action(authEndpointEdit)

endpoint
  .command('models')
  .description('Print a custom endpoint\'s models as JSON, the form --models-file reads')
  .argument('<name>', 'The endpoint, as `yaac auth list` names it')
  .action(authEndpointModels)

endpoint
  .command('refresh')
  .description('Show how the models an endpoint lists now differ from its saved ones, and apply some or all')
  .argument('<name>', 'The endpoint, as `yaac auth list` names it')
  .option('--apply <parts>', 'Apply all, or a comma list of new, changed, gone')
  .option('--edit', 'Review the result in $VISUAL/$EDITOR before saving (new and changed applied unless --apply says)')
  .action(authEndpointRefresh)

endpoint
  .command('remove')
  .description('Delete a custom endpoint, signing out the tools that use it')
  .argument('<name>', 'The endpoint, as `yaac auth list` names it')
  .action(authEndpointRemove)

auth
  .command('fake')
  .description('Seed fake credentials so workspaces authenticate via a parent proxy (local/dev + yaac-in-yaac); refused for a kind already holding a real credential')
  .addArgument(
    new Argument(
      '<kinds...>',
      'Credential kinds to seed (claude-oauth, opencode-openrouter, pi-openrouter, omp-openrouter, github); pass one or more',
    ).choices([...FAKE_AUTH_KINDS]),
  )
  .action(authFake)

program.parseAsync().catch(exitOnApiError)
