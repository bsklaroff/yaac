/**
 * How much of a turn's reply `TurnReply` keeps, in UTF-16 code units,
 * apart so a test can lower it. Every code unit costs at least one byte of
 * JSON-encoded UTF-8, so this is never less than the webhook's byte cap
 * (`TURN_REPLY_BYTES` in `#domain/webhooks`) can take.
 */
export const MAX_REPLY_UNITS = 64 * 1024
