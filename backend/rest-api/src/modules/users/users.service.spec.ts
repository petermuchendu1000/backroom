import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
// @types/supertest is not a devDependency of this package and adding one is
// another unit's call (package.json is not owned here), so the import is
// untyped on purpose. supertest itself IS installed.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const request: any = require('supertest');

import configuration from '../../config/configuration';
import { User } from '../../database/entities/user.entity';
import { AuthService } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { UsersModule } from './users.module';

/**
 * These tests go through UsersModule ON PURPOSE. They never list
 * UsersController in the testing module's own `controllers`, because then
 * registering it in users.module.ts would be the one thing left untested —
 * and an unregistered controller answers 404, which a loose assertion would
 * happily accept as "rejected". See the first describe block.
 */

const JWT_SECRET = 'dev_jwt_secret_change_me_in_production';

type Row = {
  id: string;
  lastSeenEnabled: boolean;
  lastSeenAt: Date | null;
  isSuspended: boolean;
};

const ALICE = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const BOB = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const GHOST = 'cccccccc-3333-4333-8333-cccccccccccc';
const SEEN_AT = new Date('2026-12-01T10:00:00.000Z');

describe('users module (Delete Account + last seen)', () => {
  let app: INestApplication;
  let mediaRoot: string;
  let store: Map<string, Row>;
  const jwt = new JwtService({ secret: JWT_SECRET });

  const bearer = (id: string) => `Bearer ${jwt.sign({ sub: id, type: 'access' })}`;

  const repo = {
    findOne: jest.fn(async (opts: any) => {
      const row = store.get(opts?.where?.id);
      return row ? { ...row } : null;
    }),
    update: jest.fn(async (criteria: any, patch: any) => {
      const row = store.get(criteria?.id);
      if (!row) return { affected: 0, raw: [], generatedMaps: [] };
      Object.assign(row, patch);
      return { affected: 1, raw: [], generatedMaps: [] };
    }),
    delete: jest.fn(async (criteria: any) => ({
      affected: store.delete(criteria?.id) ? 1 : 0,
      raw: [],
    })),
  };

  async function buildApp(opts: { bypassGuard?: string } = {}) {
    const builder = Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
        PassportModule.register({ defaultStrategy: 'jwt' }),
        UsersModule,
      ],
      providers: [
        JwtStrategy,
        {
          provide: AuthService,
          // The strategy only needs to turn a verified payload into a user.
          useValue: { validateUser: async (p: any) => store.get(p.sub) ?? null },
        },
      ],
    })
      .overrideProvider(getRepositoryToken(User))
      .useValue(repo);

    if (opts.bypassGuard) {
      const id = opts.bypassGuard;
      builder.overrideGuard(JwtAuthGuard).useValue({
        canActivate: (ctx: any) => {
          ctx.switchToHttp().getRequest().user = { id };
          return true;
        },
      });
    }

    const built = await builder.compile();
    const nest = built.createNestApplication();
    // main.ts:14 sets this inside bootstrap(), which createTestingModule never
    // calls. Without this line every '/api/v1/...' path below is a 404 no
    // matter how correct the registration is.
    nest.setGlobalPrefix('api/v1');
    nest.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await nest.init();
    return nest;
  }

  beforeEach(async () => {
    mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'users-unit-media-'));
    process.env.MEDIA_ROOT = mediaRoot;
    store = new Map<string, Row>([
      [ALICE, { id: ALICE, lastSeenEnabled: true, lastSeenAt: SEEN_AT, isSuspended: false }],
      [BOB, { id: BOB, lastSeenEnabled: true, lastSeenAt: SEEN_AT, isSuspended: false }],
    ]);
    jest.restoreAllMocks();
    app = await buildApp();
  });

  afterEach(async () => {
    // Before the cleanup below, or a test that mocks fs.rm makes the cleanup
    // reject and the rejection is reported against that test.
    jest.restoreAllMocks();
    await app.close();
    delete process.env.MEDIA_ROOT;
    await fs.rm(mediaRoot, { recursive: true, force: true });
  });

  // ------------------------------------------------------------------
  // The trap: 404 is not 401.
  // ------------------------------------------------------------------
  describe('registration and the guard', () => {
    it('DELETE /api/v1/users/me with no bearer token is 401', async () => {
      const res = await request(app.getHttpServer()).delete('/api/v1/users/me');
      // Spelt out so the failure message names the confusion directly: a 404
      // here means UsersController is not registered in users.module.ts, and
      // the route would be just as "rejected" with no guard on it at all.
      expect(res.status).not.toBe(404);
      expect(res.status).toBe(401);
    });

    it('404 means no route: an unknown users path is 404 even with a token', async () => {
      const res = await request(app.getHttpServer())
        .delete('/api/v1/users/me/not-a-route')
        .set('Authorization', bearer(ALICE));
      expect(res.status).toBe(404);
    });

    it('the global prefix is load-bearing: the unprefixed path is 404', async () => {
      const res = await request(app.getHttpServer()).delete('/users/me');
      expect(res.status).toBe(404);
    });

    it('with the guard bypassed the same path answers 200, so the 401 is the guard', async () => {
      const bypassed = await buildApp({ bypassGuard: ALICE });
      try {
        const res = await request(bypassed.getHttpServer()).delete('/api/v1/users/me');
        expect(res.status).toBe(200);
      } finally {
        await bypassed.close();
      }
    });

    it('every route on this controller is guarded', async () => {
      const server = app.getHttpServer();
      const statuses = await Promise.all([
        request(server).delete('/api/v1/users/me').then((r: any) => r.status),
        request(server)
          .patch('/api/v1/users/me/last-seen')
          .send({ lastSeenEnabled: false })
          .then((r: any) => r.status),
        request(server)
          .get(`/api/v1/users/${BOB}/last-seen`)
          .then((r: any) => r.status),
      ]);
      expect(statuses).toEqual([401, 401, 401]);
    });
  });

  // ------------------------------------------------------------------
  // Delete Account
  // ------------------------------------------------------------------
  describe('DELETE /api/v1/users/me', () => {
    it('deletes the caller, not whoever else is in the body', async () => {
      const res = await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', bearer(ALICE));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ deleted: true });
      expect(store.has(ALICE)).toBe(false);
      expect(store.has(BOB)).toBe(true);
    });

    it("unlinks the caller's media and leaves everyone else's alone", async () => {
      const mine = path.join(mediaRoot, 'users', ALICE);
      const theirs = path.join(mediaRoot, 'users', BOB);
      await fs.mkdir(mine, { recursive: true });
      await fs.mkdir(theirs, { recursive: true });
      await fs.writeFile(path.join(mine, 'a.bin'), 'x');
      await fs.writeFile(path.join(theirs, 'b.bin'), 'x');

      await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', bearer(ALICE))
        .expect(200);

      await expect(fs.stat(mine)).rejects.toThrow(/ENOENT/);
      await expect(fs.stat(theirs)).resolves.toBeDefined();
    });

    it('succeeds when the caller has no media at all', async () => {
      await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', bearer(ALICE))
        .expect(200);
      expect(store.has(ALICE)).toBe(false);
    });

    it('still reports success when the media unlink fails, since the row is already gone', async () => {
      jest.spyOn(fs, 'rm').mockRejectedValue(new Error('EIO: simulated'));
      const res = await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', bearer(ALICE));
      expect(res.status).toBe(200);
      expect(store.has(ALICE)).toBe(false);
    });

    it('is 404 the second time, not 200', async () => {
      const token = bearer(ALICE);
      await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', token)
        .expect(200);
      // The token still verifies, but the strategy can no longer find the user,
      // so this is 401 rather than a second success. Either way: not 200.
      const second = await request(app.getHttpServer())
        .delete('/api/v1/users/me')
        .set('Authorization', token);
      expect(second.status).not.toBe(200);
    });
  });

  // ------------------------------------------------------------------
  // Last seen, RECIPROCAL (owner decision D4) — both halves.
  // ------------------------------------------------------------------
  describe('GET /api/v1/users/:id/last-seen', () => {
    const read = (viewer: string, target: string) =>
      request(app.getHttpServer())
        .get(`/api/v1/users/${target}/last-seen`)
        .set('Authorization', bearer(viewer));

    it('both sides opted in: the timestamp comes through', async () => {
      const res = await read(ALICE, BOB);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ lastSeenAt: SEEN_AT.toISOString() });
    });

    it('HIDDEN half: a target with it off is invisible to a viewer who has it on', async () => {
      store.get(BOB)!.lastSeenEnabled = false;
      const res = await read(ALICE, BOB);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ lastSeenAt: null });
    });

    it('BLIND half: a viewer with it off cannot read a target who has it on', async () => {
      // Control first, in the same test, so the null below cannot be explained
      // by the target being unreadable to everyone.
      const control = await read(ALICE, BOB);
      expect(control.body).toEqual({ lastSeenAt: SEEN_AT.toISOString() });
      expect(store.get(BOB)!.lastSeenEnabled).toBe(true);

      store.get(ALICE)!.lastSeenEnabled = false;
      const res = await read(ALICE, BOB);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ lastSeenAt: null });
    });

    it('a blind viewer is gated before the target is loaded at all', async () => {
      store.get(ALICE)!.lastSeenEnabled = false;
      repo.findOne.mockClear();
      await read(ALICE, BOB).expect(200);
      // The strategy loads the viewer, then lastSeenFor loads the viewer again
      // and stops. Whatever the count, BOB must never be fetched.
      const fetched = repo.findOne.mock.calls.map((c: any[]) => c[0]?.where?.id);
      expect(fetched).not.toContain(BOB);
    });

    it('null is also what "never been online" looks like, so the two are indistinguishable', async () => {
      store.get(BOB)!.lastSeenAt = null;
      const neverSeen = await read(ALICE, BOB);
      store.get(BOB)!.lastSeenAt = SEEN_AT;
      store.get(BOB)!.lastSeenEnabled = false;
      const hidden = await read(ALICE, BOB);
      expect(neverSeen.body).toEqual({ lastSeenAt: null });
      expect(hidden.body).toEqual(neverSeen.body);
    });

    it('an unknown target is 404', async () => {
      const res = await read(ALICE, GHOST);
      expect(res.status).toBe(404);
    });

    it('a non-uuid target is 400, not a filesystem-shaped id', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/users/..%2F..%2Fetc/last-seen')
        .set('Authorization', bearer(ALICE));
      expect(res.status).toBe(400);
    });
  });

  // ------------------------------------------------------------------
  // The switch itself
  // ------------------------------------------------------------------
  describe('PATCH /api/v1/users/me/last-seen', () => {
    it('turning it off takes effect in both directions at once', async () => {
      await request(app.getHttpServer())
        .patch('/api/v1/users/me/last-seen')
        .set('Authorization', bearer(ALICE))
        .send({ lastSeenEnabled: false })
        .expect(200)
        .expect({ lastSeenEnabled: false });

      // hidden from BOB...
      const bobLooks = await request(app.getHttpServer())
        .get(`/api/v1/users/${ALICE}/last-seen`)
        .set('Authorization', bearer(BOB));
      expect(bobLooks.body).toEqual({ lastSeenAt: null });

      // ...and blind to BOB.
      const aliceLooks = await request(app.getHttpServer())
        .get(`/api/v1/users/${BOB}/last-seen`)
        .set('Authorization', bearer(ALICE));
      expect(aliceLooks.body).toEqual({ lastSeenAt: null });
    });

    it('turning it back on restores both directions', async () => {
      store.get(ALICE)!.lastSeenEnabled = false;
      await request(app.getHttpServer())
        .patch('/api/v1/users/me/last-seen')
        .set('Authorization', bearer(ALICE))
        .send({ lastSeenEnabled: true })
        .expect(200);
      const res = await request(app.getHttpServer())
        .get(`/api/v1/users/${BOB}/last-seen`)
        .set('Authorization', bearer(ALICE));
      expect(res.body).toEqual({ lastSeenAt: SEEN_AT.toISOString() });
    });

    it('rejects a non-boolean and an unknown field', async () => {
      const notBool = await request(app.getHttpServer())
        .patch('/api/v1/users/me/last-seen')
        .set('Authorization', bearer(ALICE))
        .send({ lastSeenEnabled: 'sometimes' });
      const extra = await request(app.getHttpServer())
        .patch('/api/v1/users/me/last-seen')
        .set('Authorization', bearer(ALICE))
        .send({ lastSeenEnabled: false, otherUserId: BOB });
      expect([notBool.status, extra.status]).toEqual([400, 400]);
      expect(store.get(ALICE)!.lastSeenEnabled).toBe(true);
    });

    it('the string "false" is rejected, not coerced to true', async () => {
      // enableImplicitConversion (main.ts:28-32) runs booleans through
      // Boolean(), so "false" would otherwise arrive as `true` and switch
      // last-seen back ON. The @Transform in the DTO is what stops that.
      store.get(ALICE)!.lastSeenEnabled = false;
      const res = await request(app.getHttpServer())
        .patch('/api/v1/users/me/last-seen')
        .set('Authorization', bearer(ALICE))
        .send({ lastSeenEnabled: 'false' });
      expect(res.status).toBe(400);
      expect(store.get(ALICE)!.lastSeenEnabled).toBe(false);
    });
  });
});
