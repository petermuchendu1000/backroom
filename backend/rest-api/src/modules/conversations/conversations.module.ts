import { Module } from '@nestjs/common';

import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';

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
 * THE SWEEP IS NOT REGISTERED HERE YET. conversations.sweep.ts belongs to the
 * sweep agent and does not exist at this commit; adding it to `providers`
 * before it exists would not compile. When it lands it goes in the providers
 * array below, and ScheduleModule.forRoot() is already in AppModule.
 */
@Module({
  controllers: [ConversationsController],
  providers: [ConversationsService],
  exports: [ConversationsService],
})
export class ConversationsModule {}
