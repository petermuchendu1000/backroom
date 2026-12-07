import { Module } from '@nestjs/common';

import { MediaController } from './media.controller';
import { MediaService } from './media.service';

/**
 * NO TypeOrmModule.forFeature AND NO ENTITIES, for the reason
 * ConversationsModule gives at length: MediaService injects the DataSource with
 * @InjectDataSource() and issues raw parameterised SQL, the DataSource provider
 * is registered @Global by TypeOrmModule.forRootAsync, and an entity for
 * conversation_media would be a second description of a table that
 * backend/migrations/007_chat_threads.sql owns.
 *
 * ConfigService arrives the same way, from ConfigModule.forRoot({isGlobal:
 * true}) in app.module.ts.
 *
 * THE CONTROLLER IS LISTED, NOT MERELY WRITTEN, and the listing is tested.
 * An unregistered controller answers 404 on every path, and a 404 is
 * indistinguishable from the 401 a guard produces — so a missing line here
 * could hide a missing guard on the most security-sensitive surface in the
 * product. media.routes.spec.ts builds its app by IMPORTING this module (never
 * by hand-listing the controller) and asserts that MediaModule is in
 * AppModule's imports, so neither this line nor that one can be dropped
 * silently.
 */
@Module({
  controllers: [MediaController],
  providers: [MediaService],
  exports: [MediaService],
})
export class MediaModule {}
