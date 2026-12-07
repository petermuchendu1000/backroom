import { Module } from '@nestjs/common';

import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

/**
 * NO TypeOrmModule.forFeature AND NO ENTITIES, for the reason
 * conversations.module.ts spells out: ReportsService injects the DataSource with
 * @InjectDataSource() and issues raw parameterised SQL, the DataSource provider comes
 * from TypeOrmCoreModule which TypeOrmModule.forRootAsync registers as @Global, and the
 * schema for `reports` and `report_evidence` is owned by backend/migrations — a second
 * description of those tables is a second thing to keep in step.
 *
 * ConfigService arrives the same way, from ConfigModule.forRoot({ isGlobal: true })
 * (app.module.ts). It is needed because the evidence copy is written under the same
 * media.root the sweep unlinks from.
 *
 * THE CONTROLLER IS LISTED, NOT MERELY WRITTEN. An unregistered controller answers 404
 * on every path, and a 404 is indistinguishable from the 401 a guard produces — so a
 * missing line here can hide a missing guard. reports.routes.spec.ts builds its app from
 * THIS MODULE rather than from a hand-listed controller, so emptying this array turns
 * that suite red instead of leaving it green against a route nothing serves.
 *
 * This module was an empty placeholder until the report path was built: no controllers,
 * no providers, and therefore nothing anywhere that could write report_evidence. That is
 * why the 90-day evidence hold the privacy page and SettingsScreen.kt:394 both promise
 * was a promise about an empty table.
 */
@Module({
  imports: [],
  controllers: [ReportsController],
  providers: [ReportsService],
  exports: [ReportsService],
})
export class ReportsModule {}
