import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as crypto from 'crypto';

import { User, SubscriptionTier } from '../../database/entities/user.entity';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { AnonymousAuthDto } from './dto/auth.dto';

/**
 * Did this fail because a unique index refused a duplicate?
 *
 * SQLSTATE 23505, read off the driver's error rather than matched against the
 * message text: messages are localised and reworded between PostgreSQL releases,
 * and a string match here would quietly stop working on an upgrade and turn a
 * handled race back into a 500.
 *
 * EXPORTED so the spec checks the shipped predicate instead of its own copy.
 */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    // TypeORM wraps the driver error and copies `code` onto the QueryFailedError.
    ((error as { code?: unknown }).code === '23505' ||
      (error as { driverError?: { code?: unknown } }).driverError?.code === '23505')
  );
}

export interface JwtPayload {
  sub: string; // user id
  anonymous: boolean;
  subscriptionTier: string;
  iat?: number;
  exp?: number;
}

export interface AuthResponse {
  accessToken: string;
  expiresIn: string;
  user: {
    id: string;
    anonymous: boolean;
    subscriptionTier: string;
    createdAt: Date;
  };
}

export interface TurnCredentials {
  username: string;
  credential: string;
  ttl: number;
  urls: string[];
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  /**
   * Authenticate or create anonymous user
   */
  async authenticateAnonymous(dto: AnonymousAuthDto): Promise<AuthResponse> {
    let user: User | null = null;

    // Check if user exists with this device ID
    if (dto.deviceId) {
      user = await this.userRepository.findOne({
        where: { deviceId: dto.deviceId },
      });
    }

    // Create new anonymous user if not found
    if (!user) {
      const fresh = this.userRepository.create({
        anonymous: true,
        deviceId: dto.deviceId,
        locale: dto.locale || 'en',
        subscriptionTier: SubscriptionTier.FREE,
      });
      try {
        await this.userRepository.save(fresh);
        user = fresh;
        this.logger.log(`New anonymous user created: ${user.id}`);
      } catch (error) {
        // 010_device_id_unique.sql made device_id UNIQUE, which closes a race this
        // method has always had: two concurrent first-launches both find nothing and
        // both insert. Before the constraint that produced TWO accounts for one phone
        // and the install then signed into an arbitrary one of them. With the
        // constraint the loser gets 23505 instead — and without this branch that
        // would be a 500 on the very first request a new user ever makes.
        //
        // 23505 here means the row we wanted now EXISTS, created by the request that
        // won. Reading it back is the whole fix: both callers end up on the same
        // account, which is what the constraint is for.
        if (!isUniqueViolation(error) || !dto.deviceId) {
          throw error;
        }
        const winner = await this.userRepository.findOne({
          where: { deviceId: dto.deviceId },
        });
        if (!winner) {
          // The conflicting row vanished between the insert and this read — only
          // possible if something deleted the account in that window. Nothing is
          // recoverable here and inventing a second account would defeat the
          // constraint, so the original error stands.
          throw error;
        }
        user = winner;
        this.logger.log(`Concurrent first launch resolved to ${user.id}`);
        // The winner's row is an existing account, so it gets the same last-seen
        // touch any returning install gets.
        user.lastSeenAt = new Date();
        await this.userRepository.save(user);
      }
    } else {
      // Update last seen
      user.lastSeenAt = new Date();
      await this.userRepository.save(user);
    }

    // Derived, not users.subscription_tier. The signalling service enforces call
    // limits from this claim and cannot reach the database, so a token minted from the
    // cached column would keep granting Plus for its whole lifetime after a lapse.
    const tier = await this.subscriptions.currentTier(user.id);

    const payload: JwtPayload = {
      sub: user.id,
      anonymous: user.anonymous,
      subscriptionTier: tier,
    };

    const accessToken = this.jwtService.sign(payload);

    return {
      accessToken,
      expiresIn: this.configService.get<string>('jwt.expiresIn') ?? '15m',
      user: {
        id: user.id,
        anonymous: user.anonymous,
        subscriptionTier: tier,
        createdAt: user.createdAt,
      },
    };
  }

  /**
   * Validate JWT payload and return user
   */
  async validateUser(payload: JwtPayload): Promise<User | null> {
    return this.userRepository.findOne({
      where: { id: payload.sub },
    });
  }

  /**
   * Generate time-limited TURN credentials
   */
  generateTurnCredentials(userId: string): TurnCredentials {
    const ttl = this.configService.get<number>('turn.ttl') ?? 3600;
    const secret = this.configService.get<string>('turn.secret') ?? '';
    const turnUrl = this.configService.get<string>('turn.url') ?? 'turn:localhost:3478';
    const stunUrl = this.configService.get<string>('turn.stunUrl') ?? 'stun:localhost:3478';

    // Timestamp for credential expiry (Unix time + TTL)
    const timestamp = Math.floor(Date.now() / 1000) + ttl;
    const username = `${timestamp}:${userId}`;

    // Generate HMAC-SHA1 credential
    const hmac = crypto.createHmac('sha1', secret);
    hmac.update(username);
    const credential = hmac.digest('base64');

    return {
      username,
      credential,
      ttl,
      urls: [stunUrl, turnUrl],
    };
  }

  /**
   * Refresh access token
   */
  async refreshToken(userId: string): Promise<{ accessToken: string } | null> {
    const user = await this.userRepository.findOne({
      where: { id: userId },
    });

    if (!user) {
      return null;
    }

    // Refresh is the moment a lapse should bite: a short-lived token minted from the
    // cached column would otherwise renew Plus indefinitely.
    const payload: JwtPayload = {
      sub: user.id,
      anonymous: user.anonymous,
      subscriptionTier: await this.subscriptions.currentTier(user.id),
    };

    return {
      accessToken: this.jwtService.sign(payload),
    };
  }
}

