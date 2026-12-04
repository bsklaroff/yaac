/** The bounds of webhook delivery (docs/webhooks.md "Delivery"), apart so
 *  a test can lower them. */

/** Events a project's queue holds beyond the one being sent. */
export const QUEUE_LIMIT = 100
/** How long one attempt may take, headers and all. */
export const ATTEMPT_TIMEOUT_MS = 10_000
/** The waits before the second and third attempts. */
export const RETRY_DELAYS_MS = [1_000, 5_000]
/** How much of an error's message a payload carries, in code points, the
 *  same as a turn's excerpt. */
export const MESSAGE_CHARS = 500
