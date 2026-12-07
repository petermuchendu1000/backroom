import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import {
  ACK_MESSAGES,
  ARM_KEEP_DEADLINE,
  CREATE_CONVERSATION,
  FETCH_PENDING,
  FIND_CONVERSATION_BY_CALL,
  KEEP_LOCK,
  KEEP_MINE,
  KEEP_PROMOTE,
  KEEP_WINDOW,
  LEAVE_CONVERSATION,
  LIST_CONVERSATIONS,
  MARK_READ,
  SEND_MESSAGE,
} from './conversations.sql';

/** The seven verdicts SEND_MESSAGE can return. */
export type SendVerdict =
  | 'accepted'
  | 'already_accepted'
  | 'out_of_order'
  | 'bad_media'
  | 'not_kept'
  | 'closed'
  | 'not_a_member';

export interface SendResult {
  verdict: SendVerdict;
  /**
   * The server's own sent_n AFTER this call. A client that was refused seeds
   * its next attempt from this number, which is why every verdict carries it
   * and not only the accepted one: an n allocated and never accepted would
   * otherwise wedge the thread forever.
   */
  serverSentN: number;
  acceptedAt: Date | null;
}

export interface PendingMessage {
  conversationId: string;
  senderId: string;
  senderN: number;
  body: string | null;
  mediaId: string | null;
  createdAt: Date;
}

export interface ConversationListRow {
  id: string;
  state: 'kept' | 'pending_keep' | 'gone';
  keptAt: Date | null;
  keepDeadline: Date | null;
  closedAt: Date | null;
  lastActivityAt: Date;
  lastSenderId: string | null;
  lastHasMedia: boolean;
  peerId: string | null;
  unread: number;
  peerSentN: number;
  myAckedN: number;
  mySentN: number;
  peerLastActiveDay: Date | null;
}

/** A page of pending bodies. 500 is the drafted cap and is kept. */
const PENDING_LIMIT = 500;
/** A page of the conversation list. */
const LIST_LIMIT = 50;

/**
 * The conversations module's whole data access path.
 *
 * RAW PARAMETERISED SQL, DELIBERATELY. TypeORM runs with synchronize:false and
 * its entities do not describe these tables (src/config/database.config.ts).
 * There is no entity for conversations, conversation_members or
 * conversation_outbox, so nothing here can infer DDL and nothing here can
 * drift from backend/migrations/007_chat_threads.sql by having been described
 * twice. Every statement is a named constant in conversations.sql.ts, executed
 * as the bytes that were measured.
 */
@Injectable()
export class ConversationsService {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(@InjectDataSource() private readonly db: DataSource) {}

  /**
   * Create the conversation for a call, or return the one that already exists.
   *
   * THE F10 CHAIN. CREATE_CONVERSATION answers with a NULL conversation_id for
   * the loser of a genuine race — measured, see that statement's comment. So
   * this method falls through to FIND_CONVERSATION_BY_CALL as a SEPARATE
   * statement, which at READ COMMITTED takes a fresh snapshot and therefore
   * sees the winner's committed row. Both callers get a usable id; only one of
   * them gets `created: true`.
   *
   * There is no explicit transaction around the pair. CREATE_CONVERSATION is
   * already atomic in itself (the conversation and both member rows commit
   * together or not at all), and wrapping the two in one transaction would be
   * actively wrong: a transaction opened before the winner committed would
   * still see a fresh snapshot per statement at READ COMMITTED, but under
   * REPEATABLE READ it would not, and this method must not depend on which.
   */
  async createFromCall(
    callerId: string,
    callId: string,
    topic: string | null,
  ): Promise<{ conversationId: string; created: boolean }> {
    const [row] = await this.db.query(CREATE_CONVERSATION, [
      callId,
      callerId,
      topic,
    ]);

    if (!row?.authorised) {
      // Not a participant, no such call, or a call whose two sides are the same
      // account. All three are "this is not your call" and answer alike, so the
      // response cannot be used to probe which calls exist.
      throw new ForbiddenException('Not a participant in that call');
    }

    if (row.conversation_id) {
      return {
        conversationId: row.conversation_id as string,
        created: Boolean(row.created),
      };
    }

    const found = await this.db.query(FIND_CONVERSATION_BY_CALL, [
      callId,
      callerId,
    ]);
    if (!found.length) {
      // The row was neither created nor found. Under the measured race this
      // cannot happen (the loser only loses because a winner committed), so
      // reaching here means something else is wrong and a 500 is honest.
      throw new Error(
        'conversation was neither created nor found for an authorised caller',
      );
    }
    return { conversationId: found[0].id as string, created: false };
  }

