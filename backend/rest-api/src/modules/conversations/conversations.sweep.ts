import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';
import * as fs from 'fs/promises';
import * as path from 'path';

/**
 * The conversation retention sweep — RULING F4, all five steps, in F4's order.
 *
 * F4's order is the specification, not a suggestion, and each hop is here for a named
 * failure it prevents:
 *
 *   1. DOOM   conversation_media.purge_at = NOW() for consent-lost, closed, or
 *             never-reported-and-past-the-backstop conversations.
 *   2. UNLINK the bytes, and only THEN set deleted_at. The other order loses files:
 *             deleted_at makes the row invisible to idx_conv_media_sweep, so a crash
 *             or an EIO between the two leaves bytes that nothing will ever look at
 *             again. Carries an attempt counter and an alarm.
 *   3. DELETE FROM conversations, with cluster 2's predicate and nothing added to it.
 *   4. PURGE  report_evidence — unlink, set deleted_at, then delete the row. NOTHING
 *             PURGED THIS BEFORE, so the 90-day hold the privacy page and the Android
 *             settings screen both promise was in fact unbounded. This step is what
 *             makes an already-published promise true, which is why F4 calls it the
 *             most important of the five.
 *   5. The 30-day outbox backstop, which advances the recipient's watermark BEFORE it
 *             deletes the bodies.
 *
 * WHY THE STEPS ARE SEPARATE TRANSACTIONS AND STEP 5 IS NOT.
 *
 * NOW() inside a transaction is the TRANSACTION's timestamp, frozen.
 *
 * Steps 1 and 2 are deliberately NOT in one transaction, and the reason is step 2: it
 * unlinks files. A transaction spanning them would hold row locks across filesystem
 * I/O for as long as a batch takes, and a slow or hanging unlink would hold them
 * indefinitely. Because they are separate, step 2's NOW() is strictly LATER than step
 * 1's, so a row step 1 doomed to `purge_at = NOW()` is already strictly in the past
 * when step 2 looks — which means `purge_at <= NOW()` and `purge_at < NOW()` select
 * exactly the same rows here and NEITHER spelling is load-bearing.
 *
 * AN EARLIER VERSION OF THIS COMMENT CLAIMED OTHERWISE — that the `<=` was what made
 * the same-run collection work, justified by a frozen NOW() across the two steps. That
 * justification described a transaction that does not exist, and the claim was
 * untestable: changing `<=` to `<` left all 26 of this file's tests green. The `<=` is
 * kept because it is the honest spelling of the intent ("due now counts as due"), not
 * because anything depends on it. What DOES make same-run collection work is simply
 * that step 1 runs before step 2 in runOnce(), and THAT is tested: see "collects a
 * conversation no client ever reported on, and its bytes go with it", which asserts
 * mediaDoomed and mediaUnlinked both 1 from a single runOnce().
 *
 * Step 5 is the genuine opposite case: its two statements MUST share one frozen NOW(),
 * because the watermark it advances has to be the maximum over exactly the set of rows
 * the delete then removes. A second, later NOW() would let a body arrive between the
 * two and be deleted without being accounted for. That one IS red-proved (m5, m6).
 *
 * Safe to run on more than one instance. Every statement is set-based and conditional,
 * the unlink treats ENOENT as success, and the deleted_at write is guarded on
 * `deleted_at IS NULL`, so two concurrent runs converge instead of double-counting.
 *
 * Matches SubscriptionsSweep's discipline: the @Cron entry point never throws, because a
 * sweep is bookkeeping and a failed run must not take the process down — but unlike the
 * subscription sweep, a MISSED RUN HERE IS A RETENTION BREACH, not a stale cached column.
 * That is why failures are counted and alarmed rather than only logged.
 */

/**
 * How long a conversation whose client NEVER reported a session end is kept before the
 * sweep collects it.
 *
 * D5 arms keep_deadline from a CLIENT-REPORTED session end, so a phone that is
 * force-quit, killed, or out of signal never reports and keep_deadline stays NULL for
 * ever. Such a row matches NEITHER branch of cluster 2's predicate in step 3, so without
 * this pass it is immortal. idx_conversations_sweep_unarmed
 * (007_chat_threads.sql:170-172) exists for exactly this pass and nothing else.
 *
 * THE NUMBER IS TAKEN FROM THE PUBLISHED COPY, NOT INVENTED HERE. D1 chose to state the
 * sweeper's worst case rather than tighten it, and the privacy draft states "about nine
 * days ... if neither phone ever tells us the conversation ended". This constant is that
 * sentence, so the code and the page cannot disagree. See the measured bound in
 * worstCaseBound() below — the published sentence is right about THIS path and wrong
 * about the media path it is actually attached to.
 */
