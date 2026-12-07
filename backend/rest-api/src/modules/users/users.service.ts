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
  }
}
