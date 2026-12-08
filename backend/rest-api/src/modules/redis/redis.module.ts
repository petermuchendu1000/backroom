import { Inject, Logger, Module, OnModuleDestroy } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import Redis, { RedisOptions } from 'ioredis';

/** Injection token for the one shared ioredis connection. */
export const REDIS_CLIENT = 'REDIS_CLIENT';

/**
 * The options this service's Redis connection runs with, exported so the specs
 * connect the way production does instead of inventing their own client.
 *
 * NOT the ioredis defaults, and each difference is load-bearing:
 *
 *   lazyConnect — nothing in the REST API talks to Redis on a normal request.
 *     Only account deletion does. Connecting at construction would make every
 *     process start-up, and every testing module that imports UsersModule, open
 *     a socket it will probably never use.
 *
 *   maxRetriesPerRequest: 1 and a retryStrategy that gives up after two
 *     attempts — the ioredis defaults reconnect forever, which turns "Redis is
 *     unreachable" into "DELETE /users/me hangs". That is the worst of the
 *     available failures: the users row is already gone, so the caller is being
 *     held on a request whose outcome cannot change. When the retries run out
 *     ioredis flushes the waiting commands with an error, which is what lets
 *     deleteAccount log its alarm and answer.
 *
 *   commandTimeout — the backstop for the case the retries do not cover: a
 *     server that is connected but wedged. The timer is armed in sendCommand
 *     before the writability check (ioredis Redis.js:sendCommand), so it also
 *     bounds a command sitting in the offline queue.
 *
 *   enableOfflineQueue is left ON, which is ioredis's default, and that is a
 *     CORRECTION of an earlier version of this file. With it off, a command
 *     issued before the socket is ready rejects immediately with "Stream isn't
 *     writeable" — and because the client is lazy, THAT IS EVERY FIRST COMMAND,
 *     against a perfectly healthy server. Measured: the first run of
 *     users.block-cleanup.spec.ts failed all 11 tests that way against a Redis
 *     that answered PING from the shell a second earlier. It would have made
 *     the first account deletion after every process restart skip its block
 *     purge and log the alarm. The queue plus the two bounds above gives the
 *     property that was actually wanted: wait while connecting, fail fast when
 *     there is nothing to connect to.
 */
export const REDIS_OPTIONS: RedisOptions = {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  connectTimeout: 2000,
  commandTimeout: 5000,
  retryStrategy: (times) => (times > 2 ? null : 200),
};

/**
 * One connection, for the one thing the REST API uses Redis for: removing a
 * deleted account from the block key space (see blocked-users.purge.ts).
 *
 * Built from the SAME config the rest of the service reads
 * (config/configuration.ts: redis.url, else redis.host/redis.port), so it
 * follows REDIS_URL in docker-compose and in production rather than needing its
 * own variable.
 */
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): Redis => {
        const logger = new Logger('RedisClient');
        const url = config.get<string>('redis.url');

        // UNDER TEST, REFUSE TO BUILD A CLIENT THAT COULD REACH A REAL SERVER.
        //
        // This is not belt-and-braces; it is a measured bug. users.service.spec
        // .ts builds the real UsersModule, so its deleteAccount tests ran the
        // real purge — SCAN blocked_users:* plus SREM — against whatever
        // REDIS_URL named, which with no env set is a developer's or a CI
        // runner's own Redis on localhost:6379. Measured: a planted block list
        // on 6379 db0 lost its member to `npx jest
        // src/modules/users/users.service.spec.ts`, 27/27 green, no ALARM line,
        // nothing in the output mentioning Redis at all. A suite that silently
        // deletes block records is exactly the shape of thing this task is
        // about, so the factory now fails loudly instead.
        //
        // A spec that genuinely wants Redis sets REDIS_TEST_URL (a throwaway
        // server, its own db) or overrides REDIS_CLIENT outright.
        if (config.get<string>('nodeEnv') === 'test') {
          if (!process.env.REDIS_TEST_URL) {
            throw new Error(
              'RedisModule refused to build a client under NODE_ENV=test. A ' +
                'spec that builds this module would otherwise run DEL and SREM ' +
                'against the configured Redis and destroy real block data. ' +
                'Either override the REDIS_CLIENT provider in the spec, or set ' +
                'REDIS_TEST_URL to a throwaway server.',
            );
          }
        }

        const client =
          config.get<string>('nodeEnv') === 'test'
            ? new Redis(process.env.REDIS_TEST_URL as string, REDIS_OPTIONS)
            : url
              ? new Redis(url, REDIS_OPTIONS)
              : new Redis({
                  ...REDIS_OPTIONS,
                  host: config.get<string>('redis.host') ?? 'localhost',
                  port: config.get<number>('redis.port') ?? 6379,
                });

        // ioredis prints "[ioredis] Unhandled error event" straight to the
        // console when nothing listens, which buries the one message an
        // operator needs inside stack traces nobody owns. Presence and shape
        // only — a Redis URL can carry a password.
        client.on('error', (err: Error) => {
          logger.warn(`redis connection error: ${err.message}`);
        });

        return client;
      },
    },
  ],
  exports: [REDIS_CLIENT],
})
export class RedisModule implements OnModuleDestroy {
  constructor(@Inject(REDIS_CLIENT) private readonly client: Redis) {}

  /**
   * disconnect(), not quit(). quit() is a command, and on a lazyConnect client
   * that never connected it has nothing to send; disconnect() tears the socket
   * down (or cancels a pending connect) without round-tripping, so a process
   * that never used Redis can still exit — which is what every jest suite that
   * builds UsersModule does.
   */
  onModuleDestroy(): void {
    this.client.disconnect();
  }
}
