import {
  ExecutionContext,
  Global,
  INestApplication,
  Module,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource } from 'typeorm';
// @types/supertest is not a devDependency of this package and package.json is
// not owned here, so the import is untyped on purpose — the same call
// conversations.routes.spec.ts and users.service.spec.ts already make.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const request: any = require('supertest');

import { AppModule } from '../../app.module';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { MediaController } from './media.controller';
import { PARSER_CLAIMED_CONTENT_TYPES } from './media.service';
import { MediaModule } from './media.module';
import { MediaService } from './media.service';

/**
 * F9 — THE ROUTE MANIFEST MUST SET THE GLOBAL PREFIX ITSELF.
 *
 * main.ts calls app.setGlobalPrefix('api/v1') inside bootstrap(), and
 * createTestingModule never calls bootstrap(). So a spec that asserts an
 * '/api/v1' path through a bare testing module is red however correct the
 * registration is, and a spec that asserts '/conversations/...' is green
 * against an app that serves something else in production. This file reads the
 * literal out of main.ts so the two cannot drift, and proves the failure mode
 * by building a second app with no prefix and showing the same request 404s.
 *
 * No database and no filesystem: MediaService is overridden outright. The real
 * statements, the real tmpdir and the real sockets are media.upload.spec.ts's
 * job; this file is only about whether the routes exist, where, and behind
 * what.
 */

const MAIN_TS = join(__dirname, '..', '..', 'main.ts');

function globalPrefixFromMainTs(): string {
  const src = readFileSync(MAIN_TS, 'utf8');
  const m = src.match(/setGlobalPrefix\(\s*['"]([^'"]+)['"]\s*\)/);
  if (!m) {
    throw new Error(
      `no setGlobalPrefix(...) call found in ${MAIN_TS}; this spec's paths are ` +
        `derived from it, so a silent removal must fail here rather than leave ` +
        `the manifest asserting a prefix nothing installs`,
    );
  }
  return m[1];
}

const CALLER = '11111111-1111-4111-8111-111111111111';
const CONV = '22222222-2222-4222-8222-222222222222';
const MEDIA = '33333333-3333-4333-8333-333333333333';

const stubService: Partial<Record<keyof MediaService, jest.Mock>> = {
  store: jest.fn().mockResolvedValue({
    mediaId: MEDIA,
    contentType: 'image/jpeg',
    byteSize: 642,
    purgeAt: new Date('2027-01-06T00:00:00.000Z'),
  }),
  serve: jest.fn(),
};

const passGuard = {
  canActivate: (ctx: ExecutionContext) => {
    ctx.switchToHttp().getRequest().user = { id: CALLER };
    return true;
  },
};

/**
 * The two @Global tokens the module expects to find, stubbed and inert.
 *
 * MediaModule imports nothing: in production DataSource comes from
 * TypeOrmCoreModule and ConfigService from ConfigModule.forRoot({isGlobal:
 * true}), both @Global. overrideProvider cannot introduce a token nothing
 * provides — see the same finding recorded in conversations.routes.spec.ts and
 * re-measured in media.upload.spec.ts — so an @Global stub module is the
 * faithful analogue.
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
 * THE APP IS BUILT BY IMPORTING MediaModule, never by hand-listing
 * MediaController.
 *
 * A spec that lists the controller itself tests its own array and leaves the
 * one line the module exists for untested — and an unregistered controller
 * answers 404, which a loose assertion reads as "rejected" just like the 401 a
 * guard produces. On the most security-sensitive surface in the product that
 * confusion is not acceptable, so the import is what is under test.
 */
async function buildApp(prefix: string | null): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [StubGlobalsModule, MediaModule],
  })
    .overrideProvider(MediaService)
    .useValue(stubService)
    .overrideGuard(JwtAuthGuard)
    .useValue(passGuard)
    .compile();

  const app = moduleRef.createNestApplication();
  if (prefix !== null) {
    app.setGlobalPrefix(prefix);
  }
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