  /**
   * Record consent to keep, and promote to kept when nobody is undecided.
   *
   * Three statements in one transaction, in this order, for the reason spelled
   * out above KEEP_LOCK: a single CTE cannot see its own writes, so mutual
   * consent folded into one statement loses one side of itself.
   */
  async keep(
    callerId: string,
    conversationId: string,
  ): Promise<{ myKeepAt: Date; keptAt: Date | null }> {
    const runner = this.db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      const locked = await runner.query(KEEP_LOCK, [conversationId]);
      if (!locked.length) {
        throw new NotFoundException('No such open conversation');
      }

      const mine = await runner.query(KEEP_MINE, [conversationId, callerId]);
      if (!mine.length) {
        throw new ForbiddenException('Not a member of that conversation');
      }

      const promoted = await runner.query(KEEP_PROMOTE, [conversationId]);
      await runner.commitTransaction();
      return {
        myKeepAt: mine[0].keep_at as Date,
        keptAt: promoted.length ? (promoted[0].kept_at as Date) : null,
      };
    } catch (err) {
      await runner.rollbackTransaction();
      throw err;
    } finally {
      await runner.release();
    }
  }

  /** Leave. The row stays so the list can serve a tombstone. */
  async leave(
    callerId: string,
    conversationId: string,
  ): Promise<{ closedAt: Date }> {
    const rows = await this.db.query(LEAVE_CONVERSATION, [
      conversationId,
      callerId,
    ]);
    if (!rows.length) {
      throw new ForbiddenException('Not a member of that conversation');
    }
    return { closedAt: rows[0].closed_at as Date };
  }

  /**
   * Report that the session has ended, arming keep_deadline (D5).
   *
   * A conversation that is already kept, already closed, or not the caller's
   * answers with keepDeadline null and no write. The first three are not errors
   * — a phone reporting session end for a thread the pair has already kept is
   * reporting something true — so this is a 200 with nothing armed rather than
   * a 4xx the client would retry.
   */
  async reportSessionEnd(
    callerId: string,
    conversationId: string,
  ): Promise<{ keepDeadline: Date | null }> {
    const rows = await this.db.query(ARM_KEEP_DEADLINE, [
      conversationId,
      callerId,
      KEEP_WINDOW,
    ]);
    return {
      keepDeadline: rows.length ? (rows[0].keep_deadline as Date) : null,
    };
  }

  /**
   * Send. The verdict is the whole answer; the caller maps it to a status.
   *
   * `sent_n` is written here and nowhere else.
   */
  async send(
    senderId: string,
    conversationId: string,
    n: number,
    body: string | null,
    mediaId: string | null,
  ): Promise<SendResult> {
    if (!Number.isInteger(n) || n < 1) {
      throw new BadRequestException('n must be a positive integer');
    }
    if (!body && !mediaId) {
      // conversation_outbox_has_content would raise 23514 here
      // (007_chat_threads.sql:299-300). Refusing it in the service turns a 500
      // into the 400 it is, and keeps the CHECK as a backstop rather than as
      // the error path.
      throw new BadRequestException('a message needs a body or media');
    }

    const [row] = await this.db.query(SEND_MESSAGE, [
      conversationId,
      senderId,
      n,
      body,
      mediaId,
    ]);

    return {
      verdict: row.verdict as SendVerdict,
      serverSentN: Number(row.server_sent_n ?? 0),
      acceptedAt: (row.accepted_at as Date) ?? null,
    };
  }

  /**
   * Acknowledge receipt up to n, which releases bodies at or below it.
   *
   * `acked_n` is written here and nowhere else. This is the destructive call in
   * the module, and it is driven by what the DEVICE says it has stored — never
   * by what the thread-open call says is on screen. F2 is the whole reason
   * those are two endpoints.
   */
  async ack(
    callerId: string,
    conversationId: string,
    n: number,
  ): Promise<{ ackedN: number; bodiesReleased: number }> {
    if (!Number.isInteger(n) || n < 0) {
      throw new BadRequestException('n must be a non-negative integer');
    }
    const [row] = await this.db.query(ACK_MESSAGES, [
      conversationId,
      callerId,
      n,
    ]);
    if (row?.acked_n === null || row?.acked_n === undefined) {
      throw new ForbiddenException('Not a member of that conversation');
    }
    return {
      ackedN: Number(row.acked_n),
      bodiesReleased: Number(row.bodies_released),
    };
  }

  /**
   * Mark read up to n — the explicit thread-open call.
   *
   * `read_n` is written here and nowhere else, and this call destroys nothing.
   * See MARK_READ for the reproduction of what the drafted version did.
   */
  async markRead(
    callerId: string,
    conversationId: string,
    n: number,
  ): Promise<{ readN: number; ackedN: number }> {
    if (!Number.isInteger(n) || n < 0) {
      throw new BadRequestException('n must be a non-negative integer');
    }
    const rows = await this.db.query(MARK_READ, [conversationId, callerId, n]);
    if (!rows.length) {
      throw new ForbiddenException('Not a member of that conversation');
    }
    return { readN: Number(rows[0].read_n), ackedN: Number(rows[0].acked_n) };
  }

  /** Every pending body for every thread this account is in. */
  async pending(callerId: string): Promise<PendingMessage[]> {
    const rows = await this.db.query(FETCH_PENDING, [callerId, PENDING_LIMIT]);
    return rows.map((r: Record<string, unknown>) => ({
      conversationId: r.conversation_id as string,
      senderId: r.sender_id as string,
      senderN: Number(r.sender_n),
      body: (r.body as string) ?? null,
      mediaId: (r.media_id as string) ?? null,
      createdAt: r.created_at as Date,
    }));
  }

  /** The conversation list. Tombstones first — see LIST_CONVERSATIONS and F5. */
  async list(callerId: string): Promise<ConversationListRow[]> {
    const rows = await this.db.query(LIST_CONVERSATIONS, [
      callerId,
      LIST_LIMIT,
    ]);
    return rows.map((r: Record<string, unknown>) => ({
      id: r.id as string,
      state: r.state as ConversationListRow['state'],
      keptAt: (r.kept_at as Date) ?? null,
      keepDeadline: (r.keep_deadline as Date) ?? null,
      closedAt: (r.closed_at as Date) ?? null,
      lastActivityAt: r.last_activity_at as Date,
      lastSenderId: (r.last_sender_id as string) ?? null,
      lastHasMedia: Boolean(r.last_has_media),
      peerId: (r.peer_id as string) ?? null,
      unread: Number(r.unread),
      peerSentN: Number(r.peer_sent_n),
      myAckedN: Number(r.my_acked_n),
      mySentN: Number(r.my_sent_n),
      peerLastActiveDay: (r.peer_last_active_day as Date) ?? null,
    }));
  }
}
