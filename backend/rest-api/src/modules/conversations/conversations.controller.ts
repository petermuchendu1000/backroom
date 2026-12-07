import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ConversationsService } from './conversations.service';
import {
  CreateConversationDto,
  SendMessageDto,
  WatermarkDto,
} from './dto/conversations.dto';

/**
 * Routes are declared relative to 'conversations' and main.ts adds the
 * 'api/v1' global prefix inside bootstrap(), so the shipped paths are
 * /api/v1/conversations/... — see conversations.routes.spec.ts, which sets that
 * prefix itself because createTestingModule never calls bootstrap() (F9).
 *
 * Every handler takes the caller's id from req.user.id, which the JWT strategy
 * puts there (src/modules/auth/strategies/jwt.strategy.ts), and never from a
 * body or a path. The conversation id in the path is authorised by the
 * statements themselves: each one tests membership in its own WHERE clause, so
 * a guessed uuid is a 403 and not a read.
 */
@ApiTags('conversations')
@Controller('conversations')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class ConversationsController {
  constructor(private readonly conversations: ConversationsService) {}

  /**
   * Create the conversation for a call, or hand back the one that is already
   * there. Idempotent by (origin_call_id), and safe under a genuine race
   * between the two participants — both get a usable id, one gets created:true.
   */
  @Post()
  @HttpCode(200)
  @ApiOperation({ summary: 'Create (or adopt) the conversation for a call' })
  @ApiResponse({ status: 200, description: 'Conversation id' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a participant in that call' })
  async create(@Req() req: any, @Body() dto: CreateConversationDto) {
    return this.conversations.createFromCall(
      req.user.id,
      dto.callId,
      dto.topic ?? null,
    );
  }

  /** The conversation list. Tombstones lead the page — see F5. */
  @Get()
  @ApiOperation({ summary: 'List this account’s conversations' })
  @ApiResponse({ status: 200, description: 'Conversation list' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async list(@Req() req: any) {
    return this.conversations.list(req.user.id);
  }

  /**
   * Every pending body in every thread, in one request. Account-scoped, no
   * cursor. Nothing is deleted here; that is /ack's job alone.
   */
  @Get('pending')
  @ApiOperation({ summary: 'Fetch every pending message for this account' })
  @ApiResponse({ status: 200, description: 'Pending messages' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async pending(@Req() req: any) {
    return this.conversations.pending(req.user.id);
  }

  /** Consent to keep this conversation. Mutual consent promotes it. */
  @Post(':id/keep')
  @HttpCode(200)
  @ApiOperation({ summary: 'Consent to keep this conversation' })
  @ApiResponse({ status: 200, description: 'Consent recorded' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a member' })
  @ApiResponse({ status: 404, description: 'No such open conversation' })
  async keep(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.conversations.keep(req.user.id, id);
  }

  /** Leave. The row survives as a tombstone for both phones. */
  @Post(':id/leave')
  @HttpCode(200)
  @ApiOperation({ summary: 'Leave this conversation' })
  @ApiResponse({ status: 200, description: 'Closed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a member' })
  async leave(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.conversations.leave(req.user.id, id);
  }

  /**
   * THE D5 ARMING ENDPOINT. The client reports that the session has ended, and
   * that report is what starts keep_deadline running. Until it arrives the
   * column is NULL and the conversation is sweepable only by the _unarmed
   * backstop, which is the ~9-day worst case the owner accepted under D1.
   *
   * 200 with keepDeadline:null when there was nothing to arm (already kept,
   * already closed, or not the caller's). None of those is a client error, and
   * answering 4xx would make a phone retry a report that was correct.
   */
  @Post(':id/session-end')
  @HttpCode(200)
  @ApiOperation({ summary: 'Report session end; arms the keep deadline (D5)' })
  @ApiResponse({ status: 200, description: 'Deadline, or null if not armed' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async sessionEnd(@Req() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.conversations.reportSessionEnd(req.user.id, id);
  }

  /**
   * Send a message.
   *
   * 200 WITH A VERDICT, NOT A 4xx, for every refusal except not_a_member. The
   * client has to tell six outcomes apart — accepted, already_accepted,
   * out_of_order, bad_media, not_kept, closed — and each drives a different
   * rendering: a retry is free, a renumber is required, D8's "Photo could not
   * be sent" is not the same bubble as "Not sent", and a closed thread must
   * stop offering a retry at all. A 4xx collapses them into "transport
   * failed", which is the one reading that makes a client retry forever.
   * not_a_member is an authorisation answer and so is a 403.
   */
  @Post(':id/messages')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a message; the verdict is in the body' })
  @ApiResponse({ status: 200, description: 'One of six verdicts' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a member' })
  async send(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendMessageDto,
  ) {
    const result = await this.conversations.send(
      req.user.id,
      id,
      dto.n,
      dto.body ?? null,
      dto.mediaId ?? null,
    );
    if (result.verdict === 'not_a_member') {
      throw new ForbiddenException('Not a member of that conversation');
    }
    return result;
  }

  /**
   * Acknowledge durable receipt up to n. THIS IS THE DESTRUCTIVE CALL: bodies
   * at or below the new watermark are deleted. n must be what the device has
   * actually written to disk, never what the list said the peer had sent.
   */
  @Post(':id/ack')
  @HttpCode(200)
  @ApiOperation({ summary: 'Acknowledge receipt up to n; releases bodies' })
  @ApiResponse({ status: 200, description: 'New watermark and release count' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a member' })
  async ack(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WatermarkDto,
  ) {
    return this.conversations.ack(req.user.id, id, dto.n);
  }

  /**
   * Mark read up to n — the explicit thread-open. The ONLY writer of read_n,
   * and it deletes nothing. A push handler must not call this.
   */
  @Post(':id/read')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark read up to n (thread open). Writes read_n only' })
  @ApiResponse({ status: 200, description: 'New read and ack watermarks' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 403, description: 'Not a member' })
  async read(
    @Req() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WatermarkDto,
  ) {
    return this.conversations.markRead(req.user.id, id, dto.n);
  }
}
