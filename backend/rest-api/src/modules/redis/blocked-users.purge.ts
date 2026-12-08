import type Redis from 'ioredis';

import {
  BLOCKED_USERS_MATCH,
  BLOCKED_USERS_PREFIX,
  blockedUsersKey,
} from './redis-keys';

/**
 * Same shape as UsersService's own guard, and here for the same reason: the id
 * is about to be concatenated into a key and sent as a SCAN/SREM argument. A
 * deletion is not the place to find out that an id has stopped being a uuid.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How many keys Redis is asked to look at per SCAN step. See the note on
 * SCAN-versus-reverse-index below for why this number is a server-fairness
 * setting rather than a performance one.
 */
export const SCAN_COUNT = 500;

export interface BlockPurgeResult {
  /** Did blocked_users:{userId} exist and get removed? */
  ownSetRemoved: boolean;
  /** How many OTHER blockers had this id and no longer do. */
  removedFromOtherSets: number;
  /** Keys SCAN handed back under the prefix (at-least-once, so it can over-count). */
  keysScanned: number;
  /** SCAN steps taken. One Redis round trip each. */
  scanSteps: number;
}

/**
 * Remove every trace of a deleted account from the block key space.
 *
 * Both halves, because the second is the one that is easy to forget:
 *   (a) DEL blocked_users:{deletedId} — the list of everyone THEY blocked;
 *   (b) SREM {deletedId} from every OTHER blocked_users:* set — the deleted id
 *       sitting inside other people's lists.
 * Each surviving (b) entry is a durable record that one anonymous account
 * refused contact with another, outliving both accounts. (a) alone leaves half
 * the record standing.
 *
 * ---------------------------------------------------------------------------
 * WHY SCAN + SREM AND NOT A REVERSE INDEX
 *
 * The alternative is a blocked_by:{userId} set maintained on every block and
 * unblock, which makes (b) an O(1) SMEMBERS plus one SREM per blocker. It was
 * rejected:
 *   - it adds a second key that has to stay in sync with the first on every
 *     block and unblock, and those writes live in the OTHER service
 *     (ws-signaling hub.go:1216, client.go:315-322) — so the invariant would
 *     span two codebases and could be broken by a change that never touches
 *     this file;
 *   - it needs a backfill for the blocks already in production, and a new
 *     invariant that nothing backfills is a new bug: the reverse index would be
 *     empty for every existing block, so this cleanup would confidently remove
 *     nothing and report success;
 *   - it buys latency on a path that does not need it. Account deletion is rare
 *     and the user is not waiting on this: the users row is already gone before
 *     this function is called.
 * SCAN adds no new invariant and no new write path, and a cursor scan does not
 * block the server. KEYS would — it is a single command that walks the whole
 * keyspace while every other client, the matcher included, waits — so it is not
 * used here at any size.
 *
 * WHAT SCAN COSTS AT 100k USERS. Honestly: more than the "O(keys with blocks)"
 * one would like. MATCH filters server-side AFTER each cursor slice is read, so
 * the work is proportional to the TOTAL number of keys in the database, not to
 * the number of blocked_users:* keys. A 100k-user deployment holds roughly one
 * fcm_token: per user plus the live share:/call:/user_call:/listener: keys, so
 * order 10^5 keys; at COUNT 500 that is order 10^2-10^3 round trips, each
 * looking at ~500 keys. Server-side that is a few hundred microseconds per
 * step, and the steps are interleaved with everyone else's commands, which is
 * the entire point of the cursor. Wall clock for one deletion is well under a
 * second against a local Redis, and the matcher never waits more than one step.
 * If deletions ever stop being rare, the reverse index is the thing to revisit —
 * with a backfill.
 * ---------------------------------------------------------------------------
 *
 * WHY THIS IS SAFE, which is the question that must not be got wrong. Removing
 * a deleted account's id from someone else's block list must not put that
 * person back in contact with anyone. It cannot:
 *   - user ids are v4 uuids assigned by the database
 *     (backend/migrations/001_init.sql:27, user.entity.ts @PrimaryGeneratedColumn
 *     ('uuid')) and are never reused — nothing in this repo re-issues an id, and
 *     a returning phone gets a fresh row and therefore a fresh uuid
 *     (auth.service.ts:84-94);
 *   - the only reader is IsUserBlocked(blockerId, blockedId) in the matcher
 *     (matcher.go:243,:253), which compares the ids of two LIVE, CONNECTED
 *     accounts. An entry naming an id that no account has can never match
 *     either argument, so it can never cause a skip and can never stop causing
 *     one;
 *   - the handset keeps its own copy of the blocker's list
 *     (app/.../data/PreferencesManager.kt:105), which this does not touch.
 * So the entry is inert before removal and inert after it. If any of those three
 * stops being true, this cleanup stops being safe.
 *
 * THROWS rather than swallowing: the caller decides what a failure means for the
 * response. See UsersService.deleteAccount.
 */
