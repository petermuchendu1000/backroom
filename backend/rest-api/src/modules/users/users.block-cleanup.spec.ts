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
  BLOCKED_USERS_PREFIX,
  blockedUsersKey,
  GO_KEY_CONSTANT,
  GO_KEY_SOURCE,
} from '../redis/redis-keys';
import { REDIS_CLIENT, REDIS_OPTIONS } from '../redis/redis.module';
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
 * A THROWAWAY server, and a db index this file owns, because beforeEach calls
 * FLUSHDB. Point REDIS_TEST_URL at a scratch server or do not set it; it
 * deliberately does NOT fall back to REDIS_URL, which in a deployed environment
 * is the real one.
 */
const TEST_URL = process.env.REDIS_TEST_URL ?? 'redis://127.0.0.1:6380/9';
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
    expect(await redis.dbsize()).toBe(0);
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

    beforeAll(async () => {
      const file = path.join(REPO_ROOT, GO_KEY_SOURCE);
      try {
        goSource = await fs.readFile(file, 'utf8');
      } catch (err) {
        throw new Error(
          `could not read ${file}: ${(err as Error).message}. That file owns ` +
            `the block key schema; if it has moved, this cleanup is scanning a ` +
            `prefix on nothing but faith.`,
        );
      }
      expect(goSource.length).toBeGreaterThan(0);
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
      const second = await purgeBlocksForDeletedAccount(redis, DELETED);
      expect(second.ownSetRemoved).toBe(false);
      expect(second.removedFromOtherSets).toBe(0);
      // It still looked: SCAN completed a full cursor cycle.
      expect(second.scanSteps).toBeGreaterThanOrEqual(1);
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
