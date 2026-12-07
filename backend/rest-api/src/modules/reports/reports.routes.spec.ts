import {
  ExecutionContext,
  Global,
  INestApplication,
  Module,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource } from 'typeorm';
// @types/supertest is not a devDependency of this package and package.json is not owned
// here, so the import is untyped on purpose — the same call conversations.routes.spec.ts
// and users.service.spec.ts already make. supertest itself IS installed.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const request: any = require('supertest');

import { AppModule } from '../../app.module';
import configuration from '../../config/configuration';
import { AuthService } from '../auth/auth.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { ReportsController } from './reports.controller';
import { ReportsModule } from './reports.module';
import { ReportsService } from './reports.service';

/**
 * F9 — THE ROUTE MANIFEST MUST SET THE GLOBAL PREFIX ITSELF.
 *
 * main.ts calls app.setGlobalPrefix('api/v1') inside bootstrap() and createTestingModule
 * never calls bootstrap(). So a spec that asserts '/api/v1/reports' through a bare
 * testing module is red however correct the registration is, and one that asserts
 * '/reports' is green against an app that serves something else. This file sets the
 * prefix, reads the literal out of main.ts so the two cannot drift, and proves the
 * failure mode by building a second app without the prefix and showing the same request
 * 404 there.
 *
 * No database: ReportsService is overridden outright, so its DataSource dependency is
 * never resolved. The real statements are in reports.evidence.spec.ts, against real
 * PostgreSQL.
 */

const MAIN_TS = join(__dirname, '..', '..', 'main.ts');

/** The prefix main.ts actually installs, read from main.ts rather than remembered. */
function globalPrefixFromMainTs(): string {
  const src = readFileSync(MAIN_TS, 'utf8');
  const m = src.match(/setGlobalPrefix\(\s*['"]([^'"]+)['"]\s*\)/);
  if (!m) {
    throw new Error(
      `no setGlobalPrefix(...) call found in ${MAIN_TS}; this spec's paths are derived ` +
        `from it, so a silent removal must fail here rather than leave the manifest ` +
        `asserting a prefix nothing installs`,
    );
  }
  return m[1];
}

const CALLER = '11111111-1111-4111-8111-111111111111';
const CONV = '22222222-2222-4222-8222-222222222222';
const VICTIM = '33333333-3333-4333-8333-333333333333';

const filed = {
  reportId: '44444444-4444-4444-8444-444444444444',
  createdAt: new Date(),
  reportedUserId: VICTIM,
  evidencePurgeAt: new Date(),
  evidence: {
    stored: 1,
    serverHeldText: 1,
    serverHeldFile: 0,
    reporterSupplied: 0,
    notCopied: [],
  },
};

const stubService: Partial<Record<keyof ReportsService, jest.Mock>> = {
  file: jest.fn().mockResolvedValue(filed),
};

const passGuard = {
  canActivate: (ctx: ExecutionContext) => {
    ctx.switchToHttp().getRequest().user = { id: CALLER };
    return true;
  },
};

/**
 * The two global providers the module expects to find, stubbed.
 *
 * ReportsModule imports nothing: DataSource comes from TypeOrmCoreModule and
 * ConfigService from ConfigModule.forRoot({isGlobal:true}), both @Global. A bare testing
 * module has neither, and overrideProvider cannot introduce a token nothing provides —
 * it only replaces one a module already declares. So an @Global stub module is the
 * faithful analogue, in the one respect that matters: the tokens arrive from outside.
 */
@Global()
@Module({
  providers: [
    { provide: DataSource, useValue: { query: jest.fn() } },
    { provide: ConfigService, useValue: { get: jest.fn() } },
  ],
  exports: [DataSource, ConfigService],
})
class StubGlobalsModule {}

