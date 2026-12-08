import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { SubscriptionTier, User } from '../../database/entities/user.entity';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { AuthService, isUniqueViolation } from './auth.service';

/**
 * Two first-launches at once must land on ONE account.
 *
 * users.device_id is the whole credential, and 001_init.sql indexed it without making
 * it unique. authenticateAnonymous does findOne-then-insert, so two concurrent
 * requests for a new phone both found nothing and both inserted: TWO accounts for one
 * device, after which the install signed into whichever row the planner returned.
 * Half a person's history became unreachable from their own phone, silently.
 *
 * 010_device_id_unique.sql closes that at the database. The constraint alone is not
 * the whole fix: it converts the silent split into SQLSTATE 23505, which without
 * handling is a 500 on the very first request a new user ever makes. These tests are
 * about the handling.
 *
 * THE CONSTRAINT ITSELF IS NOT TESTED HERE — it is verified against a real PostgreSQL
 * in deploy/test-migrations.sh case 12, including that 010 refuses to apply to a
 * database that already holds duplicates. This file mocks the repository ON PURPOSE,
 * because what it exercises is a catch branch, and the only way to reach it with a
 * real database is to lose a race deliberately.
 */
describe('AuthService — two first launches at once', () => {
  let service: AuthService;
  let findOne: jest.Mock;
  let save: jest.Mock;

  const winner: Partial<User> = {
    id: 'the-winner',
    anonymous: true,
    deviceId: 'phone-A',
    subscriptionTier: SubscriptionTier.FREE,
  };

  /** What TypeORM hands back when a unique index refuses an insert. */
  const uniqueViolation = () =>
    Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      driverError: { code: '23505' },
    });

  beforeEach(async () => {
    findOne = jest.fn();
    save = jest.fn();

    const module = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: getRepositoryToken(User), useValue: { findOne, save, create: (x: object) => ({ ...x }) } },
        { provide: JwtService, useValue: { sign: () => 'token' } },
        {
          provide: ConfigService,
          useValue: { get: (k: string) => (k === 'jwt.expiresIn' ? '15m' : undefined) },
        },
        {
          provide: SubscriptionsService,
          useValue: { currentTier: async () => SubscriptionTier.FREE },
        },
      ],
    }).compile();

    service = module.get(AuthService);
  });

  it('the loser of the race gets the winner\'s account, not an error', async () => {
    // Both requests find nothing. Ours inserts second and the index refuses it.
    findOne.mockResolvedValueOnce(null); // the initial lookup
    save.mockRejectedValueOnce(uniqueViolation()); // our insert loses
    findOne.mockResolvedValueOnce(winner); // the winner's row, read back
    save.mockResolvedValueOnce(winner); // last-seen touch

    const result = await service.authenticateAnonymous({ deviceId: 'phone-A' });

    // The whole point: one phone, one account, and no 500 on a new user's first
    // ever request.
    expect(result.user.id).toBe('the-winner');
  });

  it('a failure that is NOT a duplicate is still an error', async () => {
    // The catch must not swallow everything it sees. A connection drop or a NOT NULL
    // violation is not a lost race, and turning it into a silent re-read would hide a
    // real fault behind a successful login.
    findOne.mockResolvedValueOnce(null);
    save.mockRejectedValueOnce(Object.assign(new Error('connection terminated'), { code: '08006' }));

    await expect(service.authenticateAnonymous({ deviceId: 'phone-A' })).rejects.toThrow(
      'connection terminated',
    );
  });

  it('a duplicate whose row then vanishes is an error, not a second account', async () => {
    // 23505 said the row exists; the read says it does not, so something deleted the
    // account in that window. Creating another one would defeat the constraint we
    // just added, so the original error stands.
    findOne.mockResolvedValueOnce(null);
    save.mockRejectedValueOnce(uniqueViolation());
    findOne.mockResolvedValueOnce(null);

    await expect(service.authenticateAnonymous({ deviceId: 'phone-A' })).rejects.toThrow(
      'duplicate key',
    );
    // And it did NOT quietly insert a replacement.
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('an ordinary first launch still creates one account', async () => {
    // The common path must not have been broken by the catch.
    findOne.mockResolvedValueOnce(null);
    save.mockResolvedValueOnce(undefined);

    const result = await service.authenticateAnonymous({ deviceId: 'phone-B' });
    expect(result.accessToken).toBe('token');
    expect(save).toHaveBeenCalledTimes(1);
  });

  describe('recognising the violation', () => {
    it('reads the SQLSTATE, not the message text', () => {
      // Message wording is localised and changes between PostgreSQL releases. A
      // string match would stop working on an upgrade and turn a handled race back
      // into a 500, with nothing failing to say so.
      expect(isUniqueViolation({ code: '23505' })).toBe(true);
      expect(isUniqueViolation({ driverError: { code: '23505' } })).toBe(true);
      expect(isUniqueViolation({ message: 'duplicate key value violates unique constraint' })).toBe(
        false,
      );
      expect(isUniqueViolation({ code: '23503' })).toBe(false);
      expect(isUniqueViolation(null)).toBe(false);
      expect(isUniqueViolation(new Error('nope'))).toBe(false);
    });
  });
});
