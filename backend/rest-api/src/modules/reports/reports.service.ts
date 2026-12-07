import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { DataSource, EntityManager } from 'typeorm';

import { resolveUnderRoot } from '../conversations/conversations.sweep';
import { CreateReportDto } from './dto/reports.dto';
import {
  COPY_SERVER_HELD_TEXT,
  EVIDENCE_HOLD,
  FIND_CITED_MEDIA,
  FIND_REPORTABLE_CONVERSATION,
  INSERT_REPORT,
  INSERT_REPORTER_SUPPLIED_TEXT,
  INSERT_SERVER_HELD_FILE,
  WITHDRAW_FILE_EVIDENCE,
} from './reports.sql';

/**
 * Why a citation produced no evidence row. Returned to the caller, never swallowed.
 *
 * `body_already_destroyed` is not an error and is the NORMAL answer: a message body is
 * deleted when the recipient's device acknowledges it, so by the time a human has
 * decided to report it the row is usually gone. Telling the client is what lets a
 * reporting screen say "we no longer hold that message — paste it if you want it on the
 * record" instead of pretending the citation was kept.
 */
export type NotCopiedReason =
  | 'body_already_destroyed'
  | 'no_such_media_in_this_conversation'
  | 'media_vanished_before_copy'
  | 'duplicate_citation'
  | 'too_large'
  | 'source_bytes_unreadable'
  | 'copy_write_failed';

export interface NotCopied {
  kind: 'text' | 'file';
  reason: NotCopiedReason;
  senderId?: string;
  n?: number;
  mediaId?: string;
}

export interface FiledReport {
  reportId: string;
  createdAt: Date;
  /** Who the report is about, derived from conversation_members. Never client-supplied. */
  reportedUserId: string | null;
  /** The 90-day deadline written on every evidence row this call stored. */
  evidencePurgeAt: Date | null;
  evidence: {
    stored: number;
    serverHeldText: number;
    serverHeldFile: number;
    reporterSupplied: number;
    notCopied: NotCopied[];
  };
}

/**
 * The largest object this will copy into evidence, in bytes.
 *
 * It exists because the copy is buffered in memory to be hashed, and an unbounded
 * byte_size on conversation_media (007_chat_threads.sql:250 has `CHECK (byte_size > 0)`
 * and no upper bound) would otherwise let one citation decide how much memory the API
 * process uses. A file over this is refused as `too_large` and the report is still
 * filed — the alternative, failing the whole report, would mean an abusive file that is
 * too big to copy is also a file nobody can report.
 */
export const MAX_EVIDENCE_COPY_BYTES = 25 * 1024 * 1024;

/** One pre-read media citation: the row we saw, and the bytes we hashed. */
interface MediaCandidate {
  mediaId: string;
  objectPath: string;
  contentType: string;
  recordedByteSize: string;
  bytes: Buffer;
  sha256: string;
}

/** A file evidence row that is committed but whose copy is not on disk yet. */
interface PendingCopy {
  evidenceId: string;
  mediaId: string;
  relativePath: string;
  bytes: Buffer;
  sha256: string;
}

/**
 * THE WRITER report_evidence HAS NEVER HAD.
 *
 * Before this module nothing in the repository inserted into report_evidence — the
 * ship-stopping measurement was that
 *   grep -rn 'INSERT INTO report_evidence' --include=*.ts backend/ | grep -v '.spec.ts'
 * exited 1 — so purge_at, the column the sweep's step 4 collects on, had no value
 * because it had no row, and D7's "a report's evidence outlives both accounts" and the
 * published 90-day hold were statements about an empty table. This is the second half of
 * that repair: the sweep can now delete something, because something can now be created.
 *
 * WHAT MAKES IT NOT A CRUD ENDPOINT, in the order the code does it:
 *
 *  1. MEMBERSHIP FIRST, DERIVED SECOND. The caller must be a member of the conversation
 *     and the reported party is read out of conversation_members, never accepted from
 *     the request. hub.go's handleReport already refuses a reporter who is not part of
 *     the call (backend/ws-signaling/internal/hub/hub.go:1133-1147) and this does not
 *     contradict it.
 *
 *  2. A COPY IS A COPY. A file citation is read, hashed, inserted with its OWN
 *     evidence_path, its OWN sha256 over the copied bytes and its OWN purge_at, and only
 *     then written to disk under that path. The original keeps its own 30-day clock.
 *
 *  3. WHAT WE WITNESSED IS NOT WHAT WE WERE TOLD. A body we still hold is copied as
 *     'server_held'; a body already destroyed on delivery is reported back as destroyed
 *     and is NOT quietly replaced by the reporter's version. Pasted text is a separate
 *     request field and lands as 'reporter_supplied' with witnessed_by_server false.
 *
 *  4. THE ROW GOES IN BEFORE THE BYTES. 007_chat_threads.sql:256-258 fixes that order
 *     for stored objects: a row with no file 404s, which is correct, while a file with
 *     no row is unfindable to delete — a retention leak nothing can ever collect. So the
 *     evidence rows commit first and the copies are written after, and a failed write
 *     withdraws its row (WITHDRAW_FILE_EVIDENCE) instead of leaving it claiming bytes
 *     that are not there.
 */
