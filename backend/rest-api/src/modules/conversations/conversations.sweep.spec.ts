import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { execFileSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  ConversationSweepResult,
  ConversationsSweep,
  resolveUnderRoot,
  worstCaseBound,
} from './conversations.sweep';

/**
 * F4's sweep, against a REAL PostgreSQL.
 *
 * WHY THERE IS NO MOCK AND NO SKIP-IF-NO-DATABASE.
 *
 * Every claim F4 makes is a claim about STATEMENT ORDER against a live engine: that a
 * doom reaches the media row before the delete cascades it away, that deleted_at is not
 * written when an unlink fails, that a watermark is computed over the set a later
 * statement removes. A mock can be made to agree with any order, so a mocked version of
 * this file would be green against an implementation that destroys data. A skip would be
 * worse: it would be green against no implementation at all.
 *
 * So this spec builds its own database, runs deploy/migrate.sh against it, and ASSERTS
 * MIGRATE'S EXIT CODE before it believes the schema is there. If Postgres is not
 * reachable, these tests FAIL. That is the intended behaviour.
 *
 * Connection comes from the same POSTGRES_* variables as src/config/configuration.ts,
 * so it works unchanged against the CI postgres service (RULING F8) and against a local
 * socket (PGHOST=/var/run/postgresql PGPORT=5433 PGUSER=postgres).
 *
 * VACUOUS GREEN IS THE ENEMY HERE. A fixture that silently failed to insert makes every
 * later assertion read as "correctly absent", which is exactly how a sweep test passes
 * against a sweep that does nothing. Every helper below asserts its own result before it
 * returns, and every test asserts the world it depends on BEFORE it runs the sweep.
 */

jest.setTimeout(180_000);

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const TOMBSTONE_USER = '00000000-0000-0000-0000-000000000000';

const PG = {
  host: process.env.POSTGRES_HOST ?? process.env.PGHOST ?? 'localhost',
  port: parseInt(process.env.POSTGRES_PORT ?? process.env.PGPORT ?? '5432', 10),
  username: process.env.POSTGRES_USER ?? process.env.PGUSER ?? 'postgres',
  password: process.env.POSTGRES_PASSWORD ?? process.env.PGPASSWORD ?? '',
};

/** One database per run of this file, so a concurrent agent cannot perturb a count. */
const TEST_DB = `conv_sweep_spec_${process.pid}_${Date.now().toString(36)}`;

let admin: DataSource;
let ds: DataSource;
let sweep: ConversationsSweep;
let mediaRoot: string;

/** Raw rows. Every write below is wrapped in a CTE so this is always a SELECT. */
function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return ds.query(sql, params) as Promise<T[]>;
}

function makeDataSource(database: string): DataSource {
  return new DataSource({
    type: 'postgres',
    host: PG.host,
    port: PG.port,
    username: PG.username,
    password: PG.password,
    database,
    synchronize: false,
    logging: false,
    entities: [],
  });
}