const UNARMED_BACKSTOP = '9 days';

/**
 * How long a closed-and-kept conversation's tombstone is held before the row goes.
 *
 * ANSWERED AND SETTLED: the owner confirmed 30 days. It was the last of the chat
 * decisions still formally open (it stood as "STILL UNANSWERED" in OWNER-DECISIONS.md
 * with 30 days as a default to use and flag), and the ruling had proposed 30 on the
 * grounds that it adds no figure the privacy page must not already state. It now
 * matches OUTBOX_BACKSTOP below, so the published page carries one number rather
 * than two that a reader would have to tell apart.
 *
 * Still the only place the literal lives, so changing it later remains a one-line edit.
 */
const TOMBSTONE_HOLD = '30 days';

/**
 * How long an unfetched message body waits in the outbox before the backstop takes it.
 * This is the figure already published as "If their phone never collects it, we delete it
 * after 30 days", and the bound that F4 accepted for a phone that never foregrounds.
 */
const OUTBOX_BACKSTOP = '30 days';

/** How often the @Cron entry point runs. Stated as a number so the bound can be derived. */
const SWEEP_PERIOD_HOURS = 1;

/**
 * Rows per statement, and how many statements a single run will issue before giving up
 * and saying so. A run therefore drains at most BATCH * MAX_BATCHES rows per step, and
 * the worst-case bounds below hold only while a backlog fits inside one run — which is
 * why exceeding it is logged at error level rather than silently retried next hour.
 */
const BATCH = 500;
const MAX_BATCHES = 50;

/** Consecutive failed unlinks of the SAME object before it is alarmed. */
const ALARM_AFTER_ATTEMPTS = 3;

/** The longest a path may be before we refuse to touch it. */
const MAX_RELATIVE_PATH_LENGTH = 512;

/**
 * One path segment. Deliberately narrow: it must begin with an alphanumeric, which is
 * what rejects '.', '..' and a leading '-', and it admits no separator of any kind.
 *
 * This is the same discipline as UsersService's UUID_RE check
 * (users.service.ts:11-17 — "a deletion is not a place to find out a path is wrong"),
 * generalised for one reason: the id that reaches purgeMedia() comes from a verified JWT
 * and is already a uuid, whereas conversation_media.object_path and
 * report_evidence.evidence_path are TEXT written by an upload path that does not exist
 * yet. A uuid test cannot be applied to a value whose shape is not yet decided, so the
 * guard is on the shape of every segment plus a containment check on the resolved
 * result. Both are belt and braces over a value that should already be safe; an unlink
 * is the last place to discover it is not.
 */
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ConversationSweepResult {
  /** Step 1: media rows whose purge_at was pulled forward to NOW(). */
  mediaDoomed: number;
  /** Step 2: objects whose bytes are gone and whose row now records that. */
  mediaUnlinked: number;
  /** Step 2: objects whose unlink failed. deleted_at was NOT set for these. */
  mediaUnlinkFailed: number;
  /** Step 3, cluster 2's predicate: consent lost, or tombstone held long enough. */
  conversationsDeletedDue: number;
  /** Step 3, the _unarmed pass: a client that never reported a session end (D5). */
  conversationsDeletedUnarmed: number;
  /** Step 4: evidence objects unlinked. */
  evidenceUnlinked: number;
  /** Step 4: evidence objects whose unlink failed. The row was NOT deleted. */
  evidenceUnlinkFailed: number;
  /** Step 4: evidence rows removed — the thing that makes the 90-day hold real. */
  evidenceRowsDeleted: number;
  /** Step 5: recipient watermarks advanced ahead of a body being destroyed. */
  outboxWatermarksAdvanced: number;
  /** Step 5: bodies destroyed by the backstop. */
  outboxBodiesDeleted: number;
  /** Anything that needs a human: a repeatedly failing unlink, or an overflowing run. */
  alarms: number;
}