@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly config: ConfigService,
  ) {}

  async file(reporterId: string, dto: CreateReportDto): Promise<FiledReport> {
    const conversation = await this.db.query(FIND_REPORTABLE_CONVERSATION, [
      dto.conversationId,
      reporterId,
    ]);

    // Zero rows means the caller is not a member of that conversation — or that the
    // conversation does not exist, which is deliberately the same answer. Telling a
    // stranger which conversation ids are real is a membership oracle, and the id is a
    // uuid in nobody's hands but the two members'.
    if (conversation.length !== 1) {
      throw new ForbiddenException('Not a member of that conversation');
    }
    const { conversation_id: conversationId, origin_call_id: callId } = conversation[0];
    const reportedUserId: string | null = conversation[0].reported_user_id ?? null;

    const notCopied: NotCopied[] = [];

    // Everything that touches the filesystem happens OUTSIDE the transaction.
    // conversations.sweep.ts's header says why: a transaction spanning filesystem I/O
    // holds its locks for as long as the I/O takes, and a slow read would hold them
    // against the sweep. The media row is re-read inside the transaction below, so the
    // row that gets cited is the one that is still there at insert time.
    const candidates = await this.readCitedMedia(
      conversationId,
      dto.citedMediaIds ?? [],
      notCopied,
    );

    const pending: PendingCopy[] = [];
    let serverHeldText = 0;
    let serverHeldFile = 0;
    let reporterSupplied = 0;
    let purgeAt: Date | null = null;
    let reportId = '';
    let createdAt = new Date(0);

    await this.db.transaction(async (manager: EntityManager) => {
      const [report] = await manager.query(INSERT_REPORT, [
        callId,
        reporterId,
        reportedUserId,
        dto.reason,
        dto.details ?? null,
        dto.blockRequested ?? false,
        conversationId,
      ]);
      reportId = report.id;
      createdAt = report.created_at;

      // ---- server-held text: only what we still have.
      const seenMessages = new Set<string>();
      for (const cited of dto.citedMessages ?? []) {
        const key = `${cited.senderId}:${cited.n}`;
        if (seenMessages.has(key)) {
          notCopied.push({
            kind: 'text',
            reason: 'duplicate_citation',
            senderId: cited.senderId,
            n: cited.n,
          });
          continue;
        }
        seenMessages.add(key);

        const rows = await manager.query(COPY_SERVER_HELD_TEXT, [
          conversationId,
          cited.senderId,
          cited.n,
          randomUUID(),
          reportId,
          EVIDENCE_HOLD,
        ]);
        if (rows.length !== 1) {
          // The body is gone. This is the normal case, not a failure: the outbox row is
          // deleted on ack and by the 30-day backstop. It is NOT replaced by the
          // reporter's copy here — that would store a pasted claim as something we
          // witnessed, which is exactly what evidence_source exists to prevent.
          notCopied.push({
            kind: 'text',
            reason: 'body_already_destroyed',
            senderId: cited.senderId,
            n: cited.n,
          });
          continue;
        }
        serverHeldText++;
        purgeAt = rows[0].purge_at;
      }

      // ---- what the reporter pasted, marked as pasted.
      if (dto.pastedTranscript !== undefined) {
        const rows = await manager.query(INSERT_REPORTER_SUPPLIED_TEXT, [
          randomUUID(),
          reportId,
          conversationId,
          EVIDENCE_HOLD,
          dto.pastedTranscript,
          reporterId,
        ]);
        reporterSupplied += rows.length;
        purgeAt = rows[0].purge_at;
      }

      // ---- files: the row first, the bytes after the commit.
      for (const candidate of candidates) {
        // Re-read in THIS transaction. 008's comment on source_media_id states the
        // mitigation for a bare uuid with no referential integrity: "the row is written
        // by one code path, in the same transaction that reads the media row it copied".
        // A row deleted between the pre-read and here is refused rather than recorded as
        // a provenance that never existed.
        const still = await manager.query(FIND_CITED_MEDIA, [
          candidate.mediaId,
          conversationId,
        ]);
        if (still.length !== 1 || still[0].object_path !== candidate.objectPath) {
          notCopied.push({
            kind: 'file',
            reason: 'media_vanished_before_copy',
            mediaId: candidate.mediaId,
          });
          continue;
        }

        const evidenceId = randomUUID();
        // Its own path, under the same root the sweep unlinks from. Every segment is a
        // literal or a uuid, so resolveUnderRoot (conversations.sweep.ts:771) accepts it
        // — which is what makes the row collectable rather than alarmed.
        const relativePath = `evidence/${reportId}/${evidenceId}.bin`;
        const rows = await manager.query(INSERT_SERVER_HELD_FILE, [
          evidenceId,
          reportId,
          conversationId,
          EVIDENCE_HOLD,
          relativePath,
          candidate.sha256,
          String(candidate.bytes.length),
          candidate.contentType,
          candidate.mediaId,
          candidate.recordedByteSize,
        ]);
        serverHeldFile++;
        purgeAt = rows[0].purge_at;
        pending.push({
          evidenceId,
          mediaId: candidate.mediaId,
          relativePath,
          bytes: candidate.bytes,
          sha256: candidate.sha256,
        });
      }
    });

    // The rows are committed. Now the bytes.
    for (const copy of pending) {
      const written = await this.writeCopy(copy);
      if (!written) {
        serverHeldFile--;
        notCopied.push({
          kind: 'file',
          reason: 'copy_write_failed',
          mediaId: copy.mediaId,
        });
      }
    }

    return {
      reportId,
      createdAt,
      reportedUserId,
      evidencePurgeAt: purgeAt,
      evidence: {
        stored: serverHeldText + serverHeldFile + reporterSupplied,
        serverHeldText,
        serverHeldFile,
        reporterSupplied,
        notCopied,
      },
    };
  }

  /**
   * Read and hash every cited file, before any row is written.
   *
   * The sha256 is over THE BYTES THIS READ RETURNED, which is what makes it the copy's
   * own hash rather than a value inherited from a row. A citation that cannot be read is
   * refused here, so no row is ever inserted for bytes we never held.
   */
  private async readCitedMedia(
    conversationId: string,
    mediaIds: string[],
    notCopied: NotCopied[],
  ): Promise<MediaCandidate[]> {
    const root = this.config.get<string>('media.root');
    const candidates: MediaCandidate[] = [];
    const seen = new Set<string>();

    for (const mediaId of mediaIds) {
      if (seen.has(mediaId)) {
        notCopied.push({ kind: 'file', reason: 'duplicate_citation', mediaId });
        continue;
      }
      seen.add(mediaId);

      const rows = await this.db.query(FIND_CITED_MEDIA, [mediaId, conversationId]);
      if (rows.length !== 1) {
        notCopied.push({
          kind: 'file',
          reason: 'no_such_media_in_this_conversation',
          mediaId,
        });
        continue;
      }
      const row = rows[0];

      if (!root) {
        // No root means nothing can be read and nothing can be unlinked later. The sweep
        // takes the same position (conversations.sweep.ts:666-677): alarm loudly and
        // retain, rather than write a row that points into nowhere.
        this.logger.error(
          `ALARM: media.root is not configured; evidence for media ${mediaId} could ` +
            'not be copied and the report is being filed without it',
        );
        notCopied.push({ kind: 'file', reason: 'source_bytes_unreadable', mediaId });
        continue;
      }

      if (Number(row.byte_size) > MAX_EVIDENCE_COPY_BYTES) {
        notCopied.push({ kind: 'file', reason: 'too_large', mediaId });
        continue;
      }

      let bytes: Buffer;
      try {
        const absolute = resolveUnderRoot(root, row.object_path);
        bytes = await fs.readFile(absolute);
      } catch (error) {
        // Shape only, never the path: object_path is written by an upload path that can
        // carry a user-supplied name. Same rule as the sweep's unlink refusal.
        this.logger.warn(
          `media ${mediaId} could not be read for evidence: ` +
            `${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`,
        );
        notCopied.push({ kind: 'file', reason: 'source_bytes_unreadable', mediaId });
        continue;
      }

      if (bytes.length === 0 || bytes.length > MAX_EVIDENCE_COPY_BYTES) {
        // byte_size > 0 is 007's own CHECK, so an empty file would be refused by the
        // database anyway; refusing it here makes the answer a reason instead of a 23514.
        notCopied.push({
          kind: 'file',
          reason: bytes.length === 0 ? 'source_bytes_unreadable' : 'too_large',
          mediaId,
        });
        continue;
      }

      candidates.push({
        mediaId,
        objectPath: row.object_path,
        contentType: row.content_type,
        recordedByteSize: row.byte_size,
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    }

    return candidates;
  }

  /**
   * Write one copy and prove it is the bytes the row claims.
   *
   * 'wx' rather than 'w': a path that already exists is an error, not something to
   * overwrite. evidence_path is UNIQUE in the schema, so a collision here would mean two
   * rows disagreeing about one file, and silently truncating the earlier one would
   * destroy evidence.
   *
   * The written file is read back and re-hashed. That is not ceremony: the row's sha256
   * is the only thing that ties the stored bytes to what was reported, and a short write
   * would otherwise leave a row whose hash describes bytes that are not on disk.
   *
   * ON FAILURE, THE BYTES GO BEFORE THE ROW IS WITHDRAWN. Unlinking first can at worst
   * leave a row claiming an absent file, which the sweep collects (its unlink treats
   * ENOENT as success). Withdrawing first and then failing to unlink would leave bytes
   * behind a row the sweep deletes without unlinking — garbage nothing can ever find,
   * which is the one outcome the retention bound cannot survive.
   */
  private async writeCopy(copy: PendingCopy): Promise<boolean> {
    const root = this.config.get<string>('media.root');
    if (!root) {
      await this.withdraw(copy, 'media.root is not configured');
      return false;
    }

    let absolute: string;
    try {
      absolute = resolveUnderRoot(root, copy.relativePath);
    } catch (error) {
      await this.withdraw(copy, (error as Error).message);
      return false;
    }

    try {
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      await fs.writeFile(absolute, copy.bytes, { flag: 'wx' });
      const readBack = createHash('sha256')
        .update(await fs.readFile(absolute))
        .digest('hex');
      if (readBack !== copy.sha256) {
        throw new Error('the written copy does not hash to the recorded sha256');
      }
      return true;
    } catch (error) {
      try {
        await fs.unlink(absolute);
      } catch (unlinkError) {
        // ENOENT means the write never landed; ENOTDIR means a component of the path is
        // not a directory, so it could not have landed either. Neither leaves bytes
        // behind, and alarming on them would cry wolf on the ordinary failure — MEASURED:
        // the write-failure test below raises ENOTDIR from mkdir and an earlier version
        // of this logged "left bytes on disk" for a file that was never created.
        const code = (unlinkError as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          this.logger.error(
            `ALARM: evidence ${copy.evidenceId} left bytes on disk that its row will ` +
              `not account for: ${(unlinkError as NodeJS.ErrnoException).code}`,
          );
        }
      }
      // Shape only, never the message: a filesystem error's text carries the absolute
      // path it failed on. These paths are ours and uuid-shaped rather than
      // user-supplied, but a log line is still not the place to put one.
      await this.withdraw(
        copy,
        (error as NodeJS.ErrnoException).code ?? (error as Error).message,
      );
      return false;
    }
  }

  /** Make a row stop claiming bytes it does not have, and say so once, loudly. */
  private async withdraw(copy: PendingCopy, why: string): Promise<void> {
    this.logger.error(
      `ALARM: evidence ${copy.evidenceId} for media ${copy.mediaId} was withdrawn ` +
        `because its copy could not be stored: ${why}`,
    );
    await this.db.query(WITHDRAW_FILE_EVIDENCE, [copy.evidenceId]);
  }
}