beforeAll(async () => {
  admin = makeDataSource(process.env.POSTGRES_ADMIN_DB ?? 'postgres');
  await admin.initialize();
  await admin.query(`CREATE DATABASE ${TEST_DB}`);

  // deploy/migrate.sh, with its exit code asserted. No `|| true`, no 2>/dev/null:
  // execFileSync throws on a non-zero status, and the catch re-raises with the output so
  // a migration failure is legible instead of appearing as twelve absent tables.
  try {
    execFileSync('sh', ['deploy/migrate.sh'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        MIGRATIONS_DIR: path.join(REPO_ROOT, 'backend/migrations'),
        PGHOST: PG.host,
        PGPORT: String(PG.port),
        PGUSER: PG.username,
        PGDATABASE: TEST_DB,
        ...(PG.password ? { PGPASSWORD: PG.password } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const e = error as { status?: number; stdout?: Buffer; stderr?: Buffer };
    throw new Error(
      `deploy/migrate.sh exited ${e.status}; the schema is NOT present.\n` +
        `stdout: ${e.stdout?.toString() ?? ''}\nstderr: ${e.stderr?.toString() ?? ''}`,
    );
  }

  ds = makeDataSource(TEST_DB);
  await ds.initialize();

  // The schema migrate.sh claims to have applied is actually there. If this is wrong,
  // every assertion below would be testing an empty database.
  const tables = await q<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])
      ORDER BY table_name`,
    [
      [
        'conversation_media',
        'conversation_members',
        'conversation_outbox',
        'conversations',
        'report_evidence',
      ],
    ],
  );
  expect(tables.map((t) => t.table_name)).toEqual([
    'conversation_media',
    'conversation_members',
    'conversation_outbox',
    'conversations',
    'report_evidence',
  ]);
});

afterAll(async () => {
  if (ds?.isInitialized) {
    await ds.destroy();
  }
  if (admin?.isInitialized) {
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    await admin.destroy();
  }
  if (mediaRoot) {
    await fs.rm(mediaRoot, { recursive: true, force: true });
  }
});

beforeEach(async () => {
  // conversations cascades members, media and outbox; calls cascades conversations.
  await q(`DELETE FROM report_evidence`);
  await q(`DELETE FROM reports`);
  await q(`DELETE FROM conversations`);
  await q(`DELETE FROM calls`);
  await q(`DELETE FROM users WHERE id <> $1`, [TOMBSTONE_USER]);

  // The cleanup is a fixture too, so it is asserted rather than assumed. A leftover row
  // would show up as somebody else's count in a later expectation.
  const counts = await q<{ n: string }>(
    `SELECT (SELECT count(*) FROM conversations)
          + (SELECT count(*) FROM conversation_media)
          + (SELECT count(*) FROM conversation_outbox)
          + (SELECT count(*) FROM report_evidence) AS n`,
  );
  expect(counts[0].n).toBe('0');

  if (mediaRoot) {
    await fs.rm(mediaRoot, { recursive: true, force: true });
  }
  mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'conv-sweep-media-'));

  sweep = new ConversationsSweep(ds, new ConfigService({ media: { root: mediaRoot } }));
});

// ------------------------------------------------------------------- fixtures

async function makeUser(): Promise<string> {
  const rows = await q<{ id: string }>(
    `WITH ins AS (INSERT INTO users (anonymous) VALUES (true) RETURNING id)
     SELECT id FROM ins`,
  );
  expect(rows).toHaveLength(1);
  return rows[0].id;
}

interface Conv {
  id: string;
  sharer: string;
  listener: string;
}

/**
 * A conversation with both member rows. `age` is how long ago it was created, and
 * keepDeadline / keptAt / closedAt are SQL interval expressions relative to NOW(), or
 * null for "not set" — which is the state the whole _unarmed story is about.
 */
async function makeConversation(opts: {
  age?: string;
  keepDeadline?: string | null;
  keptAt?: string | null;
  closedAt?: string | null;
}): Promise<Conv> {
  const sharer = await makeUser();
  const listener = await makeUser();

  const calls = await q<{ id: string }>(
    `WITH ins AS (
       INSERT INTO calls (sharer_id, listener_id, status) VALUES ($1, $2, 'ended')
       RETURNING id
     ) SELECT id FROM ins`,
    [sharer, listener],
  );
  expect(calls).toHaveLength(1);

  const age = opts.age ?? '1 minute';
  const expr = (v: string | null | undefined) => (v ? `NOW() - INTERVAL '${v}'` : 'NULL');

  const convs = await q<{ id: string }>(
    `WITH ins AS (
       INSERT INTO conversations
              (origin_call_id, created_at, keep_deadline, kept_at, closed_at, topic)
       VALUES ($1, NOW() - INTERVAL '${age}',
               ${expr(opts.keepDeadline)}, ${expr(opts.keptAt)}, ${expr(opts.closedAt)},
               'fixture')
       RETURNING id
     ) SELECT id FROM ins`,
    [calls[0].id],
  );
  expect(convs).toHaveLength(1);
  const id = convs[0].id;

  const members = await q<{ user_id: string }>(
    `WITH ins AS (
       INSERT INTO conversation_members (conversation_id, user_id, role)
       VALUES ($1, $2, 'sharer'), ($1, $3, 'listener')
       RETURNING user_id
     ) SELECT user_id FROM ins`,
    [id, sharer, listener],
  );
  expect(members).toHaveLength(2);

  return { id, sharer, listener };
}

/** A media row plus real bytes on disk. Asserts both before returning. */
async function makeMedia(opts: {
  conversationId: string;
  uploaderId: string;
  purgeAt: string;
  /** Write a directory at object_path instead of a file, to make the unlink really fail. */
  asDirectory?: boolean;
}): Promise<{ id: string; objectPath: string; absolute: string }> {
  const objectPath = `conv/${opts.conversationId}/${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}.jpg`;
  const absolute = path.join(mediaRoot, objectPath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  if (opts.asDirectory) {
    await fs.mkdir(absolute);
    await fs.writeFile(path.join(absolute, 'occupant'), 'x');
  } else {
    await fs.writeFile(absolute, 'bytes');
  }
  await expect(fs.stat(absolute)).resolves.toBeDefined();

  const rows = await q<{ id: string }>(
    `WITH ins AS (
       INSERT INTO conversation_media
              (conversation_id, uploader_id, object_path, content_type, byte_size, purge_at)
       VALUES ($1, $2, $3, 'image/jpeg', 5, NOW() ${opts.purgeAt})
       RETURNING id
     ) SELECT id FROM ins`,
    [opts.conversationId, opts.uploaderId, objectPath],
  );
  expect(rows).toHaveLength(1);
  return { id: rows[0].id, objectPath, absolute };
}

async function makeReport(reporter: string, reported: string): Promise<string> {
  const rows = await q<{ id: string }>(
    `WITH ins AS (
       INSERT INTO reports (reporter_user_id, reported_user_id, reason)
       VALUES ($1, $2, 'abuse') RETURNING id
     ) SELECT id FROM ins`,
    [reporter, reported],
  );
  expect(rows).toHaveLength(1);
  return rows[0].id;
}

/** A file-kind evidence row plus real bytes. */
async function makeFileEvidence(opts: {
  reportId: string;
  conversationId: string | null;
  purgeAt: string;
  asDirectory?: boolean;
}): Promise<{ id: string; absolute: string }> {
  const rel = `evidence/${Date.now()}-${Math.random().toString(36).slice(2)}.bin`;
  const absolute = path.join(mediaRoot, rel);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  if (opts.asDirectory) {
    await fs.mkdir(absolute);
    await fs.writeFile(path.join(absolute, 'occupant'), 'x');
  } else {
    await fs.writeFile(absolute, 'evidence-bytes');
  }
  await expect(fs.stat(absolute)).resolves.toBeDefined();

  const rows = await q<{ id: string }>(
    `WITH ins AS (
       INSERT INTO report_evidence
              (report_id, conversation_id, purge_at, evidence_kind, evidence_source,
               evidence_path, sha256, byte_size)
       VALUES ($1, $2, NOW() ${opts.purgeAt}, 'file', 'server_held', $3,
               repeat('a', 64), 14)
       RETURNING id
     ) SELECT id FROM ins`,
    [opts.reportId, opts.conversationId, rel],
  );
  expect(rows).toHaveLength(1);
  return { id: rows[0].id, absolute };
}

async function makeTextEvidence(reportId: string, purgeAt: string): Promise<string> {
  const rows = await q<{ id: string }>(
    `WITH ins AS (
       INSERT INTO report_evidence
              (report_id, purge_at, evidence_kind, evidence_source, body)
       VALUES ($1, NOW() ${purgeAt}, 'text', 'reporter_supplied', 'the quoted message')
       RETURNING id
     ) SELECT id FROM ins`,
    [reportId],
  );
  expect(rows).toHaveLength(1);
  return rows[0].id;
}

/** An accepted message: the outbox body plus the sender's sent_n, as the send statement leaves it. */
async function makeAcceptedMessage(opts: {
  conversationId: string;
  senderId: string;
  n: number;
  age: string;
}): Promise<void> {
  const rows = await q<{ sender_n: string }>(
    `WITH ins AS (
       INSERT INTO conversation_outbox
              (conversation_id, sender_id, sender_n, body, created_at)
       VALUES ($1, $2, $3, 'a message nobody fetched', NOW() - INTERVAL '${opts.age}')
       RETURNING sender_n
     ) SELECT sender_n FROM ins`,
    [opts.conversationId, opts.senderId, opts.n],
  );
  expect(rows).toHaveLength(1);

  const bumped = await q<{ sent_n: string }>(
    `WITH upd AS (
       UPDATE conversation_members SET sent_n = $3
        WHERE conversation_id = $1 AND user_id = $2 RETURNING sent_n
     ) SELECT sent_n FROM upd`,
    [opts.conversationId, opts.senderId, opts.n],
  );
  expect(bumped).toHaveLength(1);
  expect(bumped[0].sent_n).toBe(String(opts.n));
}

// ------------------------------------------------------------------- readers

async function conversationExists(id: string): Promise<boolean> {
  const rows = await q<{ n: string }>(
    `SELECT count(*)::text AS n FROM conversations WHERE id = $1`,
    [id],
  );
  return rows[0].n === '1';
}

async function mediaDeletedAt(id: string): Promise<string | null | undefined> {
  const rows = await q<{ deleted_at: string | null }>(
    `SELECT deleted_at FROM conversation_media WHERE id = $1`,
    [id],
  );
  return rows.length === 0 ? undefined : rows[0].deleted_at;
}

async function evidenceRowCount(id: string): Promise<string> {
  const rows = await q<{ n: string }>(
    `SELECT count(*)::text AS n FROM report_evidence WHERE id = $1`,
    [id],
  );
  return rows[0].n;
}

async function exists(absolute: string): Promise<boolean> {
  try {
    await fs.stat(absolute);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * The conversation list's unread badge, F3's formula, written here on purpose.
 *
 * ConversationsService is another agent's file and does not exist yet. Rather than wait
 * for it or import a statement that is not written, this is my own copy of
 * `GREATEST(COALESCE(peer.sent_n,0) - me.read_n, 0)` — the formula RULING-F3 settles —
 * so that "the badge is zero" is read the way the product reads it and not the way the
 * sweep happens to leave a column.
 */
async function badge(conversationId: string, viewerId: string): Promise<number> {
  const rows = await q<{ unread: string; acked_n: string; read_n: string }>(
    `SELECT GREATEST(COALESCE(peer.sent_n, 0) - me.read_n, 0)::text AS unread,
            me.acked_n::text AS acked_n,
            me.read_n::text  AS read_n
       FROM conversation_members me
       LEFT JOIN conversation_members peer
              ON peer.conversation_id = me.conversation_id
             AND peer.user_id <> me.user_id
      WHERE me.conversation_id = $1 AND me.user_id = $2`,
    [conversationId, viewerId],
  );
  expect(rows).toHaveLength(1);
  return Number(rows[0].unread);
}

// =========================================================== the bound itself

describe('the worst-case bound this sweep actually gives', () => {
  it('is derived from the intervals and the @Cron period, not from a design document', () => {
    const bound = worstCaseBound();

    // One sweep period. Step 2 collects on purge_at alone — it does NOT wait for the
    // conversation to be doomed, closed or collected — so nothing adds an interval here.
    expect(bound.mediaExpiryToUnlinkHours).toBe(1);

    // D1/D5's never-reported path: 9 days of backstop plus one period.
    expect(bound.neverReportedConversationHours).toBe(9 * 24 + 1);

    // The owner-defaulted tombstone hold, plus one period.
    expect(bound.keptTombstoneHours).toBe(30 * 24 + 1);
    expect(bound.unfetchedBodyHours).toBe(30 * 24 + 1);

    // The 90 days lives in whatever writes report_evidence.purge_at, not here.
    expect(bound.evidenceExpiryToDeleteHours).toBe(1);
  });
});

// ====================================================== step 1 (and 1-before-3)

describe('F4 step 1 — dooming media, before step 3 can cascade the row away', () => {
  it('collects a conversation no client ever reported on, and its bytes go with it', async () => {
    // D5's common case: the phone was killed, so keep_deadline was never armed.
    const conv = await makeConversation({ age: '10 days', keepDeadline: null, keptAt: null });
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      // Thirty days out. Nothing about this file is due; only the conversation is.
      purgeAt: `+ INTERVAL '20 days'`,
    });

    // The fixture's own state, asserted BEFORE the sweep runs. Without this, a failed
    // insert would make "the file is gone" true for the wrong reason.
    expect(await conversationExists(conv.id)).toBe(true);
    expect(await exists(media.absolute)).toBe(true);
    expect(await mediaDeletedAt(media.id)).toBeNull();

    const result = await sweep.runOnce();

    expect(result.mediaDoomed).toBe(1);
    expect(result.mediaUnlinked).toBe(1);
    expect(result.mediaUnlinkFailed).toBe(0);
    expect(result.conversationsDeletedUnarmed).toBe(1);
    expect(result.conversationsDeletedDue).toBe(0);

    // The bytes are gone, and the row that named them is gone too — in that order. If
    // step 3 had run first the row would be gone and the bytes would still be here with
    // nothing left to find them by.
    expect(await exists(media.absolute)).toBe(false);
    expect(await conversationExists(conv.id)).toBe(false);
    expect(await mediaDeletedAt(media.id)).toBeUndefined();
  });

  it('leaves an unarmed conversation alone while it is inside the backstop', async () => {
    const conv = await makeConversation({ age: '8 days', keepDeadline: null, keptAt: null });
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `+ INTERVAL '20 days'`,
    });
    expect(await conversationExists(conv.id)).toBe(true);

    const result = await sweep.runOnce();

    expect(result.mediaDoomed).toBe(0);
    expect(result.conversationsDeletedUnarmed).toBe(0);
    expect(await conversationExists(conv.id)).toBe(true);
    expect(await exists(media.absolute)).toBe(true);
  });

  it('dooms media in a conversation that lost consent, whatever the file said', async () => {
    const conv = await makeConversation({
      age: '2 days',
      keepDeadline: '1 hour',
      keptAt: null,
    });
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `+ INTERVAL '29 days'`,
    });
    expect(await exists(media.absolute)).toBe(true);

    const result = await sweep.runOnce();

    expect(result.mediaDoomed).toBe(1);
    expect(result.mediaUnlinked).toBe(1);
    expect(result.conversationsDeletedDue).toBe(1);
    expect(await exists(media.absolute)).toBe(false);
  });

  it('dooms media in a CLOSED conversation whose file is nowhere near its own purge_at', async () => {
    // STEP 1's PREDICATE HAS THREE DISJUNCTS AND THIS IS THE THIRD. The other two
    // are covered above; this one was not, and deleting `OR c.closed_at IS NOT NULL`
    // left all 26 tests green. The gap was invisible because every other closed-
    // conversation fixture in this file pairs it with media that is ALREADY past
    // purge_at, so the file would have been collected by step 2 regardless.
    //
    // Kept and then closed an hour ago: one of the two people left a thread both had
    // agreed to keep. The file is 29 days from its own deadline, so ONLY the closed
    // branch can doom it.
    const conv = await makeConversation({
      age: '31 days',
      keptAt: '30 days',
      closedAt: '1 hour',
    });
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `+ INTERVAL '29 days'`,
    });

    // The fixture's own state first: the file is present and NOT yet due, so
    // "the file is gone" below cannot be true for some other reason.
    expect(await exists(media.absolute)).toBe(true);
    expect(await mediaDeletedAt(media.id)).toBeNull();
    const [{ due }] = await q<{ due: boolean }>(
      `SELECT (purge_at <= NOW()) AS due FROM conversation_media WHERE id = $1`,
      [media.id],
    );
    expect(due).toBe(false);

    const result = await sweep.runOnce();

    expect(result.mediaDoomed).toBe(1);
    expect(result.mediaUnlinked).toBe(1);
    expect(result.mediaUnlinkFailed).toBe(0);
    expect(await exists(media.absolute)).toBe(false);

    // The TOMBSTONE itself survives: it closed an hour ago, not 30 days ago. Leaving
    // is what dooms the files, not what deletes the thread — and asserting it here
    // keeps this case from passing by having deleted everything.
    expect(result.conversationsDeletedDue).toBe(0);
    expect(await conversationExists(conv.id)).toBe(true);
  });

  it('unlinks a file that is simply past its own purge_at, with the thread still live', async () => {
    const conv = await makeConversation({ age: '31 days', keptAt: '30 days' });
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `- INTERVAL '1 second'`,
    });

    const result = await sweep.runOnce();

    // Nothing to doom: it was already due. This is the ordinary 30-day media path, and
    // it is what makes the measured expiry-to-unlink bound one sweep period.
    expect(result.mediaDoomed).toBe(0);
    expect(result.mediaUnlinked).toBe(1);
    expect(await exists(media.absolute)).toBe(false);
    expect(await mediaDeletedAt(media.id)).not.toBeNull();
    expect(await conversationExists(conv.id)).toBe(true);
  });
});

// ==================================================================== step 2

describe('F4 step 2 — unlink the bytes, THEN set deleted_at', () => {
  it('leaves deleted_at NULL when the unlink fails, so the row is swept again', async () => {
    const conv = await makeConversation({ age: '2 days', keptAt: '2 days', closedAt: '1 hour' });
    // A directory at object_path. fs.unlink on a directory really fails (EISDIR/EPERM) —
    // this is an engine-level failure, not a stubbed rejection.
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `- INTERVAL '1 second'`,
      asDirectory: true,
    });
    expect(await exists(media.absolute)).toBe(true);
    expect(await mediaDeletedAt(media.id)).toBeNull();

    const result = await sweep.runOnce();

    expect(result.mediaUnlinkFailed).toBe(1);
    expect(result.mediaUnlinked).toBe(0);

    // THE ASSERTION F4 ASKS FOR. deleted_at is what removes the row from
    // idx_conv_media_sweep, so writing it here would retire a file that is still on disk.
    expect(await mediaDeletedAt(media.id)).toBeNull();
    expect(await exists(media.absolute)).toBe(true);

    // And the row is still a candidate: a second run picks it up again.
    const second = await sweep.runOnce();
    expect(second.mediaUnlinkFailed).toBe(1);
    expect(await mediaDeletedAt(media.id)).toBeNull();
  });

  it('alarms once an object has failed to unlink three times', async () => {
    const conv = await makeConversation({ age: '2 days', keptAt: '2 days', closedAt: '1 hour' });
    await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `- INTERVAL '1 second'`,
      asDirectory: true,
    });

    const first = await sweep.runOnce();
    const second = await sweep.runOnce();
    const third = await sweep.runOnce();

    // Attempts 1 and 2 are warnings; the third is the alarm F4 asks for.
    expect(first.alarms).toBe(0);
    expect(second.alarms).toBe(0);
    expect(third.alarms).toBe(1);
  });

  it('treats an already-absent file as done rather than wedging the row', async () => {
    const conv = await makeConversation({ age: '2 days', keptAt: '2 days', closedAt: '1 hour' });
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `- INTERVAL '1 second'`,
    });
    await fs.rm(media.absolute);
    expect(await exists(media.absolute)).toBe(false);

    const result = await sweep.runOnce();

    expect(result.mediaUnlinked).toBe(1);
    expect(result.mediaUnlinkFailed).toBe(0);
  });

  it('refuses a stored path that tries to leave the media root, and does not delete it', async () => {
    // Belt and braces over a value that should already be safe. Asserted, not assumed.
    expect(() => resolveUnderRoot(mediaRoot, '../etc/passwd')).toThrow(
      /not a safe name|inside the media root/,
    );
    expect(() => resolveUnderRoot(mediaRoot, 'a/../../b')).toThrow(/not a safe name/);
    expect(() => resolveUnderRoot(mediaRoot, '/etc/passwd')).toThrow(/absolute/);
    expect(() => resolveUnderRoot(mediaRoot, '')).toThrow(/empty/);
    expect(() => resolveUnderRoot(mediaRoot, 'a'.repeat(513))).toThrow(/long/);
    expect(resolveUnderRoot(mediaRoot, 'conv/x/y.jpg')).toBe(
      path.join(mediaRoot, 'conv/x/y.jpg'),
    );
  });
});

// ==================================================================== step 3

describe('F4 step 3 — cluster 2 predicate only; the tombstone must survive', () => {
  it('keeps the tombstone of a kept conversation that was closed one minute ago', async () => {
    // THE TEST THAT CATCHES THE FORBIDDEN VARIANT. Cluster 3's step 3 reinstates a bare
    // `OR closed_at IS NOT NULL`, which deletes this row inside the hour; the other
    // phone is then told the thread never existed rather than that it is gone.
    const conv = await makeConversation({
      age: '40 days',
      keptAt: '39 days',
      closedAt: '1 minute',
    });
    expect(await conversationExists(conv.id)).toBe(true);

    const result = await sweep.runOnce();

    expect(result.conversationsDeletedDue).toBe(0);
    expect(result.conversationsDeletedUnarmed).toBe(0);
    expect(await conversationExists(conv.id)).toBe(true);
  });

  it('keeps it at 29 days closed and deletes it at 31', async () => {
    const young = await makeConversation({
      age: '60 days',
      keptAt: '59 days',
      closedAt: '29 days',
    });
    const old = await makeConversation({
      age: '60 days',
      keptAt: '59 days',
      closedAt: '31 days',
    });

    const result = await sweep.runOnce();

    expect(result.conversationsDeletedDue).toBe(1);
    expect(await conversationExists(young.id)).toBe(true);
    expect(await conversationExists(old.id)).toBe(false);
  });

  it('never deletes a kept, open conversation however old it is', async () => {
    const conv = await makeConversation({ age: '400 days', keptAt: '399 days' });
    const result = await sweep.runOnce();
    expect(result.conversationsDeletedDue).toBe(0);
    expect(result.conversationsDeletedUnarmed).toBe(0);
    expect(await conversationExists(conv.id)).toBe(true);
  });

  it('refuses to delete a due conversation whose bytes are still on disk', async () => {
    // The declared deviation: a NOT EXISTS guard on un-unlinked media. Without it the
    // delete cascades conversation_media away and the bytes become unreachable — step
    // 2's loss, arriving one step later.
    const conv = await makeConversation({
      age: '2 days',
      keepDeadline: '1 hour',
      keptAt: null,
    });
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `- INTERVAL '1 second'`,
      asDirectory: true,
    });

    const result = await sweep.runOnce();

    expect(result.mediaUnlinkFailed).toBe(1);
    expect(result.conversationsDeletedDue).toBe(0);
    expect(await conversationExists(conv.id)).toBe(true);
    // The row that names the bytes is still there, which is the only reason a later run
    // can still find them.
    expect(await mediaDeletedAt(media.id)).toBeNull();
    expect(await exists(media.absolute)).toBe(true);
  });
});

// ==================================================================== step 4

/**
 * A sweep whose batch holds two rows, so the multi-batch path is reachable without
 * 500 fixtures. batchSize is a protected getter on ConversationsSweep for exactly
 * this, and overriding it changes nothing else about the object under test.
 */
class TwoAtATimeSweep extends ConversationsSweep {
  protected get batchSize(): number {
    return 2;
  }
}

describe('step 2 advances past rows it cannot unlink, instead of spinning on them', () => {
  it('attempts each stuck row ONCE per run and still reaches the row behind them', async () => {
    // THE STARVATION. The batch query selects `deleted_at IS NULL AND purge_at <=
    // NOW() ORDER BY purge_at LIMIT n`, and deleted_at is written only on a
    // SUCCESSFUL unlink. So a FULL batch of un-unlinkable rows used to be re-selected
    // identically on every iteration: BATCH * MAX_BATCHES attempts against BATCH real
    // rows, an alarm blaming a backlog rather than the stuck rows, and every due file
    // behind them in purge_at order never attempted at all.
    //
    // Two stuck rows fill a batch of two; one good file sits behind them, OLDER in
    // purge_at order than nothing and younger than both, so only a loop that advances
    // can ever see it.
    const conv = await makeConversation({ age: '31 days', keptAt: '30 days' });
    const stuckA = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `- INTERVAL '3 hours'`,
      asDirectory: true,
    });
    const stuckB = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `- INTERVAL '2 hours'`,
      asDirectory: true,
    });
    const behind = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `- INTERVAL '1 hour'`,
    });

    // The fixture, asserted before anything is swept: three due rows, in this order.
    const due = await q<{ id: string }>(
      `SELECT id FROM conversation_media
        WHERE deleted_at IS NULL AND purge_at <= NOW() ORDER BY purge_at`,
    );
    expect(due.map((r) => r.id)).toEqual([stuckA.id, stuckB.id, behind.id]);
    expect(await exists(behind.absolute)).toBe(true);

    const limited = new TwoAtATimeSweep(
      ds,
      new ConfigService({ media: { root: mediaRoot } }),
    );
    const result = await limited.runOnce();

    // EACH STUCK ROW ATTEMPTED EXACTLY ONCE. Before the fix this was 2 * MAX_BATCHES
    // = 100, and the run ended on the backlog alarm.
    expect(result.mediaUnlinkFailed).toBe(2);

    // AND THE ROW BEHIND THEM WAS REACHED. This is the retention half of the finding:
    // a file past its deadline, unreachable only because two others ahead of it in
    // purge_at order could not be removed.
    expect(result.mediaUnlinked).toBe(1);
    expect(await exists(behind.absolute)).toBe(false);
    expect(await mediaDeletedAt(behind.id)).not.toBeNull();

    // The stuck bytes are still there and still recorded, which is the deliberate
    // choice step 3's media guard depends on.
    expect(await exists(stuckA.absolute)).toBe(true);
    expect(await exists(stuckB.absolute)).toBe(true);
    expect(await mediaDeletedAt(stuckA.id)).toBeNull();
    expect(await mediaDeletedAt(stuckB.id)).toBeNull();

    // NO BACKLOG ALARM: the run drained what it could. An alarm here would be the
    // wrong diagnosis handed to whoever is paged — "too much work" instead of "two
    // rows cannot be unlinked", which is what the 3-attempt alarm says separately.
    expect(result.alarms).toBe(0);
  });

  it('does the same for evidence, which is what the 90-day hold rests on', async () => {
    // STEP 4 HAD THE IDENTICAL SHAPE and guards the hold F4 calls the most important
    // of the five. Two stuck evidence files fill a batch of two; a third, older than
    // neither and due, sits behind them.
    const reporter = await makeUser();
    const reported = await makeUser();
    const report = await makeReport(reporter, reported);
    const stuckA = await makeFileEvidence({
      reportId: report,
      conversationId: null,
      purgeAt: `- INTERVAL '3 hours'`,
      asDirectory: true,
    });
    const stuckB = await makeFileEvidence({
      reportId: report,
      conversationId: null,
      purgeAt: `- INTERVAL '2 hours'`,
      asDirectory: true,
    });
    const behind = await makeFileEvidence({
      reportId: report,
      conversationId: null,
      purgeAt: `- INTERVAL '1 hour'`,
    });
    expect(await exists(behind.absolute)).toBe(true);
    expect(await evidenceRowCount(behind.id)).toBe('1');

    const limited = new TwoAtATimeSweep(
      ds,
      new ConfigService({ media: { root: mediaRoot } }),
    );
    const result = await limited.runOnce();

    expect(result.evidenceUnlinkFailed).toBe(2);
    expect(result.evidenceUnlinked).toBe(1);
    // The row behind them is unlinked AND its row is gone — the hold enforced, not
    // merely attempted.
    expect(await exists(behind.absolute)).toBe(false);
    expect(await evidenceRowCount(behind.id)).toBe('0');
    // The stuck rows keep their bytes and their rows, so the path is still findable.
    expect(await exists(stuckA.absolute)).toBe(true);
    expect(await exists(stuckB.absolute)).toBe(true);
    expect(await evidenceRowCount(stuckA.id)).toBe('1');
    expect(await evidenceRowCount(stuckB.id)).toBe('1');
    expect(result.alarms).toBe(0);
  });
});