/** The sweep's own worst-case retention bounds, derived from the constants above. */
export interface SweepBound {
  /** Hours between a media row's purge_at passing and its bytes being unlinked. */
  mediaExpiryToUnlinkHours: number;
  /** Hours from creation to deletion for a conversation no client ever reported on. */
  neverReportedConversationHours: number;
  /** Hours from closing to deletion for a kept conversation's tombstone. */
  keptTombstoneHours: number;
  /** Hours from acceptance to destruction for a body no device ever fetched. */
  unfetchedBodyHours: number;
  /** Hours between a report_evidence row's purge_at passing and the row going. */
  evidenceExpiryToDeleteHours: number;
}

/**
 * The bounds this implementation actually gives, as hours, from the constants above and
 * the @Cron period. Exported so a test can assert the published copy against the code
 * instead of against a design document.
 *
 * Each bound is `the interval + one sweep period`, because a row that becomes due one
 * second after a run starts waits for the next one. It assumes the backlog fits in a
 * single run (see BATCH/MAX_BATCHES) and that the unlink succeeds; a repeatedly failing
 * unlink is unbounded by construction, which is what the alarm is for.
 */
export function worstCaseBound(): SweepBound {
  const period = SWEEP_PERIOD_HOURS;
  const days = (interval: string) => parseInt(interval, 10) * 24;
  return {
    // Step 2 collects on purge_at alone. It does NOT wait for the conversation to be
    // doomed, closed or collected, which is the whole reason this number is one period
    // and not an interval plus one period.
    mediaExpiryToUnlinkHours: period,
    neverReportedConversationHours: days(UNARMED_BACKSTOP) + period,
    keptTombstoneHours: days(TOMBSTONE_HOLD) + period,
    unfetchedBodyHours: days(OUTBOX_BACKSTOP) + period,
    // purge_at is written by whatever creates the evidence row; the 90 days lives there,
    // not here. This sweep adds one period to whatever that is.
    evidenceExpiryToDeleteHours: period,
  };
}

@Injectable()
export class ConversationsSweep {
  private readonly logger = new Logger(ConversationsSweep.name);

  /**
   * F4 step 2's attempt counter, keyed by row id.
   *
   * PROCESS-LOCAL AND LOST ON RESTART, because conversation_media carries no attempt
   * column and 007 is applied and immutable — a durable counter is a new migration. What
   * this does give is an alarm from the instance that is actually failing, which is where
   * the error is legible; what it does not give is a count that survives a redeploy or
   * aggregates across instances.
   */
  private readonly unlinkAttempts = new Map<string, number>();

  /**
   * How many rows one batch selects. BATCH in production; a subclass lowers it so a
   * test can reach the multi-batch path without 500 fixtures.
   *
   * A TEST SEAM, NOT A MUTANT. The alternative was to edit BATCH itself for the run,
   * which proves a property of the edited file rather than of the shipped one. This
   * keeps the shipped value shipped and the branch reachable, which is what the
   * backlog test below needs in order to be able to fail at all.
   */
  protected get batchSize(): number {
    return BATCH;
  }

  /**
   * Rows whose unlink has already been attempted during the CURRENT run.
   *
   * WHY THIS EXISTS. The batch query selects `deleted_at IS NULL AND purge_at <= NOW()
   * ORDER BY purge_at LIMIT n`, and deleted_at is written only on a SUCCESSFUL unlink.
   * So a full batch of rows that cannot be unlinked was re-selected identically on
   * every one of the MAX_BATCHES iterations: BATCH * MAX_BATCHES = 25,000 attempts
   * against 500 real rows, an alarm blaming a backlog rather than the stuck rows, and
   * — the part that is a retention failure rather than wasted work — every other due
   * file behind them in purge_at order never attempted at all. Excluding what this run
   * has already tried makes the loop advance past them instead of spinning on them.
   *
   * Cleared at the start of each run. The DURABLE across-runs counter is
   * unlinkAttempts above, which is a different question (how many times has this row
   * ever failed) and is what the alarm reads.
   */
  private readonly attemptedThisRun = new Set<string>();

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async sweep(): Promise<void> {
    try {
      const result = await this.runOnce();
      this.report(result);
    } catch (error) {
      // A failed sweep must not take the process down. It IS, however, a retention
      // breach in progress rather than a stale cached column, so it is logged as an
      // alarm and not as a note.
      this.logger.error(
        'ALARM: conversation retention sweep failed; retention bounds are not being met',
        error instanceof Error ? error.stack : error,
      );
    }
  }

