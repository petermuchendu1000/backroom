import type Redis from 'ioredis';

import {
  purgeBlocksForDeletedAccount,
  type BlockPurgeResult,
} from './blocked-users.purge';
import {
  AVAILABLE_LISTENERS_KEY,
  deletedAccountKey,
  FCM_TOKEN_PREFIX,
  LISTENER_PREFIX,
  SCAN_COUNT_SHARES,
  SHARE_DECLINED_PREFIX,
  SHARE_MATCH,
  SHARE_PREFIX,
  SHARE_QUEUE_KEY,
  SHARE_SHARER_FIELD,
  TEXT_CAPABLE_LISTENERS_KEY,
  USER_CALL_PREFIX,
} from './redis-keys';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How long past an access token's own expiry the tombstone is kept.
 *
 * Clock skew between the API and the signalling service, plus the gap between a
 * token being minted and this key being read. Five minutes is far more than
 * either needs and costs one small key per deletion for that long.
 */
export const TOMBSTONE_MARGIN_SECONDS = 300;

/**
 * The tombstone TTL used when the configured token lifetime cannot be parsed.
 *
 * Deliberately long rather than short. A tombstone that outlives the token it
 * covers wastes one key; a tombstone that dies first reopens the window this
 * whole mechanism exists to close, so an unrecognised JWT_EXPIRES_IN must not
 * silently shorten it.
 */
export const TOMBSTONE_FALLBACK_SECONDS = 24 * 60 * 60;

/**
 * Seconds in a jsonwebtoken `expiresIn` value.
 *
 * jsonwebtoken accepts either a number of seconds or an ms-style string
 * ('15m', '2 h', '7d'). Only the forms that can actually appear in
 * config/configuration.ts are parsed; anything else returns null and the caller
 * uses the long fallback rather than guessing short.
 */
export function accessTokenLifetimeSeconds(expiresIn: unknown): number | null {
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
    return Math.ceil(expiresIn);
  }
  if (typeof expiresIn !== 'string') {
    return null;
  }
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i.exec(expiresIn);
  if (!m) {
    return null;
  }
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) {
    return null;
  }
  const unit = (m[2] ?? 's').toLowerCase();
  const perUnit: Record<string, number> = {
    ms: 1 / 1000,
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
  };
  return Math.ceil(n * perUnit[unit]);
}

/** The TTL to give a tombstone, from the configured access-token lifetime. */
export function tombstoneTtlSeconds(expiresIn: unknown): number {
  const lifetime = accessTokenLifetimeSeconds(expiresIn);
  return lifetime === null
    ? TOMBSTONE_FALLBACK_SECONDS
    : lifetime + TOMBSTONE_MARGIN_SECONDS;
}

export interface DeletedAccountPurgeResult {
  /** Seconds the tombstone will live. */
  tombstoneTtlSeconds: number;
  /** Was the id in available_listeners? */
  wasAvailableListener: boolean;
  /** Was the id in listeners_text_capable? */
  wasTextCapableListener: boolean;
  /** How many of listener:/user_call:/fcm_token: existed and were removed. */
  perUserKeysRemoved: number;
  /** Pending shares belonging to the deleted account that were removed. */
  pendingSharesRemoved: number;
  /** share:* keys SCAN handed back while looking for them. */
  sharesScanned: number;
  /** The block sweep. */
  blocks: BlockPurgeResult;
}

/**
 * Remove every pending share that belongs to this account.
 *
 * share: is keyed by share id, so the owner is a field in the JSON and there is
 * no key to compose — this has to look. There are never many: a share lives at
 * most ShareTTL (15 minutes, client.go) and only while its owner is waiting.
 *
 * Mirrors client.go DeleteShare exactly, including share_declined: and the
 * share_queue ZREM, because a queue entry whose share: key is gone is a share
 * the matcher pops, fails to load, and logs about forever.
 *
 * A share whose JSON will not parse is LEFT and reported, not guessed at: it
 * cannot be attributed to this account, and deleting other people's shares is a
 * worse outcome than leaving one behind.
 */
