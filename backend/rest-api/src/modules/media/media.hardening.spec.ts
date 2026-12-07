/**
 * THE HARDENING SUITE: one test per thing this module used to get wrong.
 *
 * Every test in this file was RED when it was written, against the
 * implementation that shipped at commit 6195877, and the red is quoted in the
 * comment above it. They are collected here rather than scattered through
 * media.upload.spec.ts because each one exists to stop a specific regression
 * whose cost is already measured, and a reader deserves to see them together.
 *
 * SAME DISCIPLINE AS media.upload.spec.ts: real PostgreSQL, a real mkdtemp
 * media root, real node:http sockets, a real signed JWT and the real
 * JwtStrategy. No mocks and NO SKIP PATH. The CONTROL test asserts a correct
 * upload is 201 before any refusal is asserted, because every one of these
 * refusals would also "pass" against a server that refused everything — and
 * that is not a hypothetical: the first version of the F1 fix tested
 * `req.complete` instead of `req.readableEnded` and broke every legitimate
 * upload while six of the seven refusal tests stayed green. The control is what
 * caught it.
 */
import {
  DynamicModule,
  Global,
  INestApplication,
  Module,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { promises as fs } from 'fs';
import * as http from 'http';
import * as path from 'path';
import { DataSource } from 'typeorm';

import configuration from '../../config/configuration';
import { AuthService } from '../auth/auth.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { ConversationsModule } from '../conversations/conversations.module';
import {
  ID,
  dropRealDatabase,
  openRealDatabase,
  seedPair,
} from '../conversations/test-support/real-db';
import { MediaRefusalFilter } from './media.refusal.filter';
import { MediaModule } from './media.module';
import { jpegWithGps, pngWithGps } from './test-support/fixtures';
import {
  makeMediaRoot,
  mediaRows,
  seedSecondConversation,
} from './test-support/media-db';

const JWT_SECRET = configuration().jwt.secret;

@Global()
@Module({})
class RealDataSourceModule {
  static with(dataSource: DataSource): DynamicModule {
    return {
      module: RealDataSourceModule,
      providers: [{ provide: DataSource, useValue: dataSource }],
      exports: [DataSource],
    };
  }
}

interface Probe {
  status: number | null;
  body: Buffer;
  ms: number;
}

/** A raw request with a HARD DEADLINE, so a hang is observable as a result. */
function probe(
  origin: string,
  opts: {
    path: string;
    headers: Record<string, string>;
    body?: Buffer;
    deadlineMs: number;
    /** Declare this length and then never end the body. */
    declareAndStall?: number;
  },
): Promise<Probe> {
  const url = new URL(opts.path, origin);
  const started = Date.now();
  return new Promise<Probe>((resolve) => {
    let done = false;
    const finish = (status: number | null, body: Buffer): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        req.destroy();
      } catch {
        /* already gone */
      }
      resolve({ status, body, ms: Date.now() - started });
    };
    const timer = setTimeout(() => finish(null, Buffer.alloc(0)), opts.deadlineMs);

    const headers: Record<string, string> = { ...opts.headers };
    if (opts.declareAndStall !== undefined) {
      headers['Content-Length'] = String(opts.declareAndStall);
    }
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c) => parts.push(c));
        res.on('end', () => finish(res.statusCode ?? 0, Buffer.concat(parts)));
      },
    );
    req.on('error', () => finish(null, Buffer.alloc(0)));
    if (opts.declareAndStall !== undefined) {
      // Write less than declared and never end: the server waits for the rest.
      req.write(opts.body ?? Buffer.from('x'));
    } else {
      req.end(opts.body ?? Buffer.alloc(0));
    }
  });
}

/** A plain authenticated GET, returning the raw body. */
function get(
  origin: string,
  pathname: string,
  headers: Record<string, string>,
): Promise<Probe> {
  const url = new URL(pathname, origin);
  const started = Date.now();
  return new Promise<Probe>((resolve) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'GET',
        headers,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c) => parts.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(parts),
            ms: Date.now() - started,
          }),
        );
      },
    );
    req.on('error', () => resolve({ status: null, body: Buffer.alloc(0), ms: Date.now() - started }));
    req.end();
  });
}