  /**
   * One pass of all five steps, in F4's order. Separated from the @Cron method so a test
   * can run it against a real database and read the counts.
   */
  async runOnce(): Promise<ConversationSweepResult> {
    const result: ConversationSweepResult = {
      mediaDoomed: 0,
      mediaUnlinked: 0,
      mediaUnlinkFailed: 0,
      conversationsDeletedDue: 0,
      conversationsDeletedUnarmed: 0,
      evidenceUnlinked: 0,
      evidenceUnlinkFailed: 0,
      evidenceRowsDeleted: 0,
      outboxWatermarksAdvanced: 0,
      outboxBodiesDeleted: 0,
      alarms: 0,
    };

    // Per-RUN state, cleared per run. unlinkAttempts is deliberately NOT cleared:
    // it is the across-runs count the 3-attempt alarm reads.
    this.attemptedThisRun.clear();

    await this.step1DoomMedia(result);
    await this.step2UnlinkMedia(result);
    await this.step3DeleteConversations(result);
    await this.step4PurgeEvidence(result);
    await this.step5OutboxBackstop(result);

    return result;
  }

  // ------------------------------------------------------------------ step 1

  /**
   * Pull purge_at forward to NOW() for media in a conversation that has lost consent, has
   * been closed, or was never armed and is past the backstop.
   *
   * THE THIRD BRANCH IS WHAT STOPS STEP 3 ORPHANING BYTES. Step 3's unarmed pass deletes
   * the conversation, conversation_media.conversation_id is ON DELETE CASCADE
   * (007_chat_threads.sql:244), and a cascaded row takes the only record of object_path
   * with it. Dooming first is what guarantees the bytes are reachable while the row that
   * names them still exists — which is the whole reason F4 numbers this step 1 and the
   * delete step 3.
   *
   * It only ever LOWERS purge_at, and only for rows still in the future, which makes it a
   * no-op on a second run. The column's contract is that a report RAISES purge_at and
   * the sweep lowers it to doom a file (007_chat_threads.sql:252-254), so this direction
   * is the sanctioned one.
   *
   * THE CITED-ORIGINAL QUESTION, SETTLED. This statement cannot tell "cited by a live
   * report" from "not cited", so it DOES doom a cited original, and that is correct.
   *
   * 008 added report_evidence.source_media_id and a matching partial index, and both
   * service agents in the build that wrote the media and report writers asked for a
   * `NOT EXISTS (... re.source_media_id = md.id ...)` clause to be added here. It is
   * deliberately NOT added, and the reason is the condition this comment used to end on:
   * "that holds only while the copy is actually made". THE COPY IS NOW MADE.
   * reports.service.ts writes the bytes to `evidence/<reportId>/<evidenceId>.bin` with
   * its own sha256, its own 90-day purge_at, and — measured in
   * reports.evidence.spec.ts — survival of the original's unlink AND of Delete Account
   * on BOTH accounts, because users.service.ts only removes `users/<uuid>` while the
   * evidence namespace is `evidence/**`.
   *
   * So the clause would buy no evidence, and it would COST retention: skipping the doom
   * leaves a closed or consent-lost conversation's photo on disk until its own 30-day
   * purge_at instead of deleting it at closure. For a product whose worst outcome is a
   * stored photo of someone in distress, keeping a file longer for no evidentiary
   * benefit is the wrong direction. source_media_id stays what 008 built it to be:
   * provenance that says which file the copy came from, outliving the file by design
   * (which is why it is a bare uuid with no foreign key).
   *
   * reports.evidence.spec.ts measures both halves against real rows — that the original
   * IS doomed, and that the evidence is untouched when it happens.
   */
  private async step1DoomMedia(result: ConversationSweepResult): Promise<void> {
    const rows = await this.dataSource.query<Array<{ n: string }>>(
      `WITH doomed AS (
         UPDATE conversation_media md
            SET purge_at = NOW()
          WHERE md.deleted_at IS NULL
            AND md.purge_at > NOW()
            AND EXISTS (
                  SELECT 1
                    FROM conversations c
                   WHERE c.id = md.conversation_id
                     AND (
                           -- consent lost: armed, the deadline passed, never kept
                           (c.kept_at IS NULL
                            AND c.keep_deadline IS NOT NULL
                            AND c.keep_deadline < NOW())
                           -- never armed and past the backstop (D5): the population
                           -- step 3's unarmed pass is about to delete
                        OR (c.kept_at IS NULL
                            AND c.keep_deadline IS NULL
                            AND c.created_at < NOW() - $1::interval)
                           -- closed: one of the two people left
                        OR c.closed_at IS NOT NULL
                         )
                )
         RETURNING md.id
       )
       SELECT count(*)::text AS n FROM doomed`,
      [UNARMED_BACKSTOP],
    );
    result.mediaDoomed = Number(rows[0]?.n ?? 0);
  }