async function removePendingShares(
  redis: Redis,
  userId: string,
): Promise<{ removed: number; scanned: number; unparsed: number }> {
  let cursor = '0';
  let removed = 0;
  let scanned = 0;
  let unparsed = 0;

  do {
    const [next, keys] = await redis.scan(
      cursor,
      'MATCH',
      SHARE_MATCH,
      'COUNT',
      SCAN_COUNT_SHARES,
    );
    cursor = next;

    // share_declined:{id} also matches share:* — the prefixes overlap — so
    // filter it out rather than trying to JSON.parse a SET.
    const shareKeys = keys.filter(
      (k) => k.startsWith(SHARE_PREFIX) && !k.startsWith(SHARE_DECLINED_PREFIX),
    );
    if (shareKeys.length === 0) {
      continue;
    }
    scanned += shareKeys.length;

    const read = redis.pipeline();
    for (const key of shareKeys) {
      read.get(key);
    }
    const bodies = (await read.exec()) ?? [];

    const mine: string[] = [];
    bodies.forEach(([err, value], i) => {
      if (err || typeof value !== 'string') {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        unparsed += 1;
        return;
      }
      const sharer = (parsed as Record<string, unknown>)?.[SHARE_SHARER_FIELD];
      if (typeof sharer === 'string' && sharer.toLowerCase() === userId) {
        mine.push(shareKeys[i].slice(SHARE_PREFIX.length));
      }
    });

    if (mine.length === 0) {
      continue;
    }
    const del = redis.pipeline();
    for (const id of mine) {
      del.del(`${SHARE_PREFIX}${id}`);
      del.del(`${SHARE_DECLINED_PREFIX}${id}`);
      del.zrem(SHARE_QUEUE_KEY, id);
    }
    await del.exec();
    removed += mine.length;
  } while (cursor !== '0');

  return { removed, scanned, unparsed };
}

/**
 * Remove a deleted account from Redis, in the order that matters.
 *
 * ---------------------------------------------------------------------------
 * WHY THE ORDER IS THE WHOLE POINT
 *
 * Erasing a block is not obviously safe. The first version of this cleanup
 * argued that it was, on the grounds that the only reader is
 * IsUserBlocked(blockerId, blockedId) in matching/matcher.go:243,:253, which
 * "compares two LIVE, CONNECTED accounts", so an entry naming a deleted id can
 * never match either argument. That argument is false, and it was measured to
 * be false:
 *
 *   - "connected" in the matcher means "has a websocket", not "has a database
 *     row". internal/handlers/websocket.go admits a client on a valid JWT
 *     signature with a non-empty subject and reads no database at all, so for
 *     the remaining life of an already-issued token (JWT_EXPIRES_IN, 15 minutes
 *     by default) a deleted account could reconnect and re-enter the pool.
 *     Measured: the production validator admitted a token whose sub was a
 *     deleted uuid.
 *   - matcher.go:234 checks connectivity for the LISTENER only, never for the
 *     sharer, and processQueue only checks ExpiresAt and RetryCount — so a
 *     pending share from an account deleted seconds ago stays matchable.
 *   - so the block that WOULD have skipped the pairing had just been deleted by
 *     this very cleanup. Measured cross-process against one real Redis: the
 *     shipped Go writer seeded alice -> deleted, the shipped Node purge ran, and
 *     the shipped Go reader then answered IsUserBlocked(alice, deleted) = false.
 *
 * And a purge that runs once, at deletion, cannot be the end of it either: the
 * same still-valid token let the deleted account write its own list straight
 * back, and a peer hitting report-and-block (hub.go:1170) put the deleted id
 * into THEIR list — both with no expiry, and nothing re-runs this.
 *
 * So the blocks are erased LAST, and only after the account has been made
 * unable to take part:
 *
 *   1. TOMBSTONE. deleted_account:{id}, read by the signalling service at
 *      admission (client.go IsAccountDeleted, handlers/websocket.go). The
 *      deleted account's remaining token stops being admitted, so it cannot
 *      rejoin the pool and cannot issue a new block. The key's TTL is the
 *      configured access-token lifetime plus a margin, because after that the
 *      token cannot be presented and a permanent key would itself be a durable
 *      record of who once existed.
 *   2. EVICT. The keys that make an id eligible for pairing, which the Go
 *      service clears on a graceful disconnect (hub.go) and which therefore
 *      survive an account deleted while its socket is anywhere but cleanly
 *      closed. INCLUDING its pending share, which the tombstone cannot reach:
 *      a share needs no connection to stay matchable, because processQueue
 *      checks only ExpiresAt and RetryCount and findListener checks
 *      connectivity for the listener alone.
 *   3. PURGE THE BLOCKS. Now there is nothing left for the erased block to
 *      protect anyone from.
 *
 * If step 1 or 2 fails, step 3 DOES NOT RUN: a thrown error here leaves the
 * blocks in place, which is the safe failure. A block that outlives its account
 * is a privacy defect; a block erased while the account can still be matched is
 * a safety one, and the second is worse.
 * ---------------------------------------------------------------------------
 *
 * WHAT THIS DELIBERATELY DOES NOT TOUCH. report:{id} (client.go:307, no expiry)
 * holds ReporterID, ReportedID and a BlockedUser flag, and is retained on
 * purpose as moderation evidence — client.go:300-305 argues the case. It is a
 * KNOWN exception, not an oversight: a record naming this account does outlive
 * it, under that decision. See the note on deleteAccount.
 */
