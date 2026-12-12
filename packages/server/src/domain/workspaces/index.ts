// The public interface of the workspaces feature (a sealed folder; see
// SEALED_FOLDERS).
//
// This feature owns a workspace's life: creating, starting, restarting,
// stopping, reaping and deleting it, and its rows; who a workspace's
// `yaac-mama` call acts as, and the reads and messages an agent sends its
// siblings; and the file editor's reads and writes of a workspace's
// checkout. It drives the runtime only through
// `#drivers/driver` and `#drivers/contract`, and uses `#runtime/agents` and
// `#runtime/status`. The reconcile entry points are idempotent, since the
// background loop calls them every tick.
//
// Each name added here needs a unit test in
// packages/server/test/domain/workspaces/.

export { reconcileConversations, reconcileStoppedConversations } from './conversation-registry'
export { changeSessionAgentOptions, closeSession, openSession, reconcileSessions, renameSession, resumeSession, type OpenSessionRequest } from './sessions'
export { toConversationEntry } from './conversation-entry'
export { gcOrphanScratchDirs, reapOrphanNodeLocal, reconcileIgnoredFileCleans, stopSettled } from './cleanup'
export { keepScratchDirsInCheckout } from './tracked-scratch-dirs'
export { deleteWorkspace } from './delete'
export {
  getWorkspaceBlockedHosts,
  getWorkspaceDetail,
} from './detail'
export { allowWorkspaceHost } from './allow-host'
export { listWorkspaceGroups, ownedGroup, resolveGroup } from './groups'
export { moveWorkspaceToGroup, removeWorkspaceGroup, setGroupWorkspaceLimit } from './group-edits'
export { dismissWorkspacePort, forwardWorkspacePort, offeredForwards, unforwardWorkspacePort } from './forward-port'
export { listActiveWorkspaces } from './list'
export {
  claimDraft,
  discardDraftWorkspace,
  listDraftWorkspaces,
  saveDraftWorkspace,
} from './drafts'
export { removeProject } from './project-teardown'
export { reconcileOutdatedWorkspaces } from './outdated'
export {
  collectDeletedRepos,
  deleteRepo,
  moveRepoToRemote,
  previewRepoDelete,
  previewRepoMove,
  reconcileRevokedShares,
  unshareRepo,
} from './repo-teardown'
export {
  moveRepoToUpstream,
  moveRepoToYaac,
  previewRepoHost,
  previewUpstreamMove,
  type UpstreamMoveChoices,
} from './repo-forks'
export { propagateOrigin } from './origin-fanout'
export { reconcilePrewarmPool } from './prewarm'
export { reconcileReadyTrees } from './ready-trees'
export { dismissProvisioning, listProvisioning } from './provisioning'
export {
  discardQueuedWorkspace,
  listHeldWorkspaces,
  listQueuedWorkspaces,
  queueWorkspace,
  resumeQueuedWorkspaces,
  runQueuedWorkspace,
  startScheduledWorkspaces,
  updateQueuedWorkspace,
  type QueueStart,
} from './queued-workspaces'
export {
  resolveProjectWorkspace,
  resolveWorkspaceContainer,
  resolveWorkspaceId,
  resolveWorkspaceRecord,
} from './resolve'
export { previewWorkspaceRetention, reconcileWorkspaceRetention, setWorkspaceRetention } from './retention'
export { prepareRerun, prepareRestart } from './restart'
export { VOLUME_NEED, addSteps, assertInteractive, cancelStep, onReleaseStepChanged, reconcileSteps, rerunStep, volumeUsers } from './steps'
export { listWorkspaceLogs, readWorkspaceLog, workspaceSteps } from './logs'
export { prepareStart, startOf } from './start'
export { reconcileStaleWorkspaces } from './stale-workspaces'
export { stopWorkspace } from './stop'
export {
  collectDeletedVolumes,
  createVolume,
  deleteVolume,
  listVolumes,
  reconcileVolumeLeases,
  resizeVolume,
  workspacesAlive,
} from './volumes'
export {
  createRoutine,
  deleteRoutine,
  listRoutineRunPage,
  listRoutines,
  reconcileRoutines,
  runRoutineNow,
  setRoutinePaused,
  updateRoutine,
} from './routines'
export { reconcileWorkspaceTimeouts, setWorkspaceTimeout } from './timeouts'
export { reconcileDiskGuard } from './disk-guard'
export { collectCheckpointBundles, reconcileTreeSalvage } from './trees'
export { setWorkspaceBase } from './base-branch'
export { markWaitingSeen } from './waiting-seen'
export { listStoppedWorkspaces } from './stopped-list'
export { getAcpStoredImage, getConversationTranscript, recordOrigin } from './transcript'
export { observeConversation } from './history-tail'
export { saveWorkspaceAttachment } from './attachments'
export {
  createWorkspaceFolder,
  deleteWorkspaceEntry,
  downloadWorkspaceEntry,
  getWorkspaceChangeDiffs,
  getWorkspaceChanges,
  getWorkspaceComparison,
  getWorkspaceGitLog,
  listWorkspaceDir,
  readWorkspaceFile,
  readWorkspaceFileAtRev,
  readWorkspaceMedia,
  renameWorkspaceEntry,
  uploadWorkspaceFile,
  writeWorkspaceFile,
} from './files'
export { callingWorkspace } from './caller'
export { sendMessage } from './send'
export { workspaceRepoToken } from './gh-token'
export { workspaceBundle, workspaceHistory, workspaceHistoryContent } from './peer-reads'
export { convergeAgentHistory, removeAgentHistory } from './history'
export { reconcileGeneratedTitles } from './title-generation'
export { serverUsageReport } from './usage-report'