describe('F4 step 3 — the _unarmed pass needs the same media guard as cluster 2', () => {
  it('holds an unarmed conversation back while its bytes are still on disk', async () => {
    // THE GUARD IS ON BOTH DELETE PASSES, AND ONLY ONE OF THEM WAS TESTED. Deleting
    // `NOT EXISTS (conversation_media ... deleted_at IS NULL)` from the _unarmed pass
    // left all 26 tests green: the existing guard test exercises cluster 2's pass,
    // which an unarmed conversation (kept_at NULL, keep_deadline NULL) cannot match.
    //
    // A directory at object_path, so the unlink really returns EISDIR rather than
    // being stubbed — the process runs as root here, so a chmod would not have failed.
    const conv = await makeConversation({ age: '10 days', keepDeadline: null, keptAt: null });
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `+ INTERVAL '20 days'`,
      asDirectory: true,
    });
    expect(await conversationExists(conv.id)).toBe(true);
    expect(await exists(media.absolute)).toBe(true);

    const result = await sweep.runOnce();

    // Step 1 dooms it, step 2 tries and genuinely fails.
    expect(result.mediaDoomed).toBe(1);
    expect(result.mediaUnlinked).toBe(0);
    expect(result.mediaUnlinkFailed).toBe(1);

    // SO STEP 3 MUST NOT DELETE THE CONVERSATION. conversation_media.conversation_id
    // is ON DELETE CASCADE, so deleting the row here would take the only record of
    // object_path with it and leave the bytes on disk with nothing naming them —
    // step 2's failure arriving one step later and permanently.
    expect(result.conversationsDeletedUnarmed).toBe(0);
    expect(await conversationExists(conv.id)).toBe(true);
    expect(await mediaDeletedAt(media.id)).toBeNull();
    expect(await exists(media.absolute)).toBe(true);

    // STATED COST, asserted so it is a decision and not an accident: a file that can
    // never be unlinked makes its conversation immortal. That is what the 3-attempt
    // alarm is for, and a row stuck behind a human beats bytes nobody can find.
    const second = await sweep.runOnce();
    expect(second.conversationsDeletedUnarmed).toBe(0);
    expect(await conversationExists(conv.id)).toBe(true);
  });
});