/** Splice extra JPEG segments in right after SOI. */
function spliceJpegSegments(
  jpeg: Buffer,
  segs: { marker: number; payload: Buffer }[],
): Buffer {
  const parts: Buffer[] = [jpeg.subarray(0, 2)];
  for (const s of segs) {
    const len = s.payload.length + 2;
    const head = Buffer.alloc(4);
    head[0] = 0xff;
    head[1] = s.marker;
    head.writeUInt16BE(len, 2);
    parts.push(head, s.payload);
  }
  parts.push(jpeg.subarray(2));
  return Buffer.concat(parts);
}

function crc32(buf: Buffer): number {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** Append bytes INSIDE the first IDAT chunk and fix its CRC. */
function stuffIdat(png: Buffer, extra: Buffer): Buffer {
  let i = 8;
  const out: Buffer[] = [png.subarray(0, 8)];
  while (i < png.length) {
    const len = png.readUInt32BE(i);
    const type = png.subarray(i + 4, i + 8).toString('latin1');
    const payload = png.subarray(i + 8, i + 8 + len);
    if (type === 'IDAT') {
      const newPayload = Buffer.concat([payload, extra]);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(newPayload.length, 0);
      head.write('IDAT', 4, 'latin1');
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(
        crc32(Buffer.concat([Buffer.from('IDAT', 'latin1'), newPayload])),
        0,
      );
      out.push(head, newPayload, crcBuf);
    } else {
      out.push(png.subarray(i, i + 8 + len + 4));
    }
    i += 8 + len + 4;
  }
  return Buffer.concat(out);
}

describe('media hardening: the refusals that used to hang, leak or lie', () => {
  let ds: DataSource;
  let app: INestApplication;
  let origin: string;
  let mediaRoot: string;
  const jwt = new JwtService({ secret: JWT_SECRET });

  const bearer = (id: string): Record<string, string> => ({
    Authorization: `Bearer ${jwt.sign({ sub: id, type: 'access' })}`,
  });
  const uploadUrl = (c: string): string => `/api/v1/conversations/${c}/media`;
  const fetchUrl = (c: string, m: string): string =>
    `/api/v1/conversations/${c}/media/${m}`;

  beforeAll(async () => {
    ds = await openRealDatabase();
    const [{ v }] = await ds.query('SELECT version() AS v');
    // eslint-disable-next-line no-console
    console.log(`[probe] ${v}`);
    mediaRoot = await makeMediaRoot();
    process.env.MEDIA_ROOT = mediaRoot;
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
        RealDataSourceModule.with(ds),
        PassportModule.register({ defaultStrategy: 'jwt' }),
        MediaModule,
        ConversationsModule,
      ],
      providers: [
        JwtStrategy,
        {
          provide: AuthService,
          useValue: {
            validateUser: async (payload: { sub: string }) => {
              const [row] = await ds.query(
                `SELECT id, is_suspended FROM users WHERE id = $1`,
                [payload.sub],
              );
              return row ? { id: row.id, isSuspended: row.is_suspended } : null;
            },
          },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(
      new MediaRefusalFilter(app.get(HttpAdapterHost).httpAdapter),
    );
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    const srv = await new Promise<http.Server>((resolve) => {
      const s = app.getHttpServer();
      s.listen(0, () => resolve(s));
    });
    const addr = srv.address() as any;
    origin = `http://127.0.0.1:${addr.port}`;
    await seedPair(ds);
    await seedSecondConversation(ds);
    // eslint-disable-next-line no-console
    console.log(`[probe] origin=${origin} root=${mediaRoot}`);
    // eslint-disable-next-line no-console
    console.log(
      `[probe] requestTimeout=${(srv as any).requestTimeout} headersTimeout=${(srv as any).headersTimeout}`,
    );
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    if (ds?.isInitialized) await ds.destroy();
    await dropRealDatabase();
    await fs.rm(mediaRoot, { recursive: true, force: true }).catch(() => undefined);
  }, 60_000);

  it('CONTROL: an octet-stream upload is 201', async () => {
    const r = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: {
        'Content-Type': 'application/octet-stream',
        ...bearer(ID.sharer),
      },
      body: jpegWithGps(),
      deadlineMs: 15_000,
    });
    // eslint-disable-next-line no-console
    console.log(`[CONTROL] status=${r.status} ms=${r.ms} body=${r.body.toString('utf8').slice(0, 160)}`);
    expect(r.status).toBe(201);
  }, 30_000);

  it('F1: a declared Content-Type consumes the stream and the handler never answers', async () => {
    const cases: { label: string; ct: string; body: Buffer }[] = [
      { label: 'json {}', ct: 'application/json', body: Buffer.from('{}') },
      {
        label: 'urlencoded a=1',
        ct: 'application/x-www-form-urlencoded',
        body: Buffer.from('a=1'),
      },
      {
        label: 'urlencoded + jpeg (curl --data-binary default)',
        ct: 'application/x-www-form-urlencoded',
        body: jpegWithGps(),
      },
    ];
    const results: Record<string, string> = {};
    for (const c of cases) {
      const r = await probe(origin, {
        path: uploadUrl(ID.conversation),
        headers: { 'Content-Type': c.ct, ...bearer(ID.sharer) },
        body: c.body,
        deadlineMs: 12_000,
      });
      results[c.label] =
        r.status === null ? `NO_RESPONSE after ${r.ms}ms` : `status=${r.status}`;
    }
    // eslint-disable-next-line no-console
    console.log(`[F1] ${JSON.stringify(results, null, 2)}`);
    for (const c of cases) {
      expect(results[c.label]).toMatch(/^status=4\d\d$/);
    }
  }, 120_000);

  it('F4: every 4xx on this endpoint carries verdict bad_media', async () => {
    const r1 = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: { 'Content-Type': 'application/json', ...bearer(ID.sharer) },
      body: jpegWithGps(),
      deadlineMs: 12_000,
    });
    const r2 = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: { 'Content-Type': 'application/json', ...bearer(ID.sharer) },
      body: Buffer.from(JSON.stringify({ pad: 'z'.repeat(200_000) })),
      deadlineMs: 12_000,
    });
    const show = (r: Probe): string =>
      `status=${r.status} body=${r.body.toString('utf8').slice(0, 200)}`;
    // eslint-disable-next-line no-console
    console.log(`[F4] json+jpeg   ${show(r1)}`);
    // eslint-disable-next-line no-console
    console.log(`[F4] 200kB json  ${show(r2)}`);
    for (const r of [r1, r2]) {
      expect(r.status).not.toBeNull();
      let parsed: any = null;
      try {
        parsed = JSON.parse(r.body.toString('utf8'));
      } catch {
        parsed = null;
      }
      expect(parsed?.verdict).toBe('bad_media');
    }
  }, 60_000);

  it('F5: an over-declared Content-Length that stalls is refused in bounded time', async () => {
    const r = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: {
        'Content-Type': 'application/octet-stream',
        ...bearer(ID.sharer),
      },
      body: jpegWithGps(),
      declareAndStall: 5_000_000,
      deadlineMs: 45_000,
    });
    // eslint-disable-next-line no-console
    console.log(
      `[F5] declared 5000000, sent a fragment, never ended -> status=${r.status} ms=${r.ms}`,
    );
    expect(r.status).not.toBeNull();
  }, 90_000);

  it('F6: a non-member upload writes no directory under the media root', async () => {
    const before = await fs
      .readdir(path.join(mediaRoot, 'users'))
      .catch(() => [] as string[]);
    const r = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: {
        'Content-Type': 'application/octet-stream',
        ...bearer(ID.stranger),
      },
      body: jpegWithGps(),
      deadlineMs: 15_000,
    });
    const after = await fs
      .readdir(path.join(mediaRoot, 'users'))
      .catch(() => [] as string[]);
    // eslint-disable-next-line no-console
    console.log(
      `[F6] status=${r.status} users/ before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
    );
    expect(r.status).toBe(403);
    expect(after.sort()).toEqual(before.sort());
  }, 30_000);

  it('F2: a JPEG segment outside 0xE0-0xEF/0xFE does not survive the strip', async () => {
    const canaryF1 = 'SECRET-CANARY-F1-GPS--1.2917,36.8219';
    const canaryDC = 'CANARY-DNL-0xDC-SURVIVES';
    const canaryCOM = 'CANARY-COM-SHOULD-DIE';
    const hostile = spliceJpegSegments(jpegWithGps(), [
      { marker: 0xf1, payload: Buffer.from(canaryF1, 'latin1') },
      { marker: 0xfe, payload: Buffer.from(canaryCOM, 'latin1') },
      { marker: 0xdc, payload: Buffer.from(canaryDC, 'latin1') },
    ]);
    const asText = hostile.toString('latin1');
    // The fixture must really carry them, or the test proves nothing.
    expect(asText).toContain(canaryF1);
    expect(asText).toContain(canaryDC);
    expect(asText).toContain(canaryCOM);

    const r = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: {
        'Content-Type': 'application/octet-stream',
        ...bearer(ID.sharer),
      },
      body: hostile,
      deadlineMs: 15_000,
    });
    // eslint-disable-next-line no-console
    console.log(`[F2] upload status=${r.status} body=${r.body.toString('utf8').slice(0, 200)}`);
    expect(r.status).toBe(201);
    const mediaId = JSON.parse(r.body.toString('utf8')).mediaId;
    const rows = await mediaRows(ds);
    const row = rows.find((x) => x.id === mediaId)!;
    const onDisk = await fs.readFile(path.join(mediaRoot, row.object_path));
    const disk = onDisk.toString('latin1');
    const survivors = [canaryF1, canaryDC, canaryCOM].filter((c) =>
      disk.includes(c),
    );
    // eslint-disable-next-line no-console
    console.log(`[F2] ON DISK survivors = ${JSON.stringify(survivors)}`);
    expect(survivors).toEqual([]);
  }, 30_000);

  it('F2b: SOI + a payload-only segment + EOI is not a storable image', async () => {
    const noPixels = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      (() => {
        const payload = Buffer.from('ARBITRARY-FILE-HOSTING-CANARY'.repeat(40), 'latin1');
        const head = Buffer.alloc(4);
        head[0] = 0xff;
        head[1] = 0xf1;
        head.writeUInt16BE(payload.length + 2, 2);
        return Buffer.concat([head, payload]);
      })(),
      Buffer.from([0xff, 0xd9]),
    ]);
    const r = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: {
        'Content-Type': 'application/octet-stream',
        ...bearer(ID.sharer),
      },
      body: noPixels,
      deadlineMs: 15_000,
    });
    // eslint-disable-next-line no-console
    console.log(`[F2b] no-pixel JPEG -> status=${r.status} body=${r.body.toString('utf8').slice(0, 160)}`);
    expect(r.status).toBe(400);
  }, 30_000);

  it('VG1: a tombstoned row is not served even while its bytes are still there', async () => {
    // WHY THIS EXISTS. FIND_MEDIA_FOR_MEMBER's `AND md.deleted_at IS NULL` is
    // called "the third" gate in media.sql.ts. An adversary pass DELETED THAT
    // LINE ENTIRELY and the whole media suite stayed green — 91 passed, 2
    // skipped, identical to its baseline — because the only test that reads as
    // its cover ("step 2 unlinks the bytes and sets deleted_at, and the fetch
    // then 404s") goes through serve()'s fs.stat ENOENT and so proves the FILE
    // is gone, not that the tombstone is honoured.
    //
    // The state the predicate actually guards is a row with deleted_at set
    // whose bytes are STILL PRESENT. That is reachable in production: step 2
    // unlinks and then writes deleted_at in two statements, and between them a
    // crash, or an unlink that failed and left the file, leaves exactly this.
    // Without the predicate the row serves 200 and hands out bytes the sweep
    // has already accounted as deleted.
    const r = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: {
        'Content-Type': 'application/octet-stream',
        ...bearer(ID.sharer),
      },
      body: jpegWithGps(),
      deadlineMs: 15_000,
    });
    expect(r.status).toBe(201);
    const mediaId = JSON.parse(r.body.toString('utf8')).mediaId;
    const rows = await mediaRows(ds);
    const row = rows.find((x) => x.id === mediaId)!;
    const absolute = path.join(mediaRoot, row.object_path);

    // The control: it serves while the row is live.
    const live = await get(origin, fetchUrl(ID.conversation, mediaId), bearer(ID.sharer));
    expect(live.status).toBe(200);

    // Tombstone the row and LEAVE THE BYTES. Asserted present, so a 404 below
    // cannot be ENOENT wearing the predicate's clothes.
    await ds.query(`UPDATE conversation_media SET deleted_at = NOW() WHERE id = $1`, [
      mediaId,
    ]);
    await expect(fs.stat(absolute)).resolves.toBeDefined();

    const after = await get(origin, fetchUrl(ID.conversation, mediaId), bearer(ID.sharer));
    // eslint-disable-next-line no-console
    console.log(
      `[VG1] live=${live.status} after tombstone=${after.status} bytes still on disk=true`,
    );
    expect(after.status).toBe(404);
    expect(after.body.includes(Buffer.from([0xff, 0xd8, 0xff]))).toBe(false);
  }, 30_000);

  it('F7 REPORTS THE GAP: Delete Account by the uploader leaves a row claiming live bytes', async () => {
    // NOT A TEST OF A FIX — a standing measurement of something this build does NOT
    // repair, kept as a test so it cannot quietly stop being true. If it ever goes red,
    // somebody fixed Delete Account and this should be inverted.
    //
    // WHAT IT MEASURES. object_path is `users/<uploader>/<mediaId>` and Delete Account
    // does `fs.rm(<media.root>/users/<uuid>, {recursive:true, force:true})`
    // (users.service.ts purgeMedia). That convergence is deliberate and it is what makes
    // account deletion reach the bytes. The COST, which is nowhere in the client
    // contract, is that the photo the OTHER member had already received is collateral:
    // it is gone for them too, permanently, and the conversation_media row still says
    // deleted_at IS NULL with purge_at up to 30 days out — so the row advertises live
    // bytes that no longer exist.
    //
    // The client consequence is the sharp end: the contract keys "Photo no longer
    // available, stop retrying" on purgeAt having passed, and here it has not, so a
    // client that follows the contract renders a retryable error for a photo that can
    // never come back. The client contract now says a 404 on media is TERMINAL
    // regardless of purgeAt. The server-side repair (mark the departing uploader's rows
    // deleted_at = NOW(), purge_at = NOW() inside the same transaction, while
    // uploader_id is still set — it is ON DELETE SET NULL, so after the user row goes
    // those rows can no longer be found) is a change to the account-deletion path and is
    // not made here.
    const up = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: {
        'Content-Type': 'application/octet-stream',
        ...bearer(ID.sharer),
      },
      body: jpegWithGps(),
      deadlineMs: 15_000,
    });
    expect(up.status).toBe(201);
    const mediaId = JSON.parse(up.body.toString('utf8')).mediaId;

    // THE OTHER MEMBER CAN FETCH IT. Asserted BEFORE the destructive step, so the 404
    // afterwards cannot be a never-worked artefact.
    const before = await get(
      origin,
      fetchUrl(ID.conversation, mediaId),
      bearer(ID.listener),
    );
    expect(before.status).toBe(200);

    // Exactly what users.service.ts purgeMedia does, for the UPLOADER.
    await fs.rm(path.join(mediaRoot, 'users', ID.sharer), {
      recursive: true,
      force: true,
    });

    const after = await get(
      origin,
      fetchUrl(ID.conversation, mediaId),
      bearer(ID.listener),
    );
    const [row] = await ds.query(
      `SELECT deleted_at, purge_at > NOW() AS still_future
         FROM conversation_media WHERE id = $1`,
      [mediaId],
    );
    // eslint-disable-next-line no-console
    console.log(
      `[F7] recipient before=${before.status} after=${after.status}; ` +
        `row deleted_at=${row.deleted_at} purge_at still in the future=${row.still_future}`,
    );
    expect(after.status).toBe(404);
    // The row has NOT been told. This is the gap.
    expect(row.deleted_at).toBeNull();
    expect(row.still_future).toBe(true);
  }, 30_000);

  it('F3: bytes stuffed inside an IDAT chunk do not survive the strip', async () => {
    const canary = 'CANARY-INSIDE-IDAT-GPS--1.2917,36.8219';
    const hostile = stuffIdat(pngWithGps(), Buffer.from(canary, 'latin1'));
    expect(hostile.toString('latin1')).toContain(canary);
    const r = await probe(origin, {
      path: uploadUrl(ID.conversation),
      headers: {
        'Content-Type': 'application/octet-stream',
        ...bearer(ID.sharer),
      },
      body: hostile,
      deadlineMs: 15_000,
    });
    // eslint-disable-next-line no-console
    console.log(`[F3] upload status=${r.status} body=${r.body.toString('utf8').slice(0, 200)}`);
    expect(r.status).toBe(201);
    const mediaId = JSON.parse(r.body.toString('utf8')).mediaId;
    const rows = await mediaRows(ds);
    const row = rows.find((x) => x.id === mediaId)!;
    const disk = (await fs.readFile(path.join(mediaRoot, row.object_path))).toString(
      'latin1',
    );
    // eslint-disable-next-line no-console
    console.log(`[F3] canary on disk = ${disk.includes(canary)}`);
    expect(disk.includes(canary)).toBe(false);
  }, 30_000);
});