/**
 * THE APP IS BUILT FROM ReportsModule, NOT FROM A HAND-LISTED CONTROLLER.
 *
 * conversations.routes.spec.ts measured why: with the controller listed here instead,
 * emptying the module's own `controllers` array left that suite green at 26 passed — the
 * registration the module exists to perform was not under test at all. Importing the
 * module makes that line load-bearing.
 */
async function buildApp(prefix: string | null): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [StubGlobalsModule, ReportsModule],
  })
    .overrideProvider(ReportsService)
    .useValue(stubService)
    .overrideGuard(JwtAuthGuard)
    .useValue(passGuard)
    .compile();

  const app = moduleRef.createNestApplication();
  if (prefix !== null) {
    app.setGlobalPrefix(prefix);
  }
  // The same pipe main.ts installs, so a DTO that would 400 in production 400s here too
  // rather than sailing through on an undefined.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  await app.init();
  return app;
}

describe('reports route manifest', () => {
  const prefix = globalPrefixFromMainTs();
  let prefixed: INestApplication;
  let bare: INestApplication;

  beforeAll(async () => {
    prefixed = await buildApp(prefix);
    bare = await buildApp(null);
  });

  afterAll(async () => {
    await prefixed?.close();
    await bare?.close();
  });

  it('reads api/v1 out of main.ts rather than assuming it', () => {
    expect(prefix).toBe('api/v1');
  });

  it('serves POST /reports under the real global prefix', async () => {
    const res = await request(prefixed.getHttpServer())
      .post(`/${prefix}/reports`)
      .send({ conversationId: CONV, reason: 'abuse' });
    expect(res.status).toBe(200);
    expect(res.body.reportId).toBe(filed.reportId);
    expect(res.body.evidence.stored).toBe(1);
  });

  it('THE F9 TRAP: the same request is a 404 when nothing set the prefix', async () => {
    const res = await request(bare.getHttpServer())
      .post(`/${prefix}/reports`)
      .send({ conversationId: CONV, reason: 'abuse' });
    expect(res.status).toBe(404);
  });

  it('the whole module is registered in AppModule', () => {
    // An unregistered controller answers 404 on every path, and a 404 looks exactly as
    // rejected as the 401 a guard produces — so a missing import here could hide a
    // missing guard.
    const imports = Reflect.getMetadata('imports', AppModule) as unknown[];
    expect(imports).toContain(ReportsModule);
  });

  it('the handler is behind JwtAuthGuard', () => {
    const guards = Reflect.getMetadata('__guards__', ReportsController) as unknown[];
    expect(guards).toContain(JwtAuthGuard);
  });

  /**
   * AND THE GUARD ACTUALLY REFUSES, WHICH THE ASSERTION ABOVE CANNOT SHOW.
   *
   * The metadata test reads `__guards__` and nothing else, and buildApp() above
   * overrides JwtAuthGuard with a pass-through for every one of this file's HTTP
   * tests. So before this test NOTHING in the reports module could fail if the guard
   * stopped rejecting: the decorator could be present and inert, or the guard's
   * canActivate could `return true`, and the suite would be green. It was not a test
   * that survived a mutant — it was a test with no mutant that could reach it.
   *
   * This builds a SECOND app with the guard NOT overridden, the real passport strategy
   * registered against the real secret, and an AuthService stub standing in for the
   * users table. A request with no Authorization header must be 401.
   *
   * THE 404 ASSERTION IS THE OTHER HALF. An unregistered controller answers 404 to
   * everything, which would look just as "rejected" as a 401 — so asserting NOT 404 is
   * what makes this a proof about the guard rather than about routing.
   */
  it('and a request with no token is refused 401 by the REAL guard, not 404', async () => {
    // Earlier tests in this file call the stub through the pass-through guard.
    stubService.file!.mockClear();
    const moduleRef = await Test.createTestingModule({
      imports: [
        StubGlobalsModule,
        PassportModule.register({ defaultStrategy: 'jwt' }),
        ReportsModule,
      ],
      providers: [
        JwtStrategy,
        {
          provide: AuthService,
          useValue: { validateUser: async () => ({ id: CALLER, isSuspended: false }) },
        },
        // JwtStrategy reads jwt.secret through ConfigService, and StubGlobalsModule's
        // stub returns undefined for everything. passport-jwt throws at construction
        // without a secret, so this one is real.
        { provide: ConfigService, useValue: { get: () => configuration().jwt.secret } },
      ],
    })
      .overrideProvider(ReportsService)
      .useValue(stubService)
      .compile();

    const guarded = moduleRef.createNestApplication();
    guarded.setGlobalPrefix(prefix);
    await guarded.init();
    try {
      const res = await request(guarded.getHttpServer())
        .post(`/${prefix}/reports`)
        .send({ conversationId: CONV, reason: 'abuse' });
      expect(res.status).not.toBe(404);
      expect(res.status).toBe(401);
      // And the service was never reached, so nothing was written on the way to the
      // refusal.
      expect(stubService.file).not.toHaveBeenCalled();
    } finally {
      await guarded.close();
    }
  });

  it('the reporter comes from the token, never from the body', async () => {
    stubService.file!.mockClear();
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/reports`)
      .send({ conversationId: CONV, reason: 'abuse', details: 'what happened' })
      .expect(200);
    expect(stubService.file).toHaveBeenCalledWith(CALLER, {
      conversationId: CONV,
      reason: 'abuse',
      details: 'what happened',
    });
  });

  it('REFUSES a smuggled reportedUserId instead of ignoring it', async () => {
    // The reported party is derived from conversation_members. Under D7 the record
    // outlives both accounts, so a forgeable victim field is a permanent record about
    // someone who was never there — hub.go:1116-1131 says the same thing about callId.
    // forbidNonWhitelisted is what makes this a 400 and not a silently dropped field.
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/reports`)
      .send({ conversationId: CONV, reason: 'abuse', reportedUserId: VICTIM })
      .expect(400);
  });

  it('REFUSES a body on a cited message, so pasted text cannot enter as server_held', async () => {
    // There is no `body` on CitedMessageDto by design: the server copies what it holds
    // and nothing else. A client that tries to supply the text through the citation door
    // must be refused, not quietly trimmed.
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/reports`)
      .send({
        conversationId: CONV,
        reason: 'abuse',
        citedMessages: [{ senderId: VICTIM, n: 1, body: 'what they really said' }],
      })
      .expect(400);
  });

  it('refuses a malformed report: no reason, empty reason, bad uuid, n = 0', async () => {
    const bad: Array<Record<string, unknown>> = [
      { conversationId: CONV },
      { conversationId: CONV, reason: '' },
      { conversationId: 'not-a-uuid', reason: 'abuse' },
      { conversationId: CONV, reason: 'abuse', citedMessages: [{ senderId: VICTIM, n: 0 }] },
      { conversationId: CONV, reason: 'abuse', citedMediaIds: ['not-a-uuid'] },
      { conversationId: CONV, reason: 'abuse', details: 'x'.repeat(1001) },
      { conversationId: CONV, reason: 'r'.repeat(201) },
    ];
    for (const body of bad) {
      const res = await request(prefixed.getHttpServer())
        .post(`/${prefix}/reports`)
        .send(body);
      expect([Object.keys(body).join(','), res.status]).toEqual([
        Object.keys(body).join(','),
        400,
      ]);
    }
  });

  it('accepts the full shape, and passes every citation through untouched', async () => {
    stubService.file!.mockClear();
    const body = {
      conversationId: CONV,
      reason: 'abuse',
      blockRequested: true,
      citedMessages: [{ senderId: VICTIM, n: 3 }],
      citedMediaIds: ['55555555-5555-4555-8555-555555555555'],
      pastedTranscript: 'what they said before the server saw it',
    };
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/reports`)
      .send(body)
      .expect(200);
    expect(stubService.file).toHaveBeenCalledWith(CALLER, body);
  });
});
