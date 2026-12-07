import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CreateReportDto } from './dto/reports.dto';
import { ReportsService } from './reports.service';

/**
 * Routes are declared relative to 'reports' and main.ts adds the 'api/v1' global prefix
 * inside bootstrap() (src/main.ts:14), so the shipped path is /api/v1/reports — see
 * reports.routes.spec.ts, which sets that prefix itself because createTestingModule
 * never calls bootstrap() (RULING F9).
 *
 * The reporter is req.user.id, which the JWT strategy puts there
 * (src/modules/auth/strategies/jwt.strategy.ts), and never a body field. The reported
 * party is derived from conversation_members inside the service. There is nothing in the
 * request that names a victim, which is the whole point: a report filed under D7
 * outlives both accounts, so a forgeable one is a permanent record about someone who was
 * never there.
 */
@ApiTags('reports')
@Controller('reports')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  /**
   * File a report about a conversation and copy its evidence.
   *
   * 201 WOULD BE WRONG HERE and 200 is deliberate, matching the conversations
   * controller: the interesting half of the answer is which citations were stored and
   * which were not, and a client has to read the body to render that. A reporting screen
   * that only looks at the status code would tell the user their evidence was kept when
   * `notCopied` says the message body was destroyed before they got there.
   *
   * 403 — not a member of that conversation. Also the answer for a conversation that
   * does not exist, so the endpoint is not a membership oracle.
   */
  @Post()
  @HttpCode(200)
  @ApiOperation({ summary: 'File a report about a conversation and copy its evidence' })
  @ApiResponse({ status: 200, description: 'The report id and what was stored' })
  @ApiResponse({ status: 400, description: 'Malformed report' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a member of that conversation' })
  async create(@Req() req: any, @Body() dto: CreateReportDto) {
    return this.reports.file(req.user.id, dto);
  }
}