  // ------------------------------------------------------------------ step 2

  /**
   * Unlink the bytes, THEN set deleted_at. In that order, per F4, and the order is the
   * point: deleted_at is what takes the row out of idx_conv_media_sweep
   * (007_chat_threads.sql:261-262), so setting it first and then failing to unlink leaves
   * a file that no later run will ever consider again. Unlinking first and then failing
   * to record it leaves a row that the next run retries — a wasted ENOENT, which this
   * treats as success.
   */
  private async step2UnlinkMedia(result: ConversationSweepResult): Promise<void> {
    const root = this.mediaRoot(result, 'conversation_media');
    if (root === null) {
      return;
    }

    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const rows = await this.dataSource.query<
        Array<{ id: string; object_path: string }>
      >(
        `SELECT id, object_path
           FROM conversation_media
          WHERE deleted_at IS NULL
            AND purge_at <= NOW()
            AND NOT (id = ANY($2::uuid[]))
          ORDER BY purge_at
          LIMIT $1`,
        [this.batchSize, Array.from(this.attemptedThisRun)],
      );
      if (rows.length === 0) {
        return;
      }

      for (const row of rows) {
        this.attemptedThisRun.add(row.id);
        const unlinked = await this.unlink(root, row.object_path, row.id, result);
        if (!unlinked) {
          result.mediaUnlinkFailed++;
          continue;
        }
        // Only now. The bytes are provably gone.
        await this.dataSource.query(
          `UPDATE conversation_media
              SET deleted_at = NOW()
            WHERE id = $1 AND deleted_at IS NULL`,
          [row.id],
        );
        this.unlinkAttempts.delete(row.id);
        result.mediaUnlinked++;
      }

      if (rows.length < this.batchSize) {
        return;
      }
    }

