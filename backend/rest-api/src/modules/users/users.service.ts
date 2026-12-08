import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { promises as fs } from 'fs';
import * as path from 'path';
import { Repository } from 'typeorm';

import { User } from '../../database/entities/user.entity';

/**
 * The id that reaches purgeMedia comes from a verified JWT, so it is already
 * a uuid in every path we ship. The check is here anyway because the value is
 * about to be concatenated into a filesystem path: if an id ever stops being a
 * uuid, '..' segments would walk out of the media root and rm -r the wrong
 * tree. A deletion is not a place to find out.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Mark an account's media rows as having lost their bytes.
 *
 * EXPORTED so the spec can run THESE BYTES against a real database instead of a
 * retyped copy. A test that rewrites the statement it is checking tests only
 * itself, and this project has already shipped two guards that were green over
 * the thing they were supposed to catch.
 *
 * `AND deleted_at IS NULL` is what stops a second pass rewriting a timestamp the
 * sweep already set — deleted_at's whole audit value is that it says WHEN, so
 * moving it would destroy the only thing it is for. It also bounds the row count,
 * which is what makes the log line below mean something.
 *
 * It was written as `SET deleted_at = COALESCE(deleted_at, NOW())` with that same
 * guard, and MUTATION TESTING SHOWED THE PAIR WAS REDUNDANT: removing the COALESCE
 * alone kept all five tests green, and removing the guard alone kept all five
 * green, because either clause protects on its own. Only removing BOTH went red.
 * So neither was individually covered, which is the shape of a defensive branch
 * nothing tests. One clause now does the work and the test can fail if it goes.
 */
export const MARK_UPLOADER_MEDIA_DELETED = `
UPDATE conversation_media
   SET deleted_at = NOW()
 WHERE object_path LIKE $1
   AND deleted_at IS NULL`;

/**
 * The LIKE pattern for everything this account uploaded.
 *
 * Mirrors objectPathFor() in the media module — `users/<uploaderId>/<mediaId>` —
 * and the spec asserts the two agree, so a change to the storage layout cannot
 * quietly orphan this statement.
 */
export function uploaderPathPrefix(userId: string): string {
  return `users/${userId}/%`;
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly config: ConfigService,
  ) {}

  /**
   * Delete Account.
   *
   * The users row is authoritative: once it is gone the account is gone, and
   * every CASCADE child (profiles, boundaries, shares, availability, blocks,
   * subscriptions, payments) goes with it. Media is unlinked afterwards, and a
   * failure there is logged but NOT raised: the row is already gone, so turning
   * it into a 500 would tell the caller the deletion failed when it did not.
   * The expiry sweeper is the documented backstop for the leftovers (owner
   * decision D1).
   */
  async deleteAccount(userId: string): Promise<{ deleted: true }> {
    const result = await this.users.delete({ id: userId });
    if (!result.affected) {
      throw new NotFoundException('User not found');
    }

    try {
      await this.purgeMedia(userId);
    } catch (err) {
      // Presence and shape only — never the path's contents.
      this.logger.error(
        `media purge failed for a deleted account: ${(err as Error).message}`,
      );
    }

    return { deleted: true };
  }

  /** Flip this account's last-seen participation. See D4 and the DTO. */
  async setLastSeenEnabled(
    userId: string,
    enabled: boolean,
  ): Promise<{ lastSeenEnabled: boolean }> {
    const result = await this.users.update({ id: userId }, { lastSeenEnabled: enabled });
    if (!result.affected) {
      throw new NotFoundException('User not found');
    }
    return { lastSeenEnabled: enabled };
  }

  /**
   * Read another user's last_seen_at, subject to the reciprocal gate (D4).
   *
   * BOTH halves are enforced here, in this order:
   *   1. the viewer's own flag — someone who has turned last-seen off is BLIND,
   *      and this is checked before the target is even loaded, so the service
   *      cannot leak the answer through timing or through a NotFound;
   *   2. the target's flag — someone who has turned it off is HIDDEN.
   *
   * A gated answer is `null`, which is exactly what "never seen" looks like.
   * That collision is deliberate: an observer must not be able to tell "hidden"
   * from "has not been online yet".
   */
  async lastSeenFor(
    viewerId: string,
    targetId: string,
  ): Promise<{ lastSeenAt: Date | null }> {
    const viewer = await this.users.findOne({
      where: { id: viewerId },
      select: ['id', 'lastSeenEnabled'],
    });
    if (!viewer) {
      throw new NotFoundException('User not found');
    }
    if (!viewer.lastSeenEnabled) {
      return { lastSeenAt: null };
    }

    const target = await this.users.findOne({
      where: { id: targetId },
      select: ['id', 'lastSeenEnabled', 'lastSeenAt'],
    });
    if (!target) {
      throw new NotFoundException('User not found');
    }
    if (!target.lastSeenEnabled) {
      return { lastSeenAt: null };
    }

    return { lastSeenAt: target.lastSeenAt ?? null };
  }

  private async purgeMedia(userId: string): Promise<void> {
    if (!UUID_RE.test(userId)) {
      throw new Error('refusing to purge media for an id that is not a uuid');
    }
    const root = this.config.get<string>('media.root');
    if (!root) {
      throw new Error('media.root is not configured; media was not purged');
    }
    // force: true makes "no media for this user" a no-op rather than an error.
    await fs.rm(path.join(path.resolve(root), 'users', userId), {
      recursive: true,
      force: true,
    });

    await this.markUploaderMediaDeleted(userId);
  }

  /**
   * Record that this account's media bytes are gone.
   *
   * Without this the row says the bytes exist after they have been removed, and
   * three things go wrong, all of them measured rather than feared:
   *   the read path 404s on a row that still advertises itself;
   *   the sweep's step 2 collects the row, tries to unlink a path that is not
   *     there, and increments unlink_attempts toward an alarm about a failure
   *     that is really a success nobody recorded;
   *   and the generated retention document's claim that object_path is "kept
   *     after the unlink so the deletion is auditable" is false, because the
   *     thing that would make it auditable — deleted_at — is never set.
   *
   * MATCHED ON object_path, NOT ON uploader_id, and that is the whole reason this
   * is not a one-liner. conversation_media.uploader_id is ON DELETE SET NULL
   * (007_chat_threads.sql:245) and deleteAccount removes the users row BEFORE it
   * calls this, so by now every one of these rows has uploader_id = NULL and the
   * obvious query would match nothing and silently report success. object_path is
   * `users/<uploaderId>/<mediaId>` (media.service.ts:71-73), it is never rewritten,
   * and it still carries the id.
   *
   * AFTER the unlink, never before, for the same reason the sweep orders its own
   * steps that way: a crash between the two leaves a row whose bytes are gone and
   * whose deleted_at is still NULL, which the sweep retries harmlessly. The
   * reverse order would leave a row claiming a deletion that had not happened.
   *
   * COALESCE so a row the sweep already closed keeps its original timestamp: this
   * is a backstop for rows nothing else reached, not a rewriter of history.
   */
  private async markUploaderMediaDeleted(userId: string): Promise<void> {
    // The id is already proven to be a uuid above, so it cannot carry a LIKE
    // metacharacter; it is still bound as a parameter rather than interpolated.
    const result = await this.users.manager.query(
      MARK_UPLOADER_MEDIA_DELETED,
      [uploaderPathPrefix(userId)],
    );
    // Presence and shape only — never a path, never a body.
    this.logger.log(
      `marked ${Array.isArray(result) ? result.length : 0} media row(s) deleted for a removed account`,
    );
  }
}
