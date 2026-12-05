/** The bounds of webhook delivery (docs/webhooks.md "Delivery") and of the
 *  turns route ("Reconciling"), apart so a test can lower them. */

/** Events a project's queue holds beyond the one being sent. */
export const QUEUE_LIMIT = 100
/** How long one attempt may take, headers and all. */
export const ATTEMPT_TIMEOUT_MS = 10_000
/** The waits before the second and third attempts. */
export const RETRY_DELAYS_MS = [1_000, 5_000]
/** How much of an error's message a payload carries, in code points. */
export const MESSAGE_CHARS = 500
/** How much of a turn's reply a payload carries, in bytes of its
 *  JSON-escaped UTF-8 form, so the whole body stays under a receiver's
 *  usual limit (express's is 100 KB) whatever the text. */
export const TURN_REPLY_BYTES = 64 * 1024
/** Turns the turns route answers at once; a client pages on with `after`. */
export const TURNS_PAGE = 100
