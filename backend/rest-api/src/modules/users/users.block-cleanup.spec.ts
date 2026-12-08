import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { promises as fs } from 'fs';
import Redis from 'ioredis';
import * as os from 'os';
import * as path from 'path';

import configuration from '../../config/configuration';
import { User } from '../../database/entities/user.entity';
import { purgeBlocksForDeletedAccount } from '../redis/blocked-users.purge';
import {
  purgeDeletedAccountFromRedis,
  tombstoneTtlSeconds,
  TOMBSTONE_FALLBACK_SECONDS,
  TOMBSTONE_MARGIN_SECONDS,
} from '../redis/deleted-account.purge';
import {
  AVAILABLE_LISTENERS_KEY,
  BLOCKED_USERS_PREFIX,
  blockedUsersKey,
  deletedAccountKey,
  FCM_TOKEN_PREFIX,
  GO_KEY_CONSTANT,
  GO_KEY_SOURCE,
  GO_MATCHER_SOURCE,
  GO_MIRRORED_KEYS,
  LISTENER_PREFIX,
  SHARE_DECLINED_PREFIX,
  SHARE_PREFIX,
  SHARE_QUEUE_KEY,
  TEXT_CAPABLE_LISTENERS_KEY,
  USER_CALL_PREFIX,
} from '../redis/redis-keys';
import {
  REDIS_CLIENT,
  REDIS_OPTIONS,
  RedisModule,
} from '../redis/redis.module';
import { UsersModule } from './users.module';
import { UsersService } from './users.service';

/**
 * Deleting an account must leave nothing of it in the block key space.
 *
 * REAL REDIS, NO MOCKS, NO SKIP PATH — and it runs the SHIPPED function,
 * imported from modules/redis/blocked-users.purge.ts, not a retyped copy. A test
 * that rewrites the thing it is checking tests only itself.
 *
 * Blocks are not in Postgres: the `blocks` table has no writer
 * (009_retention_comments.sql:161) and blocks live as one Redis SET per blocker,
 * written with no expiry on purpose (ws-signaling client.go:310-317). So
 * deleting the users row reached none of them, and two things survived every
 * deletion indefinitely: the deleted account's own list, and the deleted id
 * sitting inside other people's lists. Each surviving pair is a durable record
 * that one anonymous account refused contact with another, outliving both.
 *
 * WHY THERE IS NO `if (!redisAvailable) return` IN THIS FILE: a spec that skips
 * when its dependency is absent goes green in CI, nobody looks, and the next
 * regression ships. If Redis is not there, these tests FAIL, loudly, with the
 * command that fixes it.
 */

/**
 * A THROWAWAY server, and a db index PER JEST WORKER, because beforeEach calls
 * FLUSHDB and then asserts the database is empty.
 *
 * The db index used to be a hard-coded 9, which made two runs sharing one Redis
 * corrupt each other: a second worker's FLUSHDB lands between this one's flush
 * and its dbsize check, or its fixture keys show up in this one's SCAN.
 * Measured: ten runs of this spec in five concurrent pairs failed once, at
 * `expect(await redis.dbsize()).toBe(0)` — Received: 1 — and a full-suite run
 * contaminated by stragglers failed with a WRONGTYPE leaking across processes. A
 * flaky red on a privacy guard is how the guard ends up skipped, so the index is
 * derived from JEST_WORKER_ID (1-based, so this takes 9, 10, 11, ...).
 *
 * Point REDIS_TEST_URL at a scratch server or do not set it; it deliberately
 * does NOT fall back to REDIS_URL, which in a deployed environment is the real
 * one. A URL given explicitly keeps its own db — that is the caller's choice.
 */
const TEST_DB = 8 + Number(process.env.JEST_WORKER_ID ?? 1);
const TEST_URL =
  process.env.REDIS_TEST_URL ?? `redis://127.0.0.1:6380/${TEST_DB}`;
const START_REDIS =
  "redis-server --port 6380 --daemonize yes --save '' --appendonly no";

/**
 * PRODUCTION'S OWN OPTIONS, with one addition that is not about behaviour:
 * disconnectTimeout bounds how long ioredis waits for a graceful close before
 * destroying the socket (AbstractConnector.disconnect), and its 2s default is a
 * live timer that keeps jest's worker from exiting after the last test — which
 * reads as "Jest did not exit" and buries real open-handle warnings. Nothing
 * under test here depends on it.
 */
const SPEC_OPTIONS = { ...REDIS_OPTIONS, disconnectTimeout: 1 };

/** Repo root, from this file: users -> modules -> src -> rest-api -> backend. */
const REPO_ROOT = path.resolve(__dirname, '../../../../..');

/** Fixed ids, so a failure names a key you can go and look at. */
const DELETED = 'dddddddd-0000-4000-8000-00000000dead';
const ALICE = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const BOB = 'bbbbbbbb-0000-4000-8000-0000000000b2';
const CAROL = 'cccccccc-0000-4000-8000-0000000000c3';
const DAVE = 'eeeeeeee-0000-4000-8000-0000000000d4';
/** A key under another prefix entirely, to prove the SCAN does not go wide. */
const UNRELATED_KEY = `fcm_token:${CAROL}`;

