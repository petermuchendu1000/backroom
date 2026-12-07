import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'fs';
import { join } from 'path';
// @types/supertest is not a devDependency of this package and package.json is
// not owned here, so the import is untyped on purpose — the same call
// users.service.spec.ts already makes. supertest itself IS installed.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const request: any = require('supertest');

import { AppModule } from '../../app.module';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ConversationsController } from './conversations.controller';
import { ConversationsModule } from './conversations.module';
import { ConversationsService } from './conversations.service';

/**
 * F9 — THE ROUTE MANIFEST MUST SET THE GLOBAL PREFIX ITSELF.
 *
 * main.ts calls app.setGlobalPrefix('api/v1') inside bootstrap(), and
 * createTestingModule never calls bootstrap(). So a spec that asserts
 * '/api/v1/conversations' through a bare testing module is red whatever the
 * registration looks like — and a spec that asserts '/conversations' is green
 * against an app that in production serves something else. This file sets the
 * prefix, reads the literal out of main.ts so the two cannot drift, and proves
 * the failure mode by building one app without the prefix and showing the same
 * request 404s there.
 *
 * No database: nothing here touches one. The real statements are in
 * conversations.statements.spec.ts, against real PostgreSQL.
 */

const MAIN_TS = join(__dirname, '..', '..', 'main.ts');

/** The prefix main.ts actually installs, read from main.ts, not remembered. */
function globalPrefixFromMainTs(): string {
  const src = readFileSync(MAIN_TS, 'utf8');
  const m = src.match(/setGlobalPrefix\(\s*['"]([^'"]+)['"]\s*\)/);
  if (!m) {
    throw new Error(
      `no setGlobalPrefix(...) call found in ${MAIN_TS}; this spec's paths ` +
        `are derived from it, so a silent removal must fail here rather than ` +
        `leave the manifest asserting a prefix nothing installs`,
    );
  }
  return m[1];
}

const CALLER = '11111111-1111-4111-8111-111111111111';
const CONV = '22222222-2222-4222-8222-222222222222';

/** Nothing here reaches Postgres: every method answers a fixed shape. */
const stubService: Partial<Record<keyof ConversationsService, jest.Mock>> = {
  createFromCall: jest.fn().mockResolvedValue({ conversationId: CONV, created: true }),
  list: jest.fn().mockResolvedValue([]),
  pending: jest.fn().mockResolvedValue([]),
  keep: jest.fn().mockResolvedValue({ myKeepAt: new Date(), keptAt: null }),
  leave: jest.fn().mockResolvedValue({ closedAt: new Date() }),
  reportSessionEnd: jest.fn().mockResolvedValue({ keepDeadline: new Date() }),
  send: jest
    .fn()
    .mockResolvedValue({ verdict: 'accepted', serverSentN: 1, acceptedAt: new Date() }),
  ack: jest.fn().mockResolvedValue({ ackedN: 1, bodiesReleased: 1 }),
  markRead: jest.fn().mockResolvedValue({ readN: 1, ackedN: 1 }),
};

const passGuard = {
  canActivate: (ctx: ExecutionContext) => {
    ctx.switchToHttp().getRequest().user = { id: CALLER };
    return true;
  },
};

/**
 * THE APP IS BUILT FROM ConversationsModule, NOT FROM A HAND-LISTED
 * CONTROLLER.
 *
 * MEASURED: an earlier version of this file listed `controllers:
 * [ConversationsController]` itself, and a mutation that emptied
 * ConversationsModule's own `controllers` array left this suite GREEN at 26
 * passed — the registration the module exists to perform was not under test at
 * all. Importing the module makes that line load-bearing: with it removed,
 * every path below 404s.
 *
 * overrideProvider replaces ConversationsService outright, so its DataSource
 * dependency is never resolved and nothing here reaches Postgres.
 */
async function buildApp(prefix: string | null): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [ConversationsModule],
  })
    .overrideProvider(ConversationsService)
    .useValue(stubService)
    .overrideGuard(JwtAuthGuard)
    .useValue(passGuard)
    .compile();

  const app = moduleRef.createNestApplication();
  if (prefix !== null) {
    app.setGlobalPrefix(prefix);
  }
  // The same pipe main.ts installs, so a DTO that would 400 in production
  // 400s here too rather than sailing through on an undefined.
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