describe('F4 step 4 — the 90-day evidence hold, which nothing enforced before', () => {
  it('unlinks the bytes and then deletes the row', async () => {
    const reporter = await makeUser();
    const reported = await makeUser();
    const report = await makeReport(reporter, reported);
    const ev = await makeFileEvidence({
      reportId: report,
      conversationId: null,
      purgeAt: `- INTERVAL '1 second'`,
    });
    expect(await evidenceRowCount(ev.id)).toBe('1');
    expect(await exists(ev.absolute)).toBe(true);

    const result = await sweep.runOnce();

    expect(result.evidenceUnlinked).toBe(1);
    expect(result.evidenceUnlinkFailed).toBe(0);
    expect(result.evidenceRowsDeleted).toBe(1);
    expect(await exists(ev.absolute)).toBe(false);
    expect(await evidenceRowCount(ev.id)).toBe('0');
  });

  it('keeps the row when the unlink fails, so the bytes stay findable', async () => {
    const report = await makeReport(await makeUser(), await makeUser());
    const ev = await makeFileEvidence({
      reportId: report,
      conversationId: null,
      purgeAt: `- INTERVAL '1 second'`,
      asDirectory: true,
    });

    const result = await sweep.runOnce();

    expect(result.evidenceUnlinkFailed).toBe(1);
    expect(result.evidenceUnlinked).toBe(0);
    expect(result.evidenceRowsDeleted).toBe(0);
    // evidence_path is UNIQUE so the unlink is one-to-one with a row. Delete the row
    // first and the path is the thing you have just destroyed.
    expect(await evidenceRowCount(ev.id)).toBe('1');
    expect(await exists(ev.absolute)).toBe(true);
  });

  it('purges a text evidence row, which has no bytes to unlink', async () => {
    const report = await makeReport(await makeUser(), await makeUser());
    const ev = await makeTextEvidence(report, `- INTERVAL '1 second'`);
    expect(await evidenceRowCount(ev)).toBe('1');

    const result = await sweep.runOnce();

    expect(result.evidenceUnlinked).toBe(0);
    expect(result.evidenceRowsDeleted).toBe(1);
    expect(await evidenceRowCount(ev)).toBe('0');
  });

  it('leaves evidence that is still inside its hold', async () => {
    const report = await makeReport(await makeUser(), await makeUser());
    const file = await makeFileEvidence({
      reportId: report,
      conversationId: null,
      purgeAt: `+ INTERVAL '89 days'`,
    });
    const text = await makeTextEvidence(report, `+ INTERVAL '1 second'`);

    const result = await sweep.runOnce();

    expect(result.evidenceUnlinked).toBe(0);
    expect(result.evidenceRowsDeleted).toBe(0);
    expect(await evidenceRowCount(file.id)).toBe('1');
    expect(await evidenceRowCount(text)).toBe('1');
    expect(await exists(file.absolute)).toBe(true);
  });

  it('purges evidence about a conversation that is already gone (D7 survival, bounded)', async () => {
    const conv = await makeConversation({ age: '10 days', keepDeadline: null });
    const report = await makeReport(conv.sharer, conv.listener);
    const ev = await makeFileEvidence({
      reportId: report,
      conversationId: conv.id,
      purgeAt: `- INTERVAL '1 second'`,
    });

    // report_evidence.conversation_id is a bare UUID with no FK, so it survives step 3.
    const result = await sweep.runOnce();

    expect(result.conversationsDeletedUnarmed).toBe(1);
    expect(result.evidenceRowsDeleted).toBe(1);
    expect(await evidenceRowCount(ev.id)).toBe('0');
    expect(await exists(ev.absolute)).toBe(false);
  });
});