describe('a deleted account leaves nothing in the Redis block key space', () => {
  let redis: Redis;

  /**
   * A connection that is PROVEN to be up before any test runs, with production's
   * own options. connect() is awaited rather than relying on the first command:
   * these options bound their retries, so a command issued against a dead server
   * fails in its own way, and a dead server must read as a dead server here and
   * not as a failing assertion in whichever test ran first.
   */
  async function connectTestRedis(): Promise<Redis> {
    const client = new Redis(TEST_URL, SPEC_OPTIONS);
    // ioredis would otherwise print its own unhandled-error noise over the
    // failure message below.
    client.on('error', () => undefined);
    try {
      await client.connect();
      const pong = await client.ping();
      if (pong !== 'PONG') {
        throw new Error(`PING answered ${JSON.stringify(pong)}, not PONG`);
      }
    } catch (err) {
      client.disconnect();
      throw new Error(
        `no Redis at ${TEST_URL}: ${(err as Error).message}. These specs do ` +
          `not skip — a block that outlives a deleted account is exactly the ` +
          `kind of thing a skipped spec ships. Start one with:\n  ${START_REDIS}`,
      );
    }
    return client;
  }

  beforeAll(async () => {
    redis = await connectTestRedis();
  });

  afterAll(async () => {
    if (redis?.status === 'ready') {
      await redis.flushdb();
    }
    redis?.disconnect();
  });

  beforeEach(async () => {
    await redis.flushdb();
    // The flush worked, so "the key is absent" below cannot be left over from
    // the previous test.
    //
    // AND IF IT DID NOT, SAY WHY. A bare `expect(dbsize).toBe(0)` here read as
    // "Expected: 0, Received: 1" with no hint, which is what the measured
    // cross-run flake looked like: two jest runs sharing one Redis, one
    // FLUSHDBing between the other's flush and its check, or leaking a
    // WRONGTYPE fixture key into the other's sweep. This spec needs EXCLUSIVE
    // use of its logical database — it flushes the whole thing, and the purge
    // SCANs the whole keyspace, so it cannot be isolated by key prefix. Within
    // one jest run the db is derived per worker and cannot collide; two
    // CONCURRENT runs against one server still conflict, and now say so instead
    // of flaking.
    const size = await redis.dbsize();
    if (size !== 0) {
      throw new Error(
        `${TEST_URL} was not empty (${size} key(s)) immediately after FLUSHDB. ` +
          `Something else is writing to this database right now — almost ` +
          `certainly another run of this spec, or a stray process, sharing the ` +
          `same server and db index. This spec needs exclusive use of its db: ` +
          `give the other run its own with REDIS_TEST_URL, e.g. ` +
          `REDIS_TEST_URL=redis://127.0.0.1:6380/15. Do NOT make this spec ` +
          `tolerate leftovers: it would then pass on a database it never ` +
          `actually cleaned.`,
      );
    }
  });

  /** Seed one blocker's list, straight into Redis, bypassing everything. */
  async function block(blocker: string, ...blocked: string[]): Promise<void> {
    await redis.sadd(blockedUsersKey(blocker), ...blocked);
  }

  async function members(blocker: string): Promise<string[]> {
    return (await redis.smembers(blockedUsersKey(blocker))).sort();
  }

  // ------------------------------------------------------------------
  // The key schema is owned by the OTHER service.
  // ------------------------------------------------------------------
  describe('the cross-language check on the key prefix', () => {
    let goSource: string;
    let matcherSource: string;

    async function readGo(rel: string): Promise<string> {
      const file = path.join(REPO_ROOT, rel);
      try {
        return await fs.readFile(file, 'utf8');
      } catch (err) {
        throw new Error(
          `could not read ${file}: ${(err as Error).message}. That file owns ` +
            `the block key schema; if it has moved, this cleanup is scanning a ` +
            `prefix on nothing but faith.`,
        );
      }
    }

    beforeAll(async () => {
      goSource = await readGo(GO_KEY_SOURCE);
      matcherSource = await readGo(GO_MATCHER_SOURCE);
      expect(goSource.length).toBeGreaterThan(0);
      expect(matcherSource.length).toBeGreaterThan(0);
    });

    it('every prefix this side composes a key from matches its Go constant', () => {
      // The single-prefix test below is the historical one. This covers the rest
      // of the key space the purge now touches — the tombstone the signalling
      // service reads at admission, the matching-surface keys, fcm_token — so
      // adding a key on this side without finding its Go constant fails here
      // rather than drifting quietly.
      expect(GO_MIRRORED_KEYS.length).toBeGreaterThanOrEqual(7);
      for (const { goConstant, value } of GO_MIRRORED_KEYS) {
        const found = new RegExp(`\\b${goConstant}\\s*=\\s*"([^"]*)"`).exec(
          goSource,
        );
        expect({ goConstant, found: found?.[1] }).toEqual({
          goConstant,
          found: value,
        });
      }
    });

    it('the matcher still ASKS whether a block exists, in both directions', () => {
      // WITHOUT THIS, PREFIX AGREEMENT PROVES NOTHING. A block that is written
      // and never read is not a block, and the change that would actually
      // disable blocking is the matcher stopping its two IsUserBlocked calls —
      // which the client.go-only checks cannot see. matcher.go:243 asks whether
      // the LISTENER blocked the sharer, :253 whether the SHARER blocked the
      // listener; one direction alone would silently half-disable it.
      const calls = matcherSource.match(/IsUserBlocked\(/g) ?? [];
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(matcherSource).toMatch(
        /IsUserBlocked\(ctx,\s*listenerID,\s*share\.SharerID\)/,
      );
      expect(matcherSource).toMatch(
        /IsUserBlocked\(ctx,\s*share\.SharerID,\s*listenerID\)/,
      );
    });

    it(`${GO_KEY_CONSTANT} in the Go service is still the prefix this side uses`, () => {
      // THE REQUIRED DELIVERABLE. Two services write one key space from two
      // hand-copied strings, and a rename on the Go side would leave this
      // cleanup scanning a prefix nothing uses: deleting nothing, reporting
      // success, and the blocks would quietly go back to outliving the accounts
      // they name. So a rename in Go fails the Node suite instead.
      const found = new RegExp(
        `${GO_KEY_CONSTANT}\\s*=\\s*"([^"]*)"`,
      ).exec(goSource);
      expect(found).not.toBeNull();
      expect(found![1]).toBe(BLOCKED_USERS_PREFIX);
    });

    it('and the Go writer still builds its key out of that constant', () => {
      // The constant could survive a change that stopped using it. This is the
      // writer (client.go BlockUser) and the reader (IsUserBlocked); if either
      // stops composing its key from the constant, the constant proves nothing.
      expect(goSource).toMatch(
        new RegExp(`SAdd\\(ctx, ${GO_KEY_CONSTANT}\\+\\w+,`),
      );
      expect(goSource).toMatch(
        new RegExp(`SIsMember\\(ctx, ${GO_KEY_CONSTANT}\\+\\w+,`),
      );
    });
  });

  // ------------------------------------------------------------------
  // Both halves, against a real server.
  // ------------------------------------------------------------------
  describe('the shipped purge', () => {
    it('(a) removes the deleted account\'s own list of everyone it blocked', async () => {
      await block(DELETED, ALICE, BOB);

      // THE FIXTURE, ASSERTED FIRST. Without this, a purge that did nothing
      // reads identically to one that worked, because both end with the key
      // absent.
      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(1);
      expect(await members(DELETED)).toEqual([ALICE, BOB].sort());

      const result = await purgeBlocksForDeletedAccount(redis, DELETED);

      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(0);
      expect(result.ownSetRemoved).toBe(true);
    });

    it('(b) removes the deleted id from every other list, however many there are', async () => {
      // THE MANY-BLOCKERS CASE. Three people had blocked this account, and each
      // of them had blocked somebody else too.
      await block(ALICE, DELETED, BOB);
      await block(BOB, DELETED, CAROL);
      await block(CAROL, DELETED, DAVE);

      for (const blocker of [ALICE, BOB, CAROL]) {
        expect(
          await redis.sismember(blockedUsersKey(blocker), DELETED),
        ).toBe(1);
      }

      const result = await purgeBlocksForDeletedAccount(redis, DELETED);

      for (const blocker of [ALICE, BOB, CAROL]) {
        expect(
          await redis.sismember(blockedUsersKey(blocker), DELETED),
        ).toBe(0);
      }
      expect(result.removedFromOtherSets).toBe(3);

      // and every blocker's OTHER block is still standing. Someone who blocked
      // two people has not been un-blocked from the one who is still here.
      expect(await members(ALICE)).toEqual([BOB]);
      expect(await members(BOB)).toEqual([CAROL]);
      expect(await members(CAROL)).toEqual([DAVE]);
    });

    it('leaves a block that has nothing to do with the deleted account alone', async () => {
      // THE TEST THAT PROVES THIS IS NOT A FLUSH. The purge has real work to do
      // in the same database — both halves — so "it did nothing" is not an
      // explanation for Carol surviving.
      await block(DELETED, ALICE);
      await block(ALICE, DELETED);
      await block(CAROL, DAVE);
      await redis.set(UNRELATED_KEY, 'a-token');

      expect(await members(CAROL)).toEqual([DAVE]);
      expect(await redis.exists(UNRELATED_KEY)).toBe(1);

      const result = await purgeBlocksForDeletedAccount(redis, DELETED);

      // It did the work...
      expect(result.ownSetRemoved).toBe(true);
      expect(result.removedFromOtherSets).toBe(1);
      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(0);
      expect(await members(ALICE)).toEqual([]);

      // ...and Carol's block on Dave, which names neither of them, is exactly
      // as it was. Carol did not get put back in contact with anyone.
      expect(await redis.exists(blockedUsersKey(CAROL))).toBe(1);
      expect(await members(CAROL)).toEqual([DAVE]);
      // A key under another prefix is not even looked at.
      expect(await redis.get(UNRELATED_KEY)).toBe('a-token');
    });

    it('reports what it did, so a run that changed nothing cannot read as one that worked', async () => {
      await block(DELETED, ALICE);
      await block(ALICE, DELETED);

      const first = await purgeBlocksForDeletedAccount(redis, DELETED);
      expect(first.ownSetRemoved).toBe(true);
      expect(first.removedFromOtherSets).toBe(1);

      // Second pass over the same, now-clean database. Same code, nothing left
      // to do, and it says so rather than reporting the same success.
      // A stranger's set, so "it still looked" has something to see.
      await block(CAROL, DAVE);

      const second = await purgeBlocksForDeletedAccount(redis, DELETED);
      expect(second.ownSetRemoved).toBe(false);
      expect(second.removedFromOtherSets).toBe(0);
      // IT STILL LOOKED. `scanSteps >= 1` used to stand here and could not
      // fail — the sweep is a do/while, so it is at least 1 for every input,
      // including an empty database. keysScanned is the honest witness: the one
      // blocked_users:* key that remains came back from SCAN, so a sweep that
      // was skipped entirely would read 0.
      expect(second.keysScanned).toBe(1);
      expect(second.scanSteps).toBe(1);
    });

    it('normalises an upper-cased uuid instead of silently cleaning nothing', async () => {
      // UUID_RE is case-insensitive but Redis keys and set members are not, so
      // an upper-cased id used to compose a key that does not exist: nothing
      // cleaned, nothing thrown, and deleteAccount logging a successful purge.
      // Measured before the fix: purge(UPPERCASE) returned
      // {ownSetRemoved:false, removedFromOtherSets:0} with both halves intact.
      await block(DELETED, ALICE);
      await block(ALICE, DELETED);
      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(1);

      const result = await purgeBlocksForDeletedAccount(
        redis,
        DELETED.toUpperCase(),
      );

      expect(result.ownSetRemoved).toBe(true);
      expect(result.removedFromOtherSets).toBe(1);
      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(0);
      expect(await members(ALICE)).toEqual([]);
    });

    it('removes an own set that is re-created WHILE the sweep is running', async () => {
      // THE RACE THE ownKey FILTER USED TO LOSE. The own set was deleted before
      // the sweep, and the sweep then skipped ownKey by name — so a set
      // re-created at any point during a multi-step sweep was seen, skipped and
      // LEFT, while the result still said ownSetRemoved and deleteAccount
      // logged success. Measured before the fix: 4,000 filler keys (8 steps),
      // own set re-added 3ms in, result {"ownSetRemoved":true,...}, and
      // blocked_users:{deleted} still holding its member afterwards.
      const filler = redis.pipeline();
      for (let i = 0; i < 4000; i += 1) {
        filler.sadd(`${BLOCKED_USERS_PREFIX}filler-${i}`, BOB);
      }
      await filler.exec();
      await block(DELETED, ALICE);
      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(1);

      // A SECOND connection, so the write lands between the sweep's own round
      // trips rather than after all of them.
      const intruder = await connectTestRedis();
      const racer = setTimeout(() => {
        void intruder.sadd(blockedUsersKey(DELETED), CAROL);
      }, 3);

      const result = await purgeBlocksForDeletedAccount(redis, DELETED);
      clearTimeout(racer);
      // The fixture has to have actually taken more than one step, or the race
      // had no window and this test proves nothing.
      expect(result.scanSteps).toBeGreaterThan(1);
      // Let a write that was already in flight land before the final check.
      await new Promise((res) => setTimeout(res, 150));
      intruder.disconnect();

      expect(await redis.smembers(blockedUsersKey(DELETED))).toEqual([]);
      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(0);
    });

    it('uses SCAN, not KEYS: a full pass over many keys takes more than one step', async () => {
      // COUNT is 500, so 2,000 keys cannot come back in a single step unless
      // somebody has swapped the cursor scan for a KEYS on a shared Redis.
      const pipeline = redis.pipeline();
      for (let i = 0; i < 2000; i += 1) {
        pipeline.sadd(`${BLOCKED_USERS_PREFIX}filler-${i}`, DELETED);
      }
      await pipeline.exec();
      expect(await redis.dbsize()).toBe(2000);

      const result = await purgeBlocksForDeletedAccount(redis, DELETED);

      expect(result.removedFromOtherSets).toBe(2000);
      expect(result.scanSteps).toBeGreaterThan(1);
    });

    it('finishes the sweep and THEN reports a key it could not clean', async () => {
      // Nothing should ever put a non-set under this prefix — only the Go
      // service writes here, and only with SADD — but if something did, the
      // SREM against it answers WRONGTYPE. The purge must not treat that as
      // success (the block records it could not reach are exactly what this is
      // for) and must not abandon the rest of the sweep either.
      await block(ALICE, DELETED);
      await redis.set(`${BLOCKED_USERS_PREFIX}wrong-type`, 'not-a-set');

      await expect(
        purgeBlocksForDeletedAccount(redis, DELETED),
      ).rejects.toThrow(/could not be cleaned/);

      // Alice's list was still cleaned on the way past.
      expect(await members(ALICE)).toEqual([]);
    });

    it('refuses an id that is not a uuid, and touches nothing', async () => {
      await block(ALICE, DELETED);

      await expect(
        purgeBlocksForDeletedAccount(redis, '../../etc'),
      ).rejects.toThrow('not a uuid');

      expect(await members(ALICE)).toEqual([DELETED]);
    });
  });

  // ------------------------------------------------------------------
  // The ORDER: a block may only be erased once the account cannot be matched.
  // ------------------------------------------------------------------
  describe('the deleted account is taken out of play before its blocks go', () => {
    it('writes the tombstone the signalling service reads at admission', async () => {
      expect(await redis.exists(deletedAccountKey(DELETED))).toBe(0);

      const result = await purgeDeletedAccountFromRedis(redis, DELETED, '15m');

      // WHY THIS KEY DECIDES WHETHER ERASING A BLOCK IS SAFE: ws-signaling
      // admits a websocket on a valid JWT signature with a non-empty subject
      // and reads no database (internal/handlers/websocket.go), so a deleted
      // account's token stays usable for the rest of its life. Without this key
      // it could reconnect, re-enter the listener pool, and be matched with the
      // person whose block the sweep below has just removed.
      expect(await redis.exists(deletedAccountKey(DELETED))).toBe(1);
      expect(await redis.get(deletedAccountKey(DELETED))).toBe('1');

      // AND IT EXPIRES. A permanent key would be its own durable record of who
      // once existed — the thing this cleanup is for.
      const ttl = await redis.ttl(deletedAccountKey(DELETED));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(15 * 60 + TOMBSTONE_MARGIN_SECONDS);
      expect(result.tombstoneTtlSeconds).toBe(15 * 60 + TOMBSTONE_MARGIN_SECONDS);
    });

    it('covers the configured token lifetime, however it is written', () => {
      // The tombstone's TTL comes from the SAME value that sets the token's, so
      // raising JWT_EXPIRES_IN cannot leave a window it no longer covers.
      expect(tombstoneTtlSeconds('15m')).toBe(900 + TOMBSTONE_MARGIN_SECONDS);
      expect(tombstoneTtlSeconds('2h')).toBe(7200 + TOMBSTONE_MARGIN_SECONDS);
      expect(tombstoneTtlSeconds('7d')).toBe(604800 + TOMBSTONE_MARGIN_SECONDS);
      expect(tombstoneTtlSeconds('30')).toBe(30 + TOMBSTONE_MARGIN_SECONDS);
      expect(tombstoneTtlSeconds(45)).toBe(45 + TOMBSTONE_MARGIN_SECONDS);
      // A longer token means a longer tombstone, never a shorter one.
      expect(tombstoneTtlSeconds('1h')).toBeGreaterThan(
        tombstoneTtlSeconds('15m'),
      );
      // AND AN UNRECOGNISED VALUE FAILS LONG, NOT SHORT. Guessing short would
      // reopen the window; guessing long costs one small key for a day.
      for (const bad of ['', 'soon', undefined, null, 0, -5, '0m', {}]) {
        expect(tombstoneTtlSeconds(bad)).toBe(TOMBSTONE_FALLBACK_SECONDS);
      }
      expect(TOMBSTONE_FALLBACK_SECONDS).toBeGreaterThan(
        tombstoneTtlSeconds('15m'),
      );
    });

    it('evicts the account from the matching surface, which the block purge alone left behind', async () => {
      // Measured against the shipped purge before this existed: after a clean
      // block purge the deleted id was STILL in available_listeners and
      // listeners_text_capable, and still had a live fcm_token. Those are
      // exactly the keys that keep it eligible for pairing once the block is
      // gone. ws-signaling clears them on a graceful disconnect (hub.go), so
      // they survive an account deleted while its socket is anything but
      // cleanly closed.
      await redis.sadd(AVAILABLE_LISTENERS_KEY, DELETED, ALICE);
      await redis.sadd(TEXT_CAPABLE_LISTENERS_KEY, DELETED, ALICE);
      await redis.set(`${LISTENER_PREFIX}${DELETED}`, '{}');
      await redis.set(`${USER_CALL_PREFIX}${DELETED}`, 'call-1');
      await redis.set(`${FCM_TOKEN_PREFIX}${DELETED}`, 'a-push-token');
      await block(ALICE, DELETED);

      expect(await redis.sismember(AVAILABLE_LISTENERS_KEY, DELETED)).toBe(1);
      expect(await redis.sismember(TEXT_CAPABLE_LISTENERS_KEY, DELETED)).toBe(1);

      const result = await purgeDeletedAccountFromRedis(redis, DELETED, '15m');

      expect(await redis.sismember(AVAILABLE_LISTENERS_KEY, DELETED)).toBe(0);
      expect(await redis.sismember(TEXT_CAPABLE_LISTENERS_KEY, DELETED)).toBe(0);
      expect(await redis.exists(`${LISTENER_PREFIX}${DELETED}`)).toBe(0);
      expect(await redis.exists(`${USER_CALL_PREFIX}${DELETED}`)).toBe(0);
      expect(await redis.exists(`${FCM_TOKEN_PREFIX}${DELETED}`)).toBe(0);
      expect(result.wasAvailableListener).toBe(true);
      expect(result.wasTextCapableListener).toBe(true);
      expect(result.perUserKeysRemoved).toBe(3);

      // ...and ALICE, who is a live account, is still available and still
      // text-capable. An eviction that cleared the sets would pass the four
      // assertions above.
      expect(await redis.sismember(AVAILABLE_LISTENERS_KEY, ALICE)).toBe(1);
      expect(await redis.sismember(TEXT_CAPABLE_LISTENERS_KEY, ALICE)).toBe(1);
      // The blocks went too, after all of that.
      expect(await members(ALICE)).toEqual([]);
    });

    it('LEAVES THE BLOCKS ALONE if it cannot take the account out of play first', async () => {
      // THE SAFE FAILURE, and the one direction this must never get wrong. A
      // block that outlives its account is a privacy defect; a block erased
      // while the account can still be matched is a safety one. So if the
      // tombstone or the eviction fails, the sweep does not run.
      await block(DELETED, ALICE);
      await block(ALICE, DELETED);

      // A set where the eviction expects a string: DEL is fine, but SREM
      // against available_listeners is not what breaks — so break the one that
      // can. listener:{id} is DEL'd, and DEL never WRONGTYPEs; available_listeners
      // is SREM'd, so making IT a string is what produces a real pipeline error.
      await redis.del(AVAILABLE_LISTENERS_KEY);
      await redis.set(AVAILABLE_LISTENERS_KEY, 'not-a-set');

      await expect(
        purgeDeletedAccountFromRedis(redis, DELETED, '15m'),
      ).rejects.toThrow(/left in place on purpose/);

      // BOTH HALVES STILL THERE. That is the point.
      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(1);
      expect(await redis.sismember(blockedUsersKey(ALICE), DELETED)).toBe(1);
    });

    it('removes the pending share the tombstone cannot reach', async () => {
      // A SHARE NEEDS NO CONNECTION TO STAY MATCHABLE. processQueue
      // (matcher.go:115-198) checks only ExpiresAt and RetryCount, and
      // findListener (matcher.go:234) checks connectivity for the LISTENER
      // only — never for the sharer. So a share belonging to an account deleted
      // seconds ago is still popped and offered to listeners for the rest of
      // its life, and the listener who blocked that account no longer has the
      // block that would have skipped it. Refusing admission cannot help: there
      // is no connection to refuse.
      const mine = 'share-of-the-deleted';
      const theirs = 'share-of-a-stranger';
      await redis.set(
        `${SHARE_PREFIX}${mine}`,
        JSON.stringify({
          id: mine,
          sharerId: DELETED,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        }),
      );
      await redis.sadd(`${SHARE_DECLINED_PREFIX}${mine}`, CAROL);
      await redis.zadd(SHARE_QUEUE_KEY, 1, mine);
      await redis.set(
        `${SHARE_PREFIX}${theirs}`,
        JSON.stringify({ id: theirs, sharerId: CAROL }),
      );
      await redis.zadd(SHARE_QUEUE_KEY, 2, theirs);
      await block(ALICE, DELETED);

      expect(await redis.zscore(SHARE_QUEUE_KEY, mine)).toBe('1');

      const result = await purgeDeletedAccountFromRedis(redis, DELETED, '15m');

      expect(await redis.exists(`${SHARE_PREFIX}${mine}`)).toBe(0);
      expect(await redis.exists(`${SHARE_DECLINED_PREFIX}${mine}`)).toBe(0);
      // AND OUT OF THE QUEUE. A queue entry whose share: key is gone is a share
      // the matcher pops, fails to load, and logs about forever.
      expect(await redis.zscore(SHARE_QUEUE_KEY, mine)).toBeNull();
      expect(result.pendingSharesRemoved).toBe(1);

      // ...and the stranger's share is untouched, so this is not a flush.
      expect(await redis.exists(`${SHARE_PREFIX}${theirs}`)).toBe(1);
      expect(await redis.zscore(SHARE_QUEUE_KEY, theirs)).toBe('2');
      expect(result.sharesScanned).toBe(2);
    });

    it('LEAVES THE BLOCKS ALONE when a pending share cannot be read', async () => {
      // An unparseable share cannot be attributed, so it might be this
      // account's and might still be matchable. Same safe failure.
      await block(ALICE, DELETED);
      await redis.set(`${SHARE_PREFIX}corrupt`, 'not json at all');

      await expect(
        purgeDeletedAccountFromRedis(redis, DELETED, '15m'),
      ).rejects.toThrow(/left in place on purpose/);

      expect(await redis.sismember(blockedUsersKey(ALICE), DELETED)).toBe(1);
    });

    it('refuses an id that is not a uuid before writing any tombstone', async () => {
      await expect(
        purgeDeletedAccountFromRedis(redis, '../../etc', '15m'),
      ).rejects.toThrow('not a uuid');
      expect(await redis.dbsize()).toBe(0);
    });
  });

  // ------------------------------------------------------------------
  // Redis is unreachable.
  // ------------------------------------------------------------------
  describe('when Redis is unreachable', () => {
    /** Nothing listens here, and the options are production's own. */
    const DOWN_URL = 'redis://127.0.0.1:1';
    let down: Redis;

    beforeEach(() => {
      down = new Redis(DOWN_URL, SPEC_OPTIONS);
      down.on('error', () => undefined);
    });

    afterEach(() => {
      down?.disconnect();
    });

    it('the purge fails rather than reporting a cleanup it did not do', async () => {
      // REDIS_OPTIONS bounds its retries precisely so that this REJECTS instead
      // of waiting for a reconnect that may never come. A DELETE /users/me that
      // hangs is the worst available failure here: the row is already gone, so
      // the caller is held on a request whose outcome cannot change.
      await expect(
        purgeBlocksForDeletedAccount(down, DELETED),
      ).rejects.toThrow();
    });

    it('deleteAccount still answers success, and logs an ALARM a human would notice', async () => {
      const { svc, close } = await buildService(down);
      const logged = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        // The users row is already gone by the time the purge runs, so raising
        // would tell the caller the deletion failed when it did not — the same
        // trade the media purge already makes.
        await expect(svc.deleteAccount(DELETED)).resolves.toEqual({
          deleted: true,
        });

        const messages = logged.mock.calls.map((c) => String(c[0]));
        const alarm = messages.find((m) => m.includes('ALARM'));
        expect(alarm).toBeDefined();
        // It has to be actionable: which account, and that nothing will retry.
        expect(alarm).toContain(DELETED);
        expect(alarm).toContain('blocked_users:');
        expect(alarm).toMatch(/by hand/);
      } finally {
        logged.mockRestore();
        await close();
      }
    });
  });

  // ------------------------------------------------------------------
  // The wiring: deleteAccount itself, not just the purge function.
  // ------------------------------------------------------------------
  describe('deleteAccount, driven through UsersModule against real Redis', () => {
    it('cleans up both halves and leaves the unrelated block standing', async () => {
      await block(DELETED, ALICE, BOB);
      await block(ALICE, DELETED, BOB);
      await block(BOB, DELETED);
      await block(CAROL, DAVE);

      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(1);
      expect(await redis.sismember(blockedUsersKey(ALICE), DELETED)).toBe(1);
      expect(await redis.sismember(blockedUsersKey(BOB), DELETED)).toBe(1);
      expect(await members(CAROL)).toEqual([DAVE]);

      // A SECOND connection to the same db, not the one this spec asserts with:
      // closing the module disconnects whatever client it was given (RedisModule
      // .onModuleDestroy), and the assertions after close() still have to be
      // able to read the database.
      const serviceClient = await connectTestRedis();
      const { svc, close } = await buildService(serviceClient);
      try {
        await expect(svc.deleteAccount(DELETED)).resolves.toEqual({
          deleted: true,
        });
      } finally {
        await close();
      }

      // (a)
      expect(await redis.exists(blockedUsersKey(DELETED))).toBe(0);
      // (b), including a blocker whose set becomes empty and therefore vanishes
      expect(await redis.sismember(blockedUsersKey(ALICE), DELETED)).toBe(0);
      expect(await members(ALICE)).toEqual([BOB]);
      expect(await redis.exists(blockedUsersKey(BOB))).toBe(0);
      // and the stranger's block is untouched
      expect(await members(CAROL)).toEqual([DAVE]);
    });

    it('takes the account off the matching surface in the same deletion', async () => {
      // The whole-request version of the ordering argument: whatever made this
      // account matchable is gone by the time its blocks are, so the erased
      // block has nothing left to protect anyone from.
      await redis.sadd(AVAILABLE_LISTENERS_KEY, DELETED);
      await redis.sadd(TEXT_CAPABLE_LISTENERS_KEY, DELETED);
      await block(ALICE, DELETED);

      expect(await redis.sismember(AVAILABLE_LISTENERS_KEY, DELETED)).toBe(1);
      expect(await redis.exists(deletedAccountKey(DELETED))).toBe(0);

      const serviceClient = await connectTestRedis();
      const { svc, close } = await buildService(serviceClient);
      try {
        await expect(svc.deleteAccount(DELETED)).resolves.toEqual({
          deleted: true,
        });
      } finally {
        await close();
      }

      expect(await redis.sismember(AVAILABLE_LISTENERS_KEY, DELETED)).toBe(0);
      expect(await redis.sismember(TEXT_CAPABLE_LISTENERS_KEY, DELETED)).toBe(0);
      // and the signalling service will refuse its remaining token
      expect(await redis.exists(deletedAccountKey(DELETED))).toBe(1);
      expect(await redis.ttl(deletedAccountKey(DELETED))).toBeGreaterThan(0);
      expect(await members(ALICE)).toEqual([]);
    });
  });

  // ------------------------------------------------------------------
  // Where the production client actually points.
  // ------------------------------------------------------------------
  describe('the RedisModule factory', () => {
    /**
     * THE BRANCH NOTHING USED TO TEST, AND IT WAS BROKEN.
     * configuration.ts gave redis.url the non-empty default
     * 'redis://localhost:6379', so redis.module.ts's `url ? ... : host/port`
     * ternary always took the URL branch and the host/port branch was dead
     * code. Both compose files give the rest-api container REDIS_HOST=redis +
     * REDIS_PORT=6379 and no REDIS_URL, and neither service block has an
     * env_file — so the client dialled localhost:6379 inside the container,
     * where nothing listens, and the block purge was a no-op in every shipped
     * deployment. Measured: with REDIS_HOST=127.0.0.1 REDIS_PORT=6380 and a
     * reachable Redis on 6380 holding both halves of a block, the client
     * reported host=localhost port=6379 and the purge returned a CLEAN SUCCESS
     * having removed nothing.
     *
     * No spec exercised this factory's URL resolution at all: the specs either
     * override REDIS_CLIENT or assert nothing about where it points.
     */
    async function clientFor(
      env: Record<string, string | undefined>,
    ): Promise<{ host?: string; port?: number; close: () => Promise<void> }> {
      const saved = { ...process.env };
      Object.assign(process.env, env);
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete process.env[k];
      }
      try {
        const built = await Test.createTestingModule({
          imports: [
            ConfigModule.forRoot({
              isGlobal: true,
              load: [configuration],
              ignoreEnvFile: true,
            }),
            RedisModule,
          ],
        }).compile();
        const client = built.get<Redis>(REDIS_CLIENT);
        const opts = client.options as { host?: string; port?: number };
        return {
          host: opts.host,
          port: opts.port,
          close: async () => {
            await built.close();
            client.disconnect();
          },
        };
      } finally {
        process.env = saved;
      }
    }

    it('honours REDIS_HOST/REDIS_PORT when REDIS_URL is unset, as both compose files configure it', async () => {
      const c = await clientFor({
        NODE_ENV: 'development',
        REDIS_URL: undefined,
        REDIS_HOST: 'redis',
        REDIS_PORT: '6399',
      });
      try {
        expect({ host: c.host, port: c.port }).toEqual({
          host: 'redis',
          port: 6399,
        });
      } finally {
        await c.close();
      }
    });

    it('prefers REDIS_URL when it is set', async () => {
      const c = await clientFor({
        NODE_ENV: 'development',
        REDIS_URL: 'redis://redis-from-url:6390',
        REDIS_HOST: 'ignored-host',
        REDIS_PORT: '6399',
      });
      try {
        expect({ host: c.host, port: c.port }).toEqual({
          host: 'redis-from-url',
          port: 6390,
        });
      } finally {
        await c.close();
      }
    });

    it('refuses to build a client under NODE_ENV=test without REDIS_TEST_URL', async () => {
      // So the next spec that builds UsersModule cannot inherit the hazard that
      // users.service.spec.ts had: a real client, pointed at a real server, run
      // by `npm test`.
      const saved = { ...process.env };
      process.env.NODE_ENV = 'test';
      delete process.env.REDIS_TEST_URL;
      process.env.REDIS_URL = 'redis://a-real-looking-server:6379';
      try {
        await expect(
          Test.createTestingModule({
            imports: [
              ConfigModule.forRoot({
                isGlobal: true,
                load: [configuration],
                ignoreEnvFile: true,
              }),
              RedisModule,
            ],
          }).compile(),
        ).rejects.toThrow(/REDIS_TEST_URL/);
      } finally {
        process.env = saved;
      }
    });
  });

  /**
   * A real UsersService, resolved out of the real UsersModule so that the DI
   * wiring (RedisModule -> REDIS_CLIENT -> UsersService) is part of what is
   * under test. Only the two things this spec is not about are replaced: the
   * users repository, and the Redis connection, which is pointed at the test
   * server instead of the configured one.
   */
  async function buildService(
    client: Redis,
  ): Promise<{ svc: UsersService; close: () => Promise<void> }> {
    const mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'block-purge-'));
    process.env.MEDIA_ROOT = mediaRoot;

    const repo = {
      delete: jest.fn(async () => ({ affected: 1, raw: [] })),
      manager: { query: jest.fn(async () => []) },
    };

    const built: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
        PassportModule.register({ defaultStrategy: 'jwt' }),
        UsersModule,
      ],
    })
      .overrideProvider(getRepositoryToken(User))
      .useValue(repo)
      .overrideProvider(REDIS_CLIENT)
      .useValue(client)
      .compile();

    return {
      svc: built.get(UsersService),
      close: async () => {
        await built.close();
        // Belt and braces: RedisModule.onModuleDestroy disconnects the client it
        // was given, and a leaked socket keeps jest's worker alive.
        client.disconnect();
        delete process.env.MEDIA_ROOT;
        await fs.rm(mediaRoot, { recursive: true, force: true });
      },
    };
  }
});