describe('conversations route manifest', () => {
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

  /** method, path under the prefix, body, expected status. */
  const manifest: Array<[string, string, Record<string, unknown> | null, number]> = [
    ['post', '/conversations', { callId: CONV }, 200],
    ['get', '/conversations', null, 200],
    ['get', '/conversations/pending', null, 200],
    [`post`, `/conversations/${CONV}/keep`, {}, 200],
    [`post`, `/conversations/${CONV}/leave`, {}, 200],
    [`post`, `/conversations/${CONV}/session-end`, {}, 200],
    [`post`, `/conversations/${CONV}/messages`, { n: 1, body: 'hi' }, 200],
    [`post`, `/conversations/${CONV}/ack`, { n: 1 }, 200],
    [`post`, `/conversations/${CONV}/read`, { n: 1 }, 200],
  ];

  it.each(manifest)(
    'serves %s %s under the real global prefix',
    async (method, path, body, status) => {
      const server = prefixed.getHttpServer();
      const r = request(server)[method](`/${prefix}${path}`);
      const res = await (body === null ? r : r.send(body));
      expect(res.status).toBe(status);
    },
  );

  it.each(manifest)(
    'THE F9 TRAP: %s %s is a 404 when nothing set the prefix',
    async (method, path, body) => {
      // This is the state createTestingModule leaves an app in. Every assertion
      // of an /api/v1 path against it is red however correct the module is,
      // which is why the prefix is set above and derived from main.ts.
      const server = bare.getHttpServer();
      const r = request(server)[method](`/${prefix}${path}`);
      const res = await (body === null ? r : r.send(body));
      expect(res.status).toBe(404);
    },
  );

  it('the whole module is registered in AppModule', () => {
    // An unregistered controller answers 404 on every path, and a 404 looks
    // exactly as rejected as the 401 the guard produces — so a missing import
    // here can hide a missing guard.
    const imports = Reflect.getMetadata('imports', AppModule) as unknown[];
    expect(imports).toContain(ConversationsModule);
  });

  it('every handler is behind JwtAuthGuard', () => {
    const guards = Reflect.getMetadata(
      '__guards__',
      ConversationsController,
    ) as unknown[];
    expect(guards).toContain(JwtAuthGuard);
  });

  it('the caller id comes from the token, never from the body or the path', async () => {
    stubService.send!.mockClear();
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/conversations/${CONV}/messages`)
      .send({ n: 4, body: 'from the token' })
      .expect(200);
    expect(stubService.send).toHaveBeenCalledWith(CALLER, CONV, 4, 'from the token', null);
  });

  it('refuses an unknown field rather than ignoring it', async () => {
    // forbidNonWhitelisted is what stops a client smuggling senderId past the
    // DTO and having it reach a statement.
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/conversations/${CONV}/messages`)
      .send({ n: 1, body: 'hi', senderId: '00000000-0000-0000-0000-000000000000' })
      .expect(400);
  });

  it('refuses n = 0 on send and a non-uuid conversation id', async () => {
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/conversations/${CONV}/messages`)
      .send({ n: 0, body: 'hi' })
      .expect(400);
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/conversations/not-a-uuid/ack`)
      .send({ n: 1 })
      .expect(400);
  });

  it('turns a not_a_member verdict into a 403, not a 200', async () => {
    stubService.send!.mockResolvedValueOnce({
      verdict: 'not_a_member',
      serverSentN: 0,
      acceptedAt: null,
    });
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/conversations/${CONV}/messages`)
      .send({ n: 1, body: 'hi' })
      .expect(403);
  });

  it('passes the six non-authorisation verdicts through as a 200 body', async () => {
    for (const verdict of [
      'accepted',
      'already_accepted',
      'out_of_order',
      'bad_media',
      'not_kept',
      'closed',
    ]) {
      stubService.send!.mockResolvedValueOnce({
        verdict,
        serverSentN: 7,
        acceptedAt: null,
      });
      const res = await request(prefixed.getHttpServer())
        .post(`/${prefix}/conversations/${CONV}/messages`)
        .send({ n: 1, body: 'hi' })
        .expect(200);
      // The client has to tell these apart to render them: a free retry, a
      // renumber, D8's "Photo could not be sent", and a thread that must stop
      // offering a retry at all. Collapsing them into a 4xx makes all six read
      // as "transport failed", which is the one reading that retries forever.
      expect(res.body.verdict).toBe(verdict);
      expect(res.body.serverSentN).toBe(7);
    }
  });
});