    result.alarms++;
    this.logger.error(
      `ALARM: media unlink backlog exceeded ${this.batchSize * MAX_BATCHES} rows ` +
        'in one run; the published media bound does not hold until it drains',
    );
  }

  // ------------------------------------------------------------------ step 3

  /**
   * TWO deletes, deliberately, and the first one's predicate is cluster 2's verbatim.
   *
   * (a) cluster 2's predicate ONLY. F4 is explicit that the variant which adds a bare
   *     `OR closed_at IS NOT NULL` MUST NOT SHIP: closed_at is set the moment either
   *     person leaves, so that disjunct hard-deletes the tombstone inside the hour and
   *     the other phone is told the thread never existed instead of that it is gone.
   *     Both branches below test kept_at, and that is not an accident:
   *       kept_at IS NULL     -> consent was never completed, the deadline decides;
   *       kept_at IS NOT NULL -> it was kept, so closing starts a HOLD, not a delete.
   *
   * (b) the _unarmed pass. Cluster 2's predicate cannot see a row with keep_deadline
   *     NULL: branch one requires `keep_deadline IS NOT NULL` and branch two requires
   *     `kept_at IS NOT NULL`. A conversation whose client died without reporting a
   *     session end is neither, so under (a) alone it is IMMORTAL. This is D5's common
   *     case, not an exotic one, and the predicate below is written to match
   *     idx_conversations_sweep_unarmed exactly so the index is the one that serves it.
   *
   * THE ONE THING ADDED TO BOTH, AND WHY (declared as a deviation, not slipped in):
   * `NOT EXISTS (... conversation_media ... deleted_at IS NULL)`. It NARROWS; it cannot
   * reintroduce the tombstone bug. Without it, a conversation whose step-2 unlink failed
   * is deleted anyway, conversation_media cascades, and the bytes become unreachable —
   * the exact loss step 2's ordering exists to prevent, arriving one step later. The cost
   * is that an unlink which can never succeed makes its conversation immortal; that is
   * what the step-2 alarm is for, and a row stuck behind a human is better than bytes
   * nobody can find.
   */
  private async step3DeleteConversations(result: ConversationSweepResult): Promise<void> {
    const due = await this.dataSource.query<Array<{ n: string }>>(
      `WITH gone AS (
         DELETE FROM conversations c
          WHERE (
                  (c.kept_at IS NULL
                   AND c.keep_deadline IS NOT NULL
                   AND c.keep_deadline < NOW())
               OR (c.kept_at IS NOT NULL
                   AND c.closed_at IS NOT NULL
                   AND c.closed_at < NOW() - $1::interval)
                )
            AND NOT EXISTS (
                  SELECT 1 FROM conversation_media md
                   WHERE md.conversation_id = c.id
                     AND md.deleted_at IS NULL
                )
         RETURNING c.id
       )
       SELECT count(*)::text AS n FROM gone`,
      [TOMBSTONE_HOLD],
    );
    result.conversationsDeletedDue = Number(due[0]?.n ?? 0);

    const unarmed = await this.dataSource.query<Array<{ n: string }>>(
      `WITH gone AS (
         DELETE FROM conversations c
          WHERE c.kept_at IS NULL
            AND c.keep_deadline IS NULL
            AND c.created_at < NOW() - $1::interval
            AND NOT EXISTS (
                  SELECT 1 FROM conversation_media md
                   WHERE md.conversation_id = c.id
                     AND md.deleted_at IS NULL
                )
         RETURNING c.id
       )
       SELECT count(*)::text AS n FROM gone`,
      [UNARMED_BACKSTOP],
    );
    result.conversationsDeletedUnarmed = Number(unarmed[0]?.n ?? 0);
  }

  // ------------------------------------------------------------------ step 4

  /**
   * Purge report_evidence: unlink evidence_path, set deleted_at, then delete the row.
   *
   * F4 calls this the most important of the five and the reason is not subtle: until this
   * method existed, NOTHING ANYWHERE purged report_evidence. The 90-day hold stated on
   * the privacy page and in the Android settings screen was, in fact, unbounded — the
   * table's own comment says so (007_chat_threads.sql:334-336). This is not a new
   * promise being built; it is an already-published one becoming true.
   *
   * The row delete is guarded on `deleted_at IS NOT NULL OR evidence_path IS NULL`, which
   * is the same ordering argument as step 2 pushed one row further: deleting the row
   * before the bytes are provably gone destroys the only record of evidence_path, and
   * evidence_path is UNIQUE precisely so the unlink is one-to-one with a row
   * (007_chat_threads.sql:350-352). A text row has no bytes, so `evidence_path IS NULL`
   * is the branch that lets it go without an unlink.
   *
   * It does not matter here that report_evidence survives both accounts (D7): purge_at is
   * the only clock this step reads, which is what makes "neither of them can remove it"
   * bounded rather than permanent.
   */
  private async step4PurgeEvidence(result: ConversationSweepResult): Promise<void> {
    const root = this.mediaRoot(result, 'report_evidence');

    if (root !== null) {
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const rows = await this.dataSource.query<
          Array<{ id: string; evidence_path: string }>
        >(
          `SELECT id, evidence_path
             FROM report_evidence
            WHERE deleted_at IS NULL
              AND purge_at <= NOW()
              AND evidence_path IS NOT NULL
              AND NOT (id = ANY($2::uuid[]))
            ORDER BY purge_at
            LIMIT $1`,
          [this.batchSize, Array.from(this.attemptedThisRun)],
        );
        if (rows.length === 0) {
          break;
        }

        for (const row of rows) {
          // Same per-run exclusion as step 2, and for the same reason: deleted_at is
          // written only on a successful unlink, so without this a full batch of rows
          // that cannot be unlinked is re-selected identically on every iteration and
          // every evidence row behind them in purge_at order is never attempted. The
          // set is shared with step 2 and keyed by row id; a media id and an evidence
          // id are both uuids and do not collide.
          this.attemptedThisRun.add(row.id);
          const unlinked = await this.unlink(root, row.evidence_path, row.id, result);
          if (!unlinked) {
            result.evidenceUnlinkFailed++;
            continue;
          }
          await this.dataSource.query(
            `UPDATE report_evidence
                SET deleted_at = NOW()
              WHERE id = $1 AND deleted_at IS NULL`,
            [row.id],
          );
          this.unlinkAttempts.delete(row.id);
          result.evidenceUnlinked++;
        }

        if (rows.length < this.batchSize) {
          break;
        }
        if (batch === MAX_BATCHES - 1) {
          result.alarms++;
          this.logger.error(
            `ALARM: evidence unlink backlog exceeded ${this.batchSize * MAX_BATCHES} ` +
              'rows in one run; the 90-day evidence hold does not hold until it drains',
          );
        }
      }
    }

    const deleted = await this.dataSource.query<Array<{ n: string }>>(
      `WITH gone AS (
         DELETE FROM report_evidence re
          WHERE re.purge_at <= NOW()
            AND (re.deleted_at IS NOT NULL OR re.evidence_path IS NULL)
         RETURNING re.id
       )
       SELECT count(*)::text AS n FROM gone`,
    );
    result.evidenceRowsDeleted = Number(deleted[0]?.n ?? 0);
  }

  // ------------------------------------------------------------------ step 5

  /**
   * The 30-day outbox backstop. Advance the recipient's counters to the highest n about
   * to be destroyed, and only THEN delete the bodies.
   *
   * WHY THE ORDER IS LOAD-BEARING: the watermark is computed as MAX(sender_n) over the
   * rows being deleted. Delete first and that MAX is over the empty set, so the counters
   * never move and the recipient carries an unread badge for ever, for a message that no
   * longer exists and that no fetch can ever return (the fetch's range is
   * `sender_n > me.acked_n`). The badge is not cosmetic: it is a permanent, unclearable
   * claim that there is something to read.
   *
   * ONE TRANSACTION, because NOW() must be frozen across the two statements: the maximum
   * has to be taken over exactly the set the delete then removes. Two transactions would
   * let a body land between them and be deleted without being counted — the same
   * permanent badge, arriving by a different route.
   *
   * IT ADVANCES read_n AS WELL AS acked_n, AND F4 NAMES ONLY acked_n. That is a
   * deliberate, declared departure, because F3's unread formula is
   * `GREATEST(COALESCE(peer.sent_n,0) - me.read_n, 0)` — it reads read_n, not acked_n.
   * Advancing acked_n alone makes the body unfetchable and leaves the badge at exactly
   * the value it had, which is the state F4 wrote this step to prevent. MEASURED, both
   * ways, in the spec. Note that this is NOT F2's defect in reverse: F2 forbids a
   * MARK-READ from advancing acked_n, because that acknowledges bodies a device never
   * received and destroys them. Here the body is being destroyed anyway by a published
   * 30-day rule, and the choice is only whether the recipient is left with a badge they
   * can never clear.
   *
   * read_n <= acked_n (007_chat_threads.sql:234) survives it: both sides take GREATEST
   * against the same max_n, so if read_n <= acked_n held before it holds after.
   */
  private async step5OutboxBackstop(result: ConversationSweepResult): Promise<void> {
    await this.dataSource.transaction(async (manager: EntityManager) => {
      const advanced = await manager.query<Array<{ n: string }>>(
        `WITH doomed AS (
           SELECT o.conversation_id, o.sender_id, MAX(o.sender_n) AS max_n
             FROM conversation_outbox o
            WHERE o.created_at < NOW() - $1::interval
            GROUP BY o.conversation_id, o.sender_id
         ),
         bumped AS (
           UPDATE conversation_members m
              SET acked_n = GREATEST(m.acked_n, d.max_n),
                  read_n  = GREATEST(m.read_n,  d.max_n)
             FROM doomed d
            WHERE m.conversation_id = d.conversation_id
              AND m.user_id        <> d.sender_id
           RETURNING m.user_id
         )
         SELECT count(*)::text AS n FROM bumped`,
        [OUTBOX_BACKSTOP],
      );
      result.outboxWatermarksAdvanced = Number(advanced[0]?.n ?? 0);

      const deleted = await manager.query<Array<{ n: string }>>(
        `WITH gone AS (
           DELETE FROM conversation_outbox o
            WHERE o.created_at < NOW() - $1::interval
           RETURNING o.sender_n
         )
         SELECT count(*)::text AS n FROM gone`,
        [OUTBOX_BACKSTOP],
      );
      result.outboxBodiesDeleted = Number(deleted[0]?.n ?? 0);
    });
  }

  // ---------------------------------------------------------------- plumbing

  /**
   * The configured media root, or null with an alarm raised.
   *
   * Returning null rather than throwing is deliberate: with no root nothing can be
   * unlinked, and step 3's media guard then refuses to delete the conversations whose
   * bytes are still there, so a misconfigured instance retains data loudly instead of
   * destroying the only record of where that data is.
   */
  private mediaRoot(result: ConversationSweepResult, what: string): string | null {
    const root = this.config.get<string>('media.root');
    if (!root) {
      result.alarms++;
      this.logger.error(
        `ALARM: media.root is not configured; ${what} bytes were not purged and the ` +
          'retention bound is not being met',
      );
      return null;
    }
    return root;
  }

  /**
   * Unlink one object. True means the bytes are gone, which is the only thing that
   * licenses the caller to write deleted_at or delete the row.
   *
   * ENOENT IS SUCCESS. A row whose file is already absent is the normal result of a
   * retry, of a concurrent instance, or of a crash between the unlink and the
   * deleted_at write; treating it as failure would wedge that row for ever.
   */
  private async unlink(
    root: string,
    relative: string,
    rowId: string,
    result: ConversationSweepResult,
  ): Promise<boolean> {
    let absolute: string;
    try {
      absolute = resolveUnderRoot(root, relative);
    } catch (error) {
      // Shape only. Never the path itself: it can carry a user-supplied filename.
      result.alarms++;
      this.logger.error(
        `ALARM: refusing to unlink ${rowId}: ${(error as Error).message}`,
      );
      return false;
    }

    try {
      await fs.unlink(absolute);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return true;
      }
      const attempts = (this.unlinkAttempts.get(rowId) ?? 0) + 1;
      this.unlinkAttempts.set(rowId, attempts);
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      if (attempts >= ALARM_AFTER_ATTEMPTS) {
        result.alarms++;
        this.logger.error(
          `ALARM: ${rowId} has failed to unlink ${attempts} times (${code}); its bytes ` +
            'are past their retention deadline and still on disk',
        );
      } else {
        this.logger.warn(`unlink failed for ${rowId} (${code}), attempt ${attempts}`);
      }
      return false;
    }
  }

  private report(result: ConversationSweepResult): void {
    const touched =
      result.mediaDoomed +
      result.mediaUnlinked +
      result.conversationsDeletedDue +
      result.conversationsDeletedUnarmed +
      result.evidenceUnlinked +
      result.evidenceRowsDeleted +
      result.outboxBodiesDeleted;

    if (touched > 0) {
      this.logger.log(
        `Conversation sweep: media ${result.mediaDoomed} doomed / ` +
          `${result.mediaUnlinked} unlinked, conversations ` +
          `${result.conversationsDeletedDue} due + ` +
          `${result.conversationsDeletedUnarmed} unarmed, evidence ` +
          `${result.evidenceUnlinked} unlinked / ${result.evidenceRowsDeleted} purged, ` +
          `outbox ${result.outboxBodiesDeleted} bodies released behind ` +
          `${result.outboxWatermarksAdvanced} watermark(s)`,
      );
    }

    if (result.mediaUnlinkFailed > 0 || result.evidenceUnlinkFailed > 0) {
      this.logger.error(
        `ALARM: ${result.mediaUnlinkFailed} media and ${result.evidenceUnlinkFailed} ` +
          'evidence object(s) are past their deadline and could not be unlinked',
      );
    }
  }
}

