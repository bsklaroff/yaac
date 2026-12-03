// The public interface of the webhooks feature (a sealed folder; see
// SEALED_FOLDERS).
//
// This feature owns each project's webhook (docs/plans/webhooks.md): the
// URL its agents' events are posted to and the secret that signs them, and
// who may read, set, rotate and remove it.
//
// Each name added here needs a unit test in
// packages/server/test/domain/webhooks/.

export { onWebhookChanged, readWebhook, removeWebhook, setWebhook } from './settings'