export async function purgeDeletedAccountFromRedis(
  redis: Redis,
  rawUserId: string,
  jwtExpiresIn: unknown,
): Promise<DeletedAccountPurgeResult> {
  if (!UUID_RE.test(rawUserId)) {
    throw new Error('refusing to purge Redis state for an id that is not a uuid');
  }
  const userId = rawUserId.toLowerCase();

  // 1. STOP IT COMING BACK.
  const ttl = tombstoneTtlSeconds(jwtExpiresIn);
  await redis.set(deletedAccountKey(userId), '1', 'EX', ttl);

  // 2. TAKE IT OFF THE MATCHING SURFACE. One round trip.
  const evict = redis.pipeline();
  evict.srem(AVAILABLE_LISTENERS_KEY, userId);
  evict.srem(TEXT_CAPABLE_LISTENERS_KEY, userId);
  evict.del(`${LISTENER_PREFIX}${userId}`);
  evict.del(`${USER_CALL_PREFIX}${userId}`);
  // Not matching state, but the same class of leftover: a live push token for an
  // account that no longer exists. 30-day TTL (client.go SetFcmToken), so it
  // expires eventually; there is no reason to wait.
  evict.del(`${FCM_TOKEN_PREFIX}${userId}`);
  const evicted = (await evict.exec()) ?? [];

  const firstEvictError = evicted.find(([err]) => err)?.[0];
  if (firstEvictError) {
    // Do NOT fall through to the block purge. See the note above: leaving the
    // blocks standing is the safe failure.
    throw new Error(
      `could not evict the deleted account from the matching surface ` +
        `(${firstEvictError.message}); its blocks were left in place on purpose`,
    );
  }

  const reply = (i: number): number => Number(evicted[i]?.[1] ?? 0);

  // 2b. AND THE PENDING SHARE, which needs no connection to stay matchable and
  // which the tombstone therefore cannot reach.
  const shares = await removePendingShares(redis, userId);
  if (shares.unparsed > 0) {
    // Same safe failure as above: the blocks stay.
    throw new Error(
      `${shares.unparsed} pending share(s) could not be parsed, so a share ` +
        `belonging to this account may still be matchable; its blocks were ` +
        `left in place on purpose`,
    );
  }

  // 3. NOW the blocks.
  const blocks = await purgeBlocksForDeletedAccount(redis, userId);

  return {
    tombstoneTtlSeconds: ttl,
    wasAvailableListener: reply(0) === 1,
    wasTextCapableListener: reply(1) === 1,
    perUserKeysRemoved: reply(2) + reply(3) + reply(4),
    pendingSharesRemoved: shares.removed,
    sharesScanned: shares.scanned,
    blocks,
  };
}
