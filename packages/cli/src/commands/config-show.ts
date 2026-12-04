import { ServerError } from '@yaac/shared/errors'
import { api, resolveProject } from '#commands/api'
import { formatCacheVolumes, formatPortForwards, onOff } from '#commands/config-launch-settings'

/**
 * `yaac config show <project>`: every setting of a project, one per line,
 * each named as the `yaac config` command that changes it. Settings a
 * containerless server lacks are left out there, and so is the webhook
 * for a caller who neither owns the project nor is an admin, since only
 * they may read it.
 */
export async function configShow(project: string): Promise<void> {
  const p = await resolveProject(project)
  const projectId = p.id
  const [{ driver }, { vars }, { secrets: runSecrets }, workflows, webhook] = await Promise.all([
    api.health.$get(),
    api.project[':projectId'].env.$get({ param: { projectId } }),
    api.project[':projectId']['run-secrets'].$get({ param: { projectId } }),
    api.workflow.list.$get({ query: { project: projectId } }),
    api.project[':projectId'].webhook.$get({ param: { projectId } }).then(
      (r) => r.webhook,
      (err: unknown) => {
        if (err instanceof ServerError && err.code === 'FORBIDDEN') return undefined
        throw err
      },
    ),
  ])
  const k8s = driver === 'k8s'
  const [allowlist, images] = k8s
    ? await Promise.all([
      api.project[':projectId'].allowlist.$get({ param: { projectId } }),
      api.image.project[':projectId'].$get({ param: { projectId } }),
    ])
    : [undefined, undefined]
  const list = (items: string[]): string => (items.length === 0 ? 'none' : items.join(', '))

  const rows = ([
    // Each repo's own settings, named with its folder in a project with
    // several.
    ...p.repos.flatMap((r): Array<[string, string]> => {
      const of = (setting: string): string => (p.repos.length > 1 ? `${setting} --repo ${r.dir}` : setting)
      const credential: [string, string] = [
        of('git-credential'), r.hosted ? 'none needed (hosted by yaac)' : r.gitCredential?.name ?? 'none',
      ]
      return [
        credential,
        ...(r.hosted ? [[of('default-branch-guard'), onOff(r.guardDefaultBranch)] as [string, string]] : []),
        ...(r.hosted && r.upstream !== undefined ? [[of('upstream-rebase'), onOff(r.guardAllowsCatchUp)] as [string, string]] : []),
      ]
    }),
    ['env', list([
      ...vars.map((v) => (v.secret ? `${v.name} (secret)` : v.name)),
      ...runSecrets.map((r) => `${r.name} (run secret)`),
    ])],
    allowlist !== undefined && ['egress-allowlist',
      list([...(allowlist.allowlist.defaults ? ['the defaults'] : []), ...allowlist.allowlist.hosts])],
    ['port-forwards', formatPortForwards(p.portForwards)],
    ['scratch-dirs', `${list(p.scratchDirs.dirs.map((d) => d.path))} (${String(p.scratchDirs.sizeGiB)} GiB together)`],
    ['kept-ignored-paths', list(p.keptIgnoredPaths ?? [])],
    ['init-workflows', list(workflows.filter((w) => w.init).map((w) => (w.repos.length > 0 ? `${w.name} (${w.repos.join(', ')})` : w.name)))],
    webhook !== undefined && ['webhook', webhook?.url ?? 'none'],
    ['workspace-auto-delete', p.stoppedWorkspaceRetentionDays === undefined ? 'off' : `${p.stoppedWorkspaceRetentionDays} days`],
    k8s && ['cache-volumes', formatCacheVolumes(p.cacheVolumes)],
    k8s && ['npm-cache', onOff(p.npmCache)],
    k8s && ['image-cache-days', p.imageCacheDays === undefined ? 'the default' : `${p.imageCacheDays} days`],
  ] satisfies Array<[string, string] | false>).filter((row) => row !== false)
  const width = Math.max(...rows.map(([key]) => key.length))
  console.log(`${p.name} (${projectId.slice(0, 8)})`)
  console.log(p.repos.length === 0 ? '  no repos' : `  repos  ${p.repos.map((r) => `${r.dir} (${[
    r.hosted ? 'hosted by yaac' : r.remoteUrl,
    ...(r.repoReadOnly || (k8s && r.readOnly) ? ['read-only'] : []),
    ...(r.upstream !== undefined ? [`fork of ${r.upstream.remoteUrl}`] : []),
    ...(r.pushRefused === true ? ['pushes refused'] : []),
    ...(k8s && !r.ghToken ? ['not GH_TOKEN'] : []),
  ].join(', ')})`).join('; ')}`)
  if (images !== undefined) console.log(`  default image  ${images.find((i) => i.isDefault)?.name ?? 'yaac'} (\`yaac image default\`)`)
  for (const [key, value] of rows) console.log(`  ${key.padEnd(width)}  ${value}`)
  console.log('Change one with `yaac config <setting>`.')
}
