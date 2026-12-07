import { Module } from '@nestjs/common';

import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';
import { ConversationsSweep } from './conversations.sweep';

/**
 * NO TypeOrmModule.forFeature HERE, AND NO ENTITIES.
 *
 * ConversationsService injects the DataSource with @InjectDataSource() and
 * issues raw parameterised SQL. The DataSource provider comes from
 * TypeOrmCoreModule, which TypeOrmModule.forRootAsync registers as @Global
 * (verified at node_modules/@nestjs/typeorm/dist/typeorm-core.module.js:193),
 * so it resolves without an import here.
 *
 * forFeature would require an entity class, and an entity for these tables is
 * exactly what must not exist: the schema is owned by
 * backend/migrations/007_chat_threads.sql, synchronize is off everywhere
 * (src/config/database.config.ts), and a second description of the same tables
 * is a second thing to keep in step.
 *
 * The controller is listed, not merely written. An unregistered controller
 * answers 404 on every path, and a 404 is indistinguishable from the 401 a
 * guard produces — so a missing line here can hide a missing guard.
 * conversations.routes.spec.ts asserts the manifest under the real global
 * prefix for that reason.
 *
 * THE SWEEP IS REGISTERED, AND ITS REGISTRATION IS TESTED.
 *
 * ConversationsSweep carries @Cron(CronExpression.EVERY_HOUR), and a @Cron on
 * a class Nest never instantiates is not a schedule — it is a comment. With
 * this provider missing, every one of the sweep's 26 tests still passed
 * (they call runOnce() directly) while SchedulerRegistry.getCronJobs() was
 * empty, so nothing lowered a purge_at, unlinked a byte, deleted a
 * conversation row or purged report_evidence in production. Measured, with
 * this line removed: `getCronJobs().size` 1 -> 0, and the whole rest-api
 * suite stayed green. conversations.routes.spec.ts now asserts the job
 * exists, for the same reason the controller is asserted below: so that the
 * next refactor cannot silently unregister it and leave the tests green.
 *
 * ScheduleModule.forRoot() is already in AppModule (app.module.ts:32), so
 * nothing more is needed there.
 */
@Module({
  controllers: [ConversationsController],
  providers: [ConversationsService, ConversationsSweep],
  exports: [ConversationsService],
})
export class ConversationsModule {}
