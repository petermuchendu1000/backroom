/**
 * The Redis key space, as seen from the REST API.
 *
 * THE SCHEMA IS NOT OWNED HERE. It is owned by the signalling service, in
 * backend/ws-signaling/internal/redis/client.go, which is the only thing that
 * WRITES blocks (hub.go:1216 handleBlockUser, hub.go:1170 the report-and-block
 * path) and the only thing that READS them (matching/matcher.go:243,:253). This
 * file exists because account deletion lives on the Node side and now has to
 * reach into that key space to clean up after itself.
 *
 * Two services writing one key space from two hand-copied strings is how they
 * drift apart: a rename on the Go side would leave this cleanup scanning a
 * prefix nothing uses any more, deleting nothing, reporting success, and the
 * blocks it is supposed to remove would quietly go back to outliving the
 * accounts they name. So the prefix is in ONE place on this side — right here —
 * and users.block-cleanup.spec.ts reads the Go file and asserts the two still
 * agree. A rename in Go fails the Node suite.
 */

/**
 * Mirrors KeyPrefixBlockedUsers in
 * backend/ws-signaling/internal/redis/client.go:20.
 *
 * blocked_users:{blockerId} -> SET of blocked user ids.
 */
export const BLOCKED_USERS_PREFIX = 'blocked_users:';

/** The one blocker's set. */
export function blockedUsersKey(userId: string): string {
  return `${BLOCKED_USERS_PREFIX}${userId}`;
}

/** The glob that matches every blocker's set. Used with SCAN, never with KEYS. */
export const BLOCKED_USERS_MATCH = `${BLOCKED_USERS_PREFIX}*`;

/**
 * THE MATCHING SURFACE: the keys that decide whether an id can be paired with
 * somebody. They have to be cleared BEFORE the blocks are, because erasing a
 * block while the id it names can still be matched is worse than leaving the
 * block alone — see deleted-account.purge.ts.
 *
 * Mirrors, in client.go order:
 *   KeyAvailableListeners   client.go:23  (SET, no expiry)
 *   KeyTextCapableListeners client.go:24  (SET, no expiry)
 *   KeyPrefixListener       client.go:15
 *   KeyPrefixUserCall       client.go:17
 *   KeyPrefixFcmToken       client.go:21  (30-day TTL, client.go SetFcmToken)
 */
export const AVAILABLE_LISTENERS_KEY = 'available_listeners';
export const TEXT_CAPABLE_LISTENERS_KEY = 'listeners_text_capable';
export const LISTENER_PREFIX = 'listener:';
export const USER_CALL_PREFIX = 'user_call:';
export const FCM_TOKEN_PREFIX = 'fcm_token:';

/**
 * A PENDING SHARE is also part of the matching surface, and it is the one that
 * does not need the account to be connected at all.
 *
 * share: is keyed by SHARE id, not by user id, so the sharer is a field inside
 * the JSON (models/messages.go ShareRequest, `sharerId`). processQueue
 * (matcher.go:115-198) checks only ExpiresAt and RetryCount, and findListener
 * (matcher.go:234) checks connectivity for the LISTENER only — never for the
 * sharer — so a share belonging to an account deleted seconds ago stays
 * matchable for the rest of its life even if its owner never reconnects. The
 * deletion tombstone cannot help here: there is no admission to refuse.
 *
 * Removing one mirrors client.go DeleteShare: DEL share:{id},
 * DEL share_declined:{id}, ZREM share_queue {id}.
 */
export const SHARE_PREFIX = 'share:';
export const SHARE_MATCH = `${SHARE_PREFIX}*`;
export const SHARE_DECLINED_PREFIX = 'share_declined:';
export const SHARE_QUEUE_KEY = 'share_queue';
/** The JSON field naming the sharer, in models/messages.go ShareRequest. */
export const SHARE_SHARER_FIELD = 'sharerId';

/**
 * SCAN COUNT for the share sweep. Larger than the block sweep's because a share
 * lives at most ShareTTL (15 minutes, client.go) so there are never many, and
 * the sweep has to read each one's JSON to find its sharer.
 */
export const SCAN_COUNT_SHARES = 500;

/**
 * THE DELETION TOMBSTONE. Mirrors KeyPrefixDeletedAccount in client.go:22.
 *
 * The signalling service admits a WebSocket on the strength of its JWT alone and
 * never reads Postgres, so an access token outlives the row it names by up to
 * JWT_EXPIRES_IN. This key is how deletion tells that service not to admit the
 * subject anyway (client.go IsAccountDeleted, handlers/websocket.go). Without it
 * a deleted account could reconnect, re-enter the listener pool, and be paired
 * with the person whose block this cleanup has just removed.
 */
export const DELETED_ACCOUNT_PREFIX = 'deleted_account:';

export function deletedAccountKey(userId: string): string {
  return `${DELETED_ACCOUNT_PREFIX}${userId}`;
}

/**
 * Where the authoritative constants live, relative to the repo root, and what
 * they are called there. Kept beside the copies so the cross-language check in
 * users.block-cleanup.spec.ts names the file it is comparing against, and so a
 * MOVE of that file fails the same test a RENAME of a constant does.
 */
export const GO_KEY_SOURCE = 'backend/ws-signaling/internal/redis/client.go';
export const GO_KEY_CONSTANT = 'KeyPrefixBlockedUsers';

/**
 * Every prefix this side composes a key from, against the Go constant that owns
 * it. The spec asserts each pair agrees, so adding a key here without finding
 * its Go constant fails the suite rather than drifting silently.
 */
export const GO_MIRRORED_KEYS: ReadonlyArray<{
  goConstant: string;
  value: string;
}> = [
  { goConstant: 'KeyPrefixBlockedUsers', value: BLOCKED_USERS_PREFIX },
  { goConstant: 'KeyPrefixDeletedAccount', value: DELETED_ACCOUNT_PREFIX },
  { goConstant: 'KeyPrefixListener', value: LISTENER_PREFIX },
  { goConstant: 'KeyPrefixUserCall', value: USER_CALL_PREFIX },
  { goConstant: 'KeyPrefixFcmToken', value: FCM_TOKEN_PREFIX },
  { goConstant: 'KeyAvailableListeners', value: AVAILABLE_LISTENERS_KEY },
  { goConstant: 'KeyTextCapableListeners', value: TEXT_CAPABLE_LISTENERS_KEY },
];

/**
 * The matcher's own file, and the call that makes a block mean anything. The
 * prefix agreeing proves nothing if the matcher stops asking: a block that is
 * written and never read is not a block. The spec reads this file too.
 */
export const GO_MATCHER_SOURCE =
  'backend/ws-signaling/internal/matching/matcher.go';