export async function purgeBlocksForDeletedAccount(
  redis: Redis,
  rawUserId: string,
): Promise<BlockPurgeResult> {
  if (!UUID_RE.test(rawUserId)) {
    throw new Error('refusing to purge blocks for an id that is not a uuid');
  }

  // LOWERCASED, because UUID_RE is case-insensitive but Redis keys and set
  // members are not. Postgres `uuid` comparison IS case-insensitive and renders
  // lowercase, so the account's real keys are lowercase; an id that reached here
  // upper-cased would compose a key that does not exist, clean nothing, and
  // return without error — which deleteAccount would log as a successful purge.
  // Measured before this line existed: purge(DELETED.toUpperCase()) returned
  // {ownSetRemoved:false, removedFromOtherSets:0} with both halves still in
  // place and no throw.
  const userId = rawUserId.toLowerCase();

  const ownKey = blockedUsersKey(userId);

  // (a) Everyone they blocked. Deleted up front so the window in which the key
  // still exists is as short as possible, and AGAIN after the sweep — see the
  // note at the second del() below.
  const ownDeletedEarly = (await redis.del(ownKey)) > 0;

  // (b) Them, inside everyone else's list.
  let cursor = '0';
  let removedFromOtherSets = 0;
  let keysScanned = 0;
  let scanSteps = 0;
  let failures = 0;
  let firstFailure: Error | null = null;

  do {
    const [next, keys] = await redis.scan(
      cursor,
      'MATCH',
      BLOCKED_USERS_MATCH,
      'COUNT',
      SCAN_COUNT,
    );
    cursor = next;
    scanSteps += 1;
    keysScanned += keys.length;

    // ownKey is excluded from the SREM batch because SREM-ing userId from
    // blocked_users:{userId} is meaningless — that set holds the ids this
    // account blocked, never its own — and counting its reply would inflate
    // removedFromOtherSets. It is removed by del(), not by this batch.
    const others = keys.filter((key) => key !== ownKey);
    if (others.length === 0) {
      continue;
    }

    // One round trip for the whole batch instead of one per key.
    const pipeline = redis.pipeline();
    for (const key of others) {
      pipeline.srem(key, userId);
    }
    const results = (await pipeline.exec()) ?? [];

    for (const [err, removed] of results) {
      if (err) {
        failures += 1;
        firstFailure ??= err;
        continue;
      }
      // SREM returns 1 only the first time a member goes. SCAN guarantees
      // at-least-once, not exactly-once, so a key can come back twice — and
      // its second SREM returns 0. That is what makes this count exact
      // without holding a set of every key seen.
      if (removed === 1) {
        removedFromOtherSets += 1;
      }
    }
  } while (cursor !== '0');

  // (a) AGAIN, after the cursor closes.
  //
  // The sweep takes many round trips, and the earlier del() only covers the
  // instant before it. An own set re-created at ANY point during the sweep was
  // previously seen by the scan, filtered out of the SREM batch as ownKey, and
  // LEFT — and the result still said ownSetRemoved, so deleteAccount logged a
  // successful purge over a block list that was sitting in the database.
  // Measured before this second del(): with 4,000 filler keys (8 scan steps)
  // and the own set re-added 3ms in, the purge returned
  // {"ownSetRemoved":true,...} and blocked_users:{deleted} still held its
  // member. The filter was preserving the very key it was there to help remove.
  //
  // This closes the window to "after the last command of the purge", which no
  // amount of ordering inside this function can shrink further. What stops a
  // write landing there at all is the deletion tombstone the caller writes
  // BEFORE this runs: the deleted account cannot reconnect, so it cannot issue a
  // block. See deleted-account.purge.ts.
  const ownDeletedLate = (await redis.del(ownKey)) > 0;
  const ownSetRemoved = ownDeletedEarly || ownDeletedLate;

  if (firstFailure) {
    // Partial cleanup is worse than a clean failure being reported, because the
    // caller logs an alarm on a throw and logs nothing on a success.
    throw new Error(
      `${failures} of the ${BLOCKED_USERS_PREFIX}* sets could not be cleaned ` +
        `(first error: ${firstFailure.message})`,
    );
  }

  return { ownSetRemoved, removedFromOtherSets, keysScanned, scanSteps };
}