describe('media route manifest', () => {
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

  it('POST /conversations/:id/media is a 201 under the real prefix', async () => {
    const res = await request(prefixed.getHttpServer())
      .post(`/${prefix}/conversations/${CONV}/media`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([0xff, 0xd8, 0xff]));
    expect(res.status).toBe(201);
    expect(res.body.mediaId).toBe(MEDIA);
    // 201, not 200: it creates a resource, and the Android client is told to
    // accept 201 exactly.
    expect(stubService.store).toHaveBeenCalled();
  });

  it('the caller id comes from the token, never from the body or the path', async () => {
    stubService.store!.mockClear();
    await request(prefixed.getHttpServer())
      .post(`/${prefix}/conversations/${CONV}/media`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([0xff, 0xd8, 0xff]));
    const [callerId, conversationId] = stubService.store!.mock.calls[0];
    expect(callerId).toBe(CALLER);
    expect(conversationId).toBe(CONV);
  });

  it('THE F9 TRAP: the same path is a 404 when nothing set the prefix', async () => {
    const res = await request(bare.getHttpServer())
      .post(`/${prefix}/conversations/${CONV}/media`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([0xff, 0xd8, 0xff]));
    expect(res.status).toBe(404);
  });

  it('GET /conversations/:id/media/:mediaId is routed under the real prefix', async () => {
    // The stub resolves nothing, so the handler's own failure proves the route
    // was matched: a 404 here would be an unregistered route and is asserted
    // against below for the unprefixed app instead.
    stubService.serve!.mockRejectedValueOnce(new Error('reached the service'));
    const res = await request(prefixed.getHttpServer())
      .get(`/${prefix}/conversations/${CONV}/media/${MEDIA}`);
    expect(res.status).toBe(500);
    expect(stubService.serve).toHaveBeenCalledWith(CALLER, CONV, MEDIA);
  });

  it('THE F9 TRAP on GET too', async () => {
    const res = await request(bare.getHttpServer()).get(
      `/${prefix}/conversations/${CONV}/media/${MEDIA}`,
    );
    expect(res.status).toBe(404);
  });

  it.each([
    ['a non-uuid conversation id on upload', `/conversations/not-a-uuid/media`],
    [
      'a non-uuid media id on fetch',
      `/conversations/${CONV}/media/not-a-uuid`,
    ],
    [
      'traversal in the conversation id',
      `/conversations/..%2F..%2Fetc/media`,
    ],
  ])('%s is a 400 or 404 and never reaches the service', async (_n, p) => {
    stubService.store!.mockClear();
    stubService.serve!.mockClear();
    const server = prefixed.getHttpServer();
    const res = p.endsWith('/media')
      ? await request(server)
          .post(`/${prefix}${p}`)
          .set('Content-Type', 'application/octet-stream')
          .send(Buffer.from([0xff, 0xd8, 0xff]))
      : await request(server).get(`/${prefix}${p}`);
    expect([400, 404]).toContain(res.status);
    expect(stubService.store).not.toHaveBeenCalled();
    expect(stubService.serve).not.toHaveBeenCalled();
  });

  it('the whole module is registered in AppModule', () => {
    // Without this import the two routes 404 in production, the table stays
    // empty, and the published 30-day media promise is about nothing. A 404
    // also looks exactly as rejected as the 401 the guard produces, so a
    // missing line here could hide a missing guard.
    const imports = Reflect.getMetadata('imports', AppModule) as unknown[];
    expect(imports).toContain(MediaModule);
  });

  it('every handler is behind JwtAuthGuard', () => {
    const guards = Reflect.getMetadata('__guards__', MediaController) as unknown[];
    expect(guards).toContain(JwtAuthGuard);
  });

  it('MediaModule declares the controller itself', () => {
    const controllers = Reflect.getMetadata(
      'controllers',
      MediaModule,
    ) as unknown[];
    expect(controllers).toContain(MediaController);
  });

  /**
   * THE LIST OF PARSER-CLAIMED CONTENT TYPES IS CHECKED AGAINST THE REAL STACK.
   *
   * readCapped() refuses a declared Content-Type that a body parser would consume,
   * because a consumed stream made the handler await an 'end' that had already fired
   * and the request hung for ever with no response and no timeout (measured: 400
   * seconds, socket still open). That refusal is driven by a NAMED LIST, and a named
   * list is only as good as the thing it is supposed to mirror.
   *
   * So this reads the live express middleware stack and asserts that the parsers in it
   * are exactly the ones PARSER_CLAIMED_CONTENT_TYPES accounts for. If anyone adds a
   * parser — in main.ts, via useBodyParser, or through a Nest upgrade that registers a
   * third — this goes red and the list has to be revisited, instead of the hang quietly
   * reopening for a type nobody thought about.
   */
  it('the live middleware stack holds only the parsers the refusal list knows about', () => {
    const server: any = prefixed.getHttpAdapter().getInstance();
    const names: string[] = (server?._router?.stack ?? []).map(
      (layer: any) => layer.name,
    );
    // The fixture must really have found a stack, or the filter below is vacuous.
    expect(names.length).toBeGreaterThan(0);
    expect(names).toContain('jsonParser');
    const parsers = names.filter((n) => /Parser$/.test(n)).sort();
    expect(parsers).toEqual(['jsonParser', 'urlencodedParser']);
    // And the list names one content type per parser found.
    expect(PARSER_CLAIMED_CONTENT_TYPES).toEqual([
      'application/json',
      'application/x-www-form-urlencoded',
    ]);
    expect(PARSER_CLAIMED_CONTENT_TYPES).toHaveLength(parsers.length);
  });
});
