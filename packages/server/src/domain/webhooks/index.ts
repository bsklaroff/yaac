// The public interface of the webhooks feature (a sealed folder; see
// SEALED_FOLDERS).
//
// This feature owns each project's webhook (docs/webhooks.md): the
// URL its agents' events are posted to and the secret that signs them, and
// who may read, set, rotate and remove it, and sends it the events of the
// project's `acp` conversations and its workspaces' stops, and lists a
// conversation's finished turns for a receiver that missed some.
//
// Each name added here needs a unit test in
// packages/server/test/domain/webhooks/.

export { dropWebhookQueue, sendWebhookEvent, sendWorkspaceStopped } from './delivery'
export { onWebhookChanged, readWebhook, removeWebhook, setWebhook } from './settings'
export { getConversationTurns } from './turns'