// ==================================================================== step 5

describe('F4 step 5 — the outbox backstop advances the watermark BEFORE deleting', () => {
  it('leaves the recipient with no badge for a body it destroys', async () => {
    const conv = await makeConversation({ age: '40 days', keptAt: '39 days' });
    await makeAcceptedMessage({
      conversationId: conv.id,
      senderId: conv.sharer,
      n: 1,
      age: '31 days',
    });

    // The fixture's own state. If this were 0 the whole test would be vacuous: "the
    // badge is zero afterwards" is only interesting if it was not zero before.
    expect(await badge(conv.id, conv.listener)).toBe(1);

    const result = await sweep.runOnce();

    expect(result.outboxWatermarksAdvanced).toBe(1);
    expect(result.outboxBodiesDeleted).toBe(1);

    // THE ASSERTION F4 ASKS FOR, read through F3's formula.
    expect(await badge(conv.id, conv.listener)).toBe(0);

    const counters = await q<{ acked_n: string; read_n: string }>(
      `SELECT acked_n::text, read_n::text FROM conversation_members
        WHERE conversation_id = $1 AND user_id = $2`,
      [conv.id, conv.listener],
    );
    expect(counters).toHaveLength(1);
    // acked_n is what F4 names; read_n is what F3's badge reads. Both, or the badge
    // stands for ever — see the note on the method.
    expect(counters[0].acked_n).toBe('1');
    expect(counters[0].read_n).toBe('1');

    const left = await q<{ n: string }>(
      `SELECT count(*)::text AS n FROM conversation_outbox WHERE conversation_id = $1`,
      [conv.id],
    );
    expect(left[0].n).toBe('0');
  });

  it('advances to the highest n it deletes, not to the first', async () => {
    const conv = await makeConversation({ age: '40 days', keptAt: '39 days' });
    for (const n of [1, 2, 3]) {
      await makeAcceptedMessage({
        conversationId: conv.id,
        senderId: conv.sharer,
        n,
        age: '31 days',
      });
    }
    expect(await badge(conv.id, conv.listener)).toBe(3);

    const result = await sweep.runOnce();

    expect(result.outboxBodiesDeleted).toBe(3);
    expect(await badge(conv.id, conv.listener)).toBe(0);
  });

  it('does not touch the sender’s own counters', async () => {
    const conv = await makeConversation({ age: '40 days', keptAt: '39 days' });
    await makeAcceptedMessage({
      conversationId: conv.id,
      senderId: conv.sharer,
      n: 1,
      age: '31 days',
    });

    await sweep.runOnce();

    const sender = await q<{ acked_n: string; read_n: string; sent_n: string }>(
      `SELECT acked_n::text, read_n::text, sent_n::text FROM conversation_members
        WHERE conversation_id = $1 AND user_id = $2`,
      [conv.id, conv.sharer],
    );
    expect(sender).toHaveLength(1);
    // The sender has received nothing; the backstop must not claim otherwise.
    expect(sender[0].acked_n).toBe('0');
    expect(sender[0].read_n).toBe('0');
    // And sent_n outlives the body, which is what makes a retry idempotent.
    expect(sender[0].sent_n).toBe('1');
  });

  it('leaves a body that is inside the 30 days, badge and all', async () => {
    const conv = await makeConversation({ age: '40 days', keptAt: '39 days' });
    await makeAcceptedMessage({
      conversationId: conv.id,
      senderId: conv.sharer,
      n: 1,
      age: '29 days',
    });

    const result = await sweep.runOnce();

    expect(result.outboxWatermarksAdvanced).toBe(0);
    expect(result.outboxBodiesDeleted).toBe(0);
    expect(await badge(conv.id, conv.listener)).toBe(1);
  });

  it('never moves read_n above acked_n (the 007 CHECK is not bypassed)', async () => {
    const conv = await makeConversation({ age: '40 days', keptAt: '39 days' });
    await makeAcceptedMessage({
      conversationId: conv.id,
      senderId: conv.sharer,
      n: 2,
      age: '31 days',
    });
    // A device that had already stored both and read one.
    const pre = await q<{ acked_n: string }>(
      `WITH upd AS (
         UPDATE conversation_members SET acked_n = 2, read_n = 1
          WHERE conversation_id = $1 AND user_id = $2 RETURNING acked_n
       ) SELECT acked_n FROM upd`,
      [conv.id, conv.listener],
    );
    expect(pre).toHaveLength(1);

    await expect(sweep.runOnce()).resolves.toBeDefined();

    const after = await q<{ acked_n: string; read_n: string }>(
      `SELECT acked_n::text, read_n::text FROM conversation_members
        WHERE conversation_id = $1 AND user_id = $2`,
      [conv.id, conv.listener],
    );
    expect(after[0].acked_n).toBe('2');
    expect(after[0].read_n).toBe('2');
  });
});