/**
 * Resolve a stored relative path under the media root, or refuse.
 *
 * Two independent checks, because either alone has a hole: the segment test rejects '..'
 * and separators before resolution, and the containment test catches anything the first
 * test's character class might admit on a platform whose separator is not '/'. A path
 * that fails either is not deleted — it is alarmed. The reasoning is UsersService's
 * (users.service.ts:11-17): '..' segments would walk out of the media root, and a
 * deletion is not a place to find out a path is wrong.
 *
 * Exported for the spec, which asserts the refusals rather than assuming them.
 */
export function resolveUnderRoot(root: string, relative: string): string {
  if (!relative) {
    throw new Error('empty stored path');
  }
  if (relative.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new Error('stored path is implausibly long');
  }
  if (path.isAbsolute(relative)) {
    throw new Error('stored path is absolute');
  }
  const segments = relative.split('/');
  for (const segment of segments) {
    if (!SAFE_SEGMENT_RE.test(segment)) {
      throw new Error('stored path has a segment that is not a safe name');
    }
  }
  const resolvedRoot = path.resolve(root);
  const absolute = path.resolve(resolvedRoot, relative);
  if (absolute === resolvedRoot || !absolute.startsWith(resolvedRoot + path.sep)) {
    throw new Error('stored path does not resolve inside the media root');
  }
  return absolute;
}
