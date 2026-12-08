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
 * Where the authoritative constant lives, relative to the repo root, and what it
 * is called there. Kept beside the copy so the cross-language check in
 * users.block-cleanup.spec.ts names the file it is comparing against, and so a
 * MOVE of that file fails the same test a RENAME of the constant does.
 */
export const GO_KEY_SOURCE = 'backend/ws-signaling/internal/redis/client.go';
export const GO_KEY_CONSTANT = 'KeyPrefixBlockedUsers';