// ============================================================== whole-sweep

describe('the sweep as a whole', () => {
  it('is idempotent: a second run immediately after changes nothing', async () => {
    const unarmed = await makeConversation({ age: '10 days', keepDeadline: null });
    await makeMedia({
      conversationId: unarmed.id,
      uploaderId: unarmed.sharer,
      purgeAt: `+ INTERVAL '20 days'`,
    });
    const kept = await makeConversation({ age: '40 days', keptAt: '39 days' });
    await makeAcceptedMessage({
      conversationId: kept.id,
      senderId: kept.sharer,
      n: 1,
      age: '31 days',
    });
    const report = await makeReport(await makeUser(), await makeUser());
    await makeTextEvidence(report, `- INTERVAL '1 second'`);

    const first = await sweep.runOnce();
    expect(first.mediaUnlinked).toBe(1);
    expect(first.conversationsDeletedUnarmed).toBe(1);
    expect(first.evidenceRowsDeleted).toBe(1);
    expect(first.outboxBodiesDeleted).toBe(1);

    const second = await sweep.runOnce();
    const zeroed: ConversationSweepResult = {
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
    expect(second).toEqual(zeroed);
  });

  it('retains loudly rather than destroying the record when media.root is unset', async () => {
    const blind = new ConversationsSweep(ds, new ConfigService({}));
    const conv = await makeConversation({
      age: '2 days',
      keepDeadline: '1 hour',
      keptAt: null,
    });
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.sharer,
      purgeAt: `- INTERVAL '1 second'`,
    });

    const result = await blind.runOnce();

    // Two alarms: one for media, one for evidence. Nothing was unlinked, and the
    // conversation is held back by the media guard, so the row that names the bytes
    // survives a misconfigured instance.
    expect(result.alarms).toBe(2);
    expect(result.mediaUnlinked).toBe(0);
    expect(result.conversationsDeletedDue).toBe(0);
    expect(await exists(media.absolute)).toBe(true);
    expect(await conversationExists(conv.id)).toBe(true);
  });

  it('the @Cron entry point swallows a failure instead of taking the process down', async () => {
    const broken = new ConversationsSweep(
      { query: () => Promise.reject(new Error('connection reset')) } as unknown as DataSource,
      new ConfigService({ media: { root: mediaRoot } }),
    );
    await expect(broken.sweep()).resolves.toBeUndefined();
  });
});
