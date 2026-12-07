import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';

import {
  ConversationsSweep,
  resolveUnderRoot,
} from '../conversations/conversations.sweep';
import { MAX_EVIDENCE_COPY_BYTES, ReportsService } from './reports.service';
import { EVIDENCE_HOLD, STEP1_CITED_ORIGINAL_PREDICATE } from './reports.sql';

/**
 * THE REPORT PATH, AGAINST REAL POSTGRESQL AND A REAL DIRECTORY. NO MOCKS, NO SKIP.
 *
 * Every claim this file makes is a claim about a database and a filesystem: that three
 * CHECK constraints are satisfied by construction, that purge_at is exactly 90 days
 * after created_at, that an evidence row and its bytes survive the deletion of the
 * conversation and of BOTH accounts, and that what this module writes is collectable by
 * the sweep that already exists. A mock can be made to agree with any of that. A
 * skip-if-absent would be worse — green against no implementation at all, which is the
 * failure this repository has already shipped twice (a seed that aborted on a bad enum
 * left three tables reading "correctly empty"; a @Cron on a class Nest never
 * constructed had 26 green tests over it).
 *
 * So this spec builds its own database, runs deploy/migrate.sh, ASSERTS MIGRATE'S EXIT
 * CODE, and then asserts that 008's columns are actually there before it believes
 * anything. If Postgres is not reachable, these tests FAIL.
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

/** One database per run of this file, so a concurrent suite cannot perturb a count. */
const TEST_DB = `reports_evidence_spec_${process.pid}_${Date.now().toString(36)}`;

let admin: DataSource;
let ds: DataSource;
let service: ReportsService;
let mediaRoot: string;

function q<T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> {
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

  // deploy/migrate.sh with its exit code asserted. No `|| true` and no 2>/dev/null:
  // execFileSync throws on a non-zero status and the catch re-raises with the runner's
  // own output, so a migration failure reads as a migration failure rather than as a
  // dozen absent tables.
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
      `deploy/migrate.sh exited ${e.status}; the schema is NOT present, so nothing ` +
        `below would mean anything.\nstdout: ${e.stdout?.toString() ?? ''}\n` +
        `stderr: ${e.stderr?.toString() ?? ''}`,
    );
  }

  ds = makeDataSource(TEST_DB);
  await ds.initialize();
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
  await q(`DELETE FROM report_evidence`);
  await q(`DELETE FROM reports`);
  await q(`DELETE FROM conversations`);
  await q(`DELETE FROM calls`);
  await q(`DELETE FROM users WHERE id <> $1`, [TOMBSTONE_USER]);

  // The cleanup is a fixture too, so it is asserted rather than assumed: a leftover row
  // would turn up as somebody else's count in a later expectation.
  const [{ n }] = await q<{ n: string }>(
    `SELECT (SELECT count(*) FROM conversations)
          + (SELECT count(*) FROM conversation_media)
          + (SELECT count(*) FROM conversation_outbox)
          + (SELECT count(*) FROM reports)
          + (SELECT count(*) FROM report_evidence) AS n`,
  );
  expect(n).toBe('0');

  if (mediaRoot) {
    await fs.rm(mediaRoot, { recursive: true, force: true });
  }
  mediaRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'reports-evidence-'));

  service = new ReportsService(ds, new ConfigService({ media: { root: mediaRoot } }));
});

// -------------------------------------------------------------------- fixtures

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
  callId: string;
  sharer: string;
  listener: string;
}

/**
 * A conversation with both member rows, NOT built through CREATE_CONVERSATION: a fixture
 * built by a statement under test cannot tell "the statement works" from "the fixture
 * and the statement are wrong in the same direction".
 */
async function makeConversation(
  opts: { closed?: boolean; oneMemberOnly?: boolean } = {},
): Promise<Conv> {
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

  const convs = await q<{ id: string }>(
    `WITH ins AS (
       INSERT INTO conversations (origin_call_id, topic, kept_at, closed_at)
       VALUES ($1, 'fixture', NOW(), ${opts.closed ? 'NOW()' : 'NULL'})
       RETURNING id
     ) SELECT id FROM ins`,
    [calls[0].id],
  );
  expect(convs).toHaveLength(1);
  const id = convs[0].id;

  const members = await q<{ user_id: string }>(
    opts.oneMemberOnly
      ? `WITH ins AS (
           INSERT INTO conversation_members (conversation_id, user_id, role)
           VALUES ($1, $2, 'sharer') RETURNING user_id
         ) SELECT user_id FROM ins`
      : `WITH ins AS (
           INSERT INTO conversation_members (conversation_id, user_id, role)
           VALUES ($1, $2, 'sharer'), ($1, $3, 'listener') RETURNING user_id
         ) SELECT user_id FROM ins`,
    opts.oneMemberOnly ? [id, sharer] : [id, sharer, listener],
  );
  expect(members).toHaveLength(opts.oneMemberOnly ? 1 : 2);

  return { id, callId: calls[0].id, sharer, listener };
}

/** A body in the outbox, inserted directly. Asserts itself. */
async function rawOutbox(
  conversationId: string,
  senderId: string,
  n: number,
  body: string | null,
  mediaId: string | null = null,
): Promise<void> {
  const rows = await q(
    `WITH ins AS (
       INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body, media_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING sender_n
     ) SELECT sender_n FROM ins`,
    [conversationId, senderId, n, body, mediaId],
  );
  expect(rows).toHaveLength(1);
}

/** A media row plus real bytes on disk. Asserts both before returning. */
async function makeMedia(opts: {
  conversationId: string;
  uploaderId: string;
  bytes?: Buffer;
  /** Record a byte_size that is a lie, to exercise the cap without a huge file. */
  recordedByteSize?: number;
  /** Insert the row but write no file at all. */
  withoutBytes?: boolean;
  /**
   * Store it at `users/<uploader>/<id>`, which is what the upload path writes
   * (modules/media/media.service.ts builds `users/${callerId}/${mediaId}`) and which is
   * also the subtree Delete Account rm -r's (users.service.ts:120-123).
   */
  underUploaderSubtree?: boolean;
}): Promise<{ id: string; objectPath: string; absolute: string; bytes: Buffer }> {
  const bytes = opts.bytes ?? Buffer.from('the reported photo bytes', 'utf8');
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const objectPath = opts.underUploaderSubtree
    ? `users/${opts.uploaderId}/${unique}.jpg`
    : `conv/${opts.conversationId}/${unique}.jpg`;
  const absolute = path.join(mediaRoot, objectPath);
  if (!opts.withoutBytes) {
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, bytes);
    const stat = await fs.stat(absolute);
    expect(stat.size).toBe(bytes.length);
  }

  const rows = await q<{ id: string }>(
    `WITH ins AS (
       INSERT INTO conversation_media
              (conversation_id, uploader_id, object_path, content_type, byte_size, purge_at)
       VALUES ($1, $2, $3, 'image/jpeg', $4, NOW() + INTERVAL '30 days')
       RETURNING id
     ) SELECT id FROM ins`,
    [
      opts.conversationId,
      opts.uploaderId,
      objectPath,
      opts.recordedByteSize ?? bytes.length,
    ],
  );
  expect(rows).toHaveLength(1);
  return { id: rows[0].id, objectPath, absolute, bytes };
}

async function evidenceRows(reportId?: string): Promise<any[]> {
  return q(
    `SELECT id, report_id, conversation_id, created_at, purge_at, evidence_kind,
            evidence_source, evidence_path, sha256, byte_size::text AS byte_size, body,
            content_type, source_media_id, deleted_at, envelope,
            (purge_at - created_at)::text AS hold
       FROM report_evidence
      ${reportId ? 'WHERE report_id = $1' : ''}
      ORDER BY evidence_kind, evidence_source`,
    reportId ? [reportId] : [],
  );
}

// ========================================================== the schema itself

describe('the schema this module writes into', () => {
  it('has 008 applied: source_media_id exists and is NOT a foreign key', async () => {
    // If this is wrong every assertion about provenance below is about a column that is
    // not there, and the inserts would be raising 42703 rather than proving anything.
    const cols = await q<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_name = 'report_evidence' AND column_name = 'source_media_id'`,
    );
    expect(cols).toEqual([{ column_name: 'source_media_id', is_nullable: 'YES' }]);

    // 008's whole measured argument is that a FK cannot express a reference that
    // outlives its referent. If one ever appears here, the D7 survival test below would
    // start passing for a different reason (or failing), so it is asserted directly.
    const fks = await q(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'report_evidence'::regclass AND contype = 'f'`,
    );
    expect(fks.map((f: any) => f.conname)).toEqual(['report_evidence_report_id_fkey']);
  });

  it('has the three completeness CHECKs and 008’s file-only provenance CHECK', async () => {
    const checks = await q<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'report_evidence'::regclass AND contype = 'c'
        ORDER BY conname`,
    );
    expect(checks.map((c) => c.conname)).toEqual(
      expect.arrayContaining([
        'report_evidence_file_complete',
        'report_evidence_one_artefact',
        'report_evidence_source_media_is_file',
        'report_evidence_text_complete',
      ]),
    );
  });

  it('the CHECKs are LIVE, so "satisfied by construction" means something', async () => {
    const conv = await makeConversation();
    const [report] = await q<{ id: string }>(
      `WITH ins AS (
         INSERT INTO reports (reporter_user_id, reason, conversation_id)
         VALUES ($1, 'checks', $2) RETURNING id
       ) SELECT id FROM ins`,
      [conv.sharer, conv.id],
    );

    const insert = (cols: string, vals: string, params: unknown[]) =>
      q(
        `INSERT INTO report_evidence (report_id, purge_at, ${cols})
         VALUES ($1, NOW() + INTERVAL '90 days', ${vals})`,
        [report.id, ...params],
      );

    // A file row with no sha256.
    await expect(
      insert(
        'evidence_kind, evidence_source, evidence_path, byte_size',
        `'file', 'server_held', $2, 10`,
        ['evidence/x/y.bin'],
      ),
    ).rejects.toThrow(/report_evidence_file_complete/);

    // A text row with an empty body.
    await expect(
      insert('evidence_kind, evidence_source, body', `'text', 'server_held', ''`, []),
    ).rejects.toThrow(/report_evidence_text_complete/);

    // Both artefacts on one row.
    await expect(
      insert(
        'evidence_kind, evidence_source, body, evidence_path, sha256, byte_size',
        `'file', 'server_held', 'both', $2, repeat('a', 64), 1`,
        ['evidence/x/z.bin'],
      ),
    ).rejects.toThrow(/report_evidence_one_artefact/);

    // 008: media provenance on a text row.
    await expect(
      insert(
        'evidence_kind, evidence_source, body, source_media_id',
        `'text', 'server_held', 'pasted', $2`,
        ['11111111-1111-4111-8111-111111111111'],
      ),
    ).rejects.toThrow(/report_evidence_source_media_is_file/);

    expect(await evidenceRows()).toHaveLength(0);
  });
});

// ============================================================ authorisation

describe('who may file a report', () => {
  it('refuses a stranger, and writes neither a report nor an evidence row', async () => {
    const conv = await makeConversation();
    const stranger = await makeUser();
    await rawOutbox(conv.id, conv.listener, 1, 'something to report');

    await expect(
      service.file(stranger, {
        conversationId: conv.id,
        reason: 'abuse',
        pastedTranscript: 'they said something awful',
        citedMessages: [{ senderId: conv.listener, n: 1 }],
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    // The fixture DID have a body to copy, so these two zeros are the refusal and not
    // an empty conversation.
    const [{ outbox }] = await q<{ outbox: string }>(
      `SELECT count(*)::text AS outbox FROM conversation_outbox`,
    );
    expect(outbox).toBe('1');
    const [{ reports, evidence }] = await q<{ reports: string; evidence: string }>(
      `SELECT (SELECT count(*) FROM reports)::text AS reports,
              (SELECT count(*) FROM report_evidence)::text AS evidence`,
    );
    expect({ reports, evidence }).toEqual({ reports: '0', evidence: '0' });
  });

  it('answers the same 403 for a conversation that does not exist (no oracle)', async () => {
    const user = await makeUser();
    await expect(
      service.file(user, {
        conversationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        reason: 'abuse',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('derives the reported party from the members, and it is the OTHER side', async () => {
    const conv = await makeConversation();
    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
    });
    expect(filed.reportedUserId).toBe(conv.listener);

    const [row] = await q(
      `SELECT reporter_user_id, reported_user_id, conversation_id, call_id, reason,
              block_requested
         FROM reports WHERE id = $1`,
      [filed.reportId],
    );
    expect(row.reporter_user_id).toBe(conv.sharer);
    expect(row.reported_user_id).toBe(conv.listener);
    expect(row.conversation_id).toBe(conv.id);
    expect(row.call_id).toBe(conv.callId);
    expect(row.block_requested).toBe(false);

    // And from the other side, the other way round.
    const back = await service.file(conv.listener, {
      conversationId: conv.id,
      reason: 'abuse',
      blockRequested: true,
    });
    expect(back.reportedUserId).toBe(conv.sharer);
  });

  it('files a report about a one-member conversation with a NULL reported party', async () => {
    // 008's own comment: the one-per-role unique constraint "does not forbid a
    // conversation with ONE member". An inner join on the peer would answer "not a
    // member" to someone who is one.
    const conv = await makeConversation({ oneMemberOnly: true });
    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      pastedTranscript: 'the other side had already gone',
    });
    expect(filed.reportedUserId).toBeNull();
    expect(filed.evidence.reporterSupplied).toBe(1);
  });
});

// =============================================== purge_at: the 90 days, exactly

describe('purge_at — the 90 days the sweep collects on', () => {
  it('writes purge_at exactly 90 days after created_at on every row', async () => {
    const conv = await makeConversation();
    await rawOutbox(conv.id, conv.listener, 1, 'held body');
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
    });

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMessages: [{ senderId: conv.listener, n: 1 }],
      citedMediaIds: [media.id],
      pastedTranscript: 'and this is what they said before that',
    });
    expect(filed.evidence.stored).toBe(3);

    const rows = await evidenceRows(filed.reportId);
    expect(rows).toHaveLength(3);
    // Exact, not approximate: purge_at is NOW() + interval and created_at defaults to
    // NOW() in the same statement, and NOW() is the transaction timestamp. A Date
    // computed in the API process instead would be "90 days minus the round trip",
    // which is not a number anything can assert exactly — so the interval literal being
    // in SQL is what makes this assertion possible at all.
    for (const row of rows) {
      expect(row.hold).toBe('90 days');
    }
    expect(EVIDENCE_HOLD).toBe('90 days');
    expect(filed.evidencePurgeAt).not.toBeNull();
  });
});

// ================================================= server-held vs reporter-supplied

describe('what we copied versus what we were told', () => {
  it('copies a body we still hold, marks it server_held, and leaves the outbox alone', async () => {
    const conv = await makeConversation();
    await rawOutbox(conv.id, conv.listener, 1, 'you deserve what happened to you');

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMessages: [{ senderId: conv.listener, n: 1 }],
    });
    expect(filed.evidence).toMatchObject({
      stored: 1,
      serverHeldText: 1,
      serverHeldFile: 0,
      reporterSupplied: 0,
      notCopied: [],
    });

    const [row] = await evidenceRows(filed.reportId);
    expect(row.evidence_kind).toBe('text');
    expect(row.evidence_source).toBe('server_held');
    expect(row.body).toBe('you deserve what happened to you');
    expect(row.conversation_id).toBe(conv.id);
    // One artefact: a text row carries no path and no provenance id.
    expect(row.evidence_path).toBeNull();
    expect(row.source_media_id).toBeNull();
    expect(row.envelope.witnessed_by_server).toBe(true);
    expect(row.envelope.sender_id).toBe(conv.listener);
    expect(Number(row.envelope.sender_n)).toBe(1);
    // MEASURED, not assumed: nothing populates conversation_outbox.signature at this
    // commit, so the envelope says so instead of implying a proof exists.
    expect(row.envelope.signature_present).toBe(false);
    expect(row.envelope.signature_verified).toBe(false);
    expect(row.envelope.signature_note).toMatch(/no key-registration endpoint/);

    // A COPY, NOT A MOVE. The conversation still works and the recipient can still
    // fetch; the evidence has its own clock.
    const [{ n }] = await q<{ n: string }>(
      `SELECT count(*)::text AS n FROM conversation_outbox
        WHERE conversation_id = $1 AND sender_id = $2 AND sender_n = 1`,
      [conv.id, conv.listener],
    );
    expect(n).toBe('1');
  });

  it('does NOT invent a server_held row for a body destroyed on delivery', async () => {
    const conv = await makeConversation();
    // No outbox row at all: this is the normal state by the time a human reports, since
    // the ack deletes the body. The reporter even pastes the same text — and it must
    // still not become something we claim to have witnessed.
    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMessages: [{ senderId: conv.listener, n: 4 }],
      pastedTranscript: 'you deserve what happened to you',
    });

    expect(filed.evidence.serverHeldText).toBe(0);
    expect(filed.evidence.reporterSupplied).toBe(1);
    expect(filed.evidence.notCopied).toEqual([
      { kind: 'text', reason: 'body_already_destroyed', senderId: conv.listener, n: 4 },
    ]);

    const rows = await evidenceRows(filed.reportId);
    expect(rows).toHaveLength(1);
    expect(rows[0].evidence_source).toBe('reporter_supplied');
    expect(rows[0].envelope.witnessed_by_server).toBe(false);
    expect(rows[0].envelope.signature_note).toMatch(/UNVERIFIED AND CURRENTLY UNVERIFIABLE/);
    expect(rows[0].envelope.pasted_by).toBe(conv.sharer);
  });

  it('keeps the two sources distinguishable when the text is byte-identical', async () => {
    const conv = await makeConversation();
    const text = 'identical in both rows';
    await rawOutbox(conv.id, conv.listener, 1, text);

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMessages: [{ senderId: conv.listener, n: 1 }],
      pastedTranscript: text,
    });
    expect(filed.evidence.stored).toBe(2);

    const rows = await evidenceRows(filed.reportId);
    const bySource = new Map(rows.map((r) => [r.evidence_source, r]));
    expect([...bySource.keys()].sort()).toEqual(['reporter_supplied', 'server_held']);
    // Same bytes, different provenance. The enum is the discriminator and the envelope
    // repeats it in words, so a moderator reading one row cannot mistake one for the
    // other even when the text is the same.
    expect(bySource.get('server_held')!.body).toBe(text);
    expect(bySource.get('reporter_supplied')!.body).toBe(text);
    expect(bySource.get('server_held')!.envelope.witnessed_by_server).toBe(true);
    expect(bySource.get('reporter_supplied')!.envelope.witnessed_by_server).toBe(false);
  });

  it('does not try to copy a media-only outbox row as text', async () => {
    const conv = await makeConversation();
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
    });
    // 007's conversation_outbox_has_content admits a NULL body with a media_id. Copying
    // that as text would be a 23514 from report_evidence_text_complete, so the source
    // predicate excludes it and the answer is a reason instead of an exception.
    await rawOutbox(conv.id, conv.listener, 1, null, media.id);

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMessages: [{ senderId: conv.listener, n: 1 }],
    });
    expect(filed.evidence.serverHeldText).toBe(0);
    expect(filed.evidence.notCopied).toEqual([
      { kind: 'text', reason: 'body_already_destroyed', senderId: conv.listener, n: 1 },
    ]);
    expect(await evidenceRows(filed.reportId)).toHaveLength(0);
  });

  it('refuses the same citation twice rather than silently storing one', async () => {
    const conv = await makeConversation();
    await rawOutbox(conv.id, conv.listener, 1, 'once');
    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMessages: [
        { senderId: conv.listener, n: 1 },
        { senderId: conv.listener, n: 1 },
      ],
    });
    expect(filed.evidence.serverHeldText).toBe(1);
    expect(filed.evidence.notCopied).toEqual([
      { kind: 'text', reason: 'duplicate_citation', senderId: conv.listener, n: 1 },
    ]);
  });
});

// ================================================================ the file copy

describe('a copied file is a copy', () => {
  it('gets its own path, its own sha256, its own byte_size and 008’s provenance', async () => {
    const conv = await makeConversation();
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
      bytes: Buffer.from('JPEGBYTES-not-really-but-distinct', 'utf8'),
    });

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [media.id],
    });
    expect(filed.evidence).toMatchObject({ serverHeldFile: 1, notCopied: [] });

    const [row] = await evidenceRows(filed.reportId);
    expect(row.evidence_kind).toBe('file');
    expect(row.evidence_source).toBe('server_held');
    expect(row.body).toBeNull();
    expect(row.content_type).toBe('image/jpeg');
    expect(row.source_media_id).toBe(media.id);

    // ITS OWN PATH. Not the original's — a row pointing at the original would evaporate
    // when the original is swept at 30 days, 60 days before this row's own purge_at.
    expect(row.evidence_path).not.toBe(media.objectPath);
    expect(row.evidence_path).toBe(`evidence/${filed.reportId}/${row.id}.bin`);

    // ITS OWN SHA256, over the bytes that were actually written.
    const want = createHash('sha256').update(media.bytes).digest('hex');
    expect(row.sha256).toBe(want);
    expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row.byte_size).toBe(String(media.bytes.length));

    const absolute = path.join(mediaRoot, row.evidence_path);
    const onDisk = await fs.readFile(absolute);
    expect(createHash('sha256').update(onDisk).digest('hex')).toBe(want);
    expect(onDisk.equals(media.bytes)).toBe(true);

    // The original is untouched: its bytes, its row and its own 30-day purge_at.
    const stillThere = await fs.readFile(media.absolute);
    expect(stillThere.equals(media.bytes)).toBe(true);
    const [orig] = await q(
      `SELECT deleted_at, (purge_at > NOW() + INTERVAL '29 days') AS still_thirty
         FROM conversation_media WHERE id = $1`,
      [media.id],
    );
    expect(orig.deleted_at).toBeNull();
    expect(orig.still_thirty).toBe(true);

    expect(row.envelope.byte_size_agrees).toBe(true);
    expect(row.envelope.provenance).toBe('conversation_media');
  });

  it('gives two reports citing one original two distinct paths', async () => {
    const conv = await makeConversation();
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
    });

    const first = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [media.id],
    });
    const second = await service.file(conv.listener, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [media.id],
    });
    expect(first.evidence.serverHeldFile).toBe(1);
    expect(second.evidence.serverHeldFile).toBe(1);

    const rows = await q<{ evidence_path: string; source_media_id: string }>(
      `SELECT evidence_path, source_media_id FROM report_evidence
        WHERE evidence_kind = 'file' ORDER BY evidence_path`,
    );
    expect(rows).toHaveLength(2);
    // evidence_path is UNIQUE (007:364). Two citations of one original are two copies
    // under two paths, so the purge's unlink stays one-to-one with a row.
    expect(rows[0].evidence_path).not.toBe(rows[1].evidence_path);
    expect(rows.map((r) => r.source_media_id)).toEqual([media.id, media.id]);
    for (const r of rows) {
      await expect(fs.readFile(path.join(mediaRoot, r.evidence_path))).resolves.toBeDefined();
    }
  });

  it('refuses a file from somebody else’s conversation', async () => {
    const mine = await makeConversation();
    const theirs = await makeConversation();
    const foreign = await makeMedia({
      conversationId: theirs.id,
      uploaderId: theirs.listener,
    });

    const filed = await service.file(mine.sharer, {
      conversationId: mine.id,
      reason: 'abuse',
      citedMediaIds: [foreign.id],
    });
    expect(filed.evidence.serverHeldFile).toBe(0);
    expect(filed.evidence.notCopied).toEqual([
      {
        kind: 'file',
        reason: 'no_such_media_in_this_conversation',
        mediaId: foreign.id,
      },
    ]);
    expect(await evidenceRows(filed.reportId)).toHaveLength(0);
    // And the foreign file is still exactly where it was.
    expect((await fs.readFile(foreign.absolute)).equals(foreign.bytes)).toBe(true);
  });

  it('files the report anyway when a cited file is too large to copy', async () => {
    const conv = await makeConversation();
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
      recordedByteSize: MAX_EVIDENCE_COPY_BYTES + 1,
    });

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [media.id],
      pastedTranscript: 'they sent me this',
    });
    // The report EXISTS: a file too big to copy must not be a file nobody can report.
    expect(filed.reportId).toMatch(/^[0-9a-f-]{36}$/);
    expect(filed.evidence.serverHeldFile).toBe(0);
    expect(filed.evidence.reporterSupplied).toBe(1);
    expect(filed.evidence.notCopied).toEqual([
      { kind: 'file', reason: 'too_large', mediaId: media.id },
    ]);
  });

  it('refuses a file whose RECORDED size understates it, after reading the bytes', async () => {
    // WHY THIS EXISTS. The cap is checked TWICE — once against the recorded byte_size
    // (reports.service.ts, before any read) and once against the bytes actually read,
    // because the copy is buffered in order to be hashed. Only the FIRST had a test:
    // the case above sets recordedByteSize = MAX + 1, which trips the pre-read guard and
    // returns before a byte is read, so the post-read branch was dead to the suite. An
    // adversary pass named it and could not reach it.
    //
    // The state it guards is a row whose byte_size LIES LOW. That is not academic here:
    // byte_size is written by the upload path from the POST-STRIP length, and an evidence
    // copier that trusted it would buffer an unbounded file into memory on the strength
    // of a number it did not verify. 007 has no upper bound on byte_size, so the
    // database will not stop it either.
    const conv = await makeConversation();
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
      // The file really is over the cap...
      bytes: Buffer.alloc(MAX_EVIDENCE_COPY_BYTES + 1, 0x41),
      // ...while the row claims it is tiny, so the pre-read guard waves it through.
      recordedByteSize: 24,
    });

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [media.id],
      pastedTranscript: 'they sent me this',
    });
    expect(filed.evidence.serverHeldFile).toBe(0);
    expect(filed.evidence.notCopied).toEqual([
      { kind: 'file', reason: 'too_large', mediaId: media.id },
    ]);
    // No row, and no copy on disk under the evidence namespace for this report.
    const rows = await evidenceRows(filed.reportId);
    expect(rows.filter((r) => r.evidence_kind === 'file')).toHaveLength(0);
  }, 60_000);

  it('writes no row for a media row whose bytes are already gone', async () => {
    const conv = await makeConversation();
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
      withoutBytes: true,
    });

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [media.id],
    });
    expect(filed.evidence.notCopied).toEqual([
      { kind: 'file', reason: 'source_bytes_unreadable', mediaId: media.id },
    ]);
    // No row for bytes we never held: byte_size > 0 and a sha256 of nothing would be a
    // row claiming evidence that does not exist.
    expect(await evidenceRows(filed.reportId)).toHaveLength(0);
  });

  it('withdraws the row when the copy cannot be written, and leaves no bytes behind', async () => {
    const conv = await makeConversation();
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
    });
    // A FILE where the evidence directory has to go. mkdir then fails with ENOTDIR, so
    // the write fails AFTER the row is committed — the exact window the withdrawal
    // exists for.
    await fs.writeFile(path.join(mediaRoot, 'evidence'), 'in the way');

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [media.id],
    });
    expect(filed.evidence.serverHeldFile).toBe(0);
    expect(filed.evidence.notCopied).toEqual([
      { kind: 'file', reason: 'copy_write_failed', mediaId: media.id },
    ]);

    // The row is still there but it no longer claims to be evidence, and it is due now,
    // so step 4's `purge_at <= NOW() AND deleted_at IS NOT NULL` delete collects it.
    const [row] = await evidenceRows(filed.reportId);
    expect(row.deleted_at).not.toBeNull();
    const [{ due }] = await q<{ due: boolean }>(
      `SELECT purge_at <= NOW() AS due FROM report_evidence WHERE id = $1`,
      [row.id],
    );
    expect(due).toBe(true);

    const sweep = new ConversationsSweep(
      ds,
      new ConfigService({ media: { root: mediaRoot } }),
    );
    const result = await sweep.runOnce();
    expect(result.evidenceRowsDeleted).toBe(1);
    expect(await evidenceRows()).toHaveLength(0);
  });
});

// ======================================================= D7: it outlives everyone

describe('D7 — the evidence outlives the conversation and BOTH accounts', () => {
  it('survives deleting the conversation and then both users, bytes included', async () => {
    const conv = await makeConversation();
    await rawOutbox(conv.id, conv.listener, 1, 'the message that was reported');
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
      bytes: Buffer.from('the photo that was reported', 'utf8'),
    });

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      details: 'the whole of D7 in one test',
      citedMessages: [{ senderId: conv.listener, n: 1 }],
      citedMediaIds: [media.id],
      pastedTranscript: 'and this is what was said before the server ever saw it',
    });
    // THE WORLD BEFORE, asserted before anything is deleted. Three rows and a file: if
    // this is wrong, every "still there" below would be passing over an empty table.
    expect(filed.evidence.stored).toBe(3);
    const before = await evidenceRows(filed.reportId);
    expect(before).toHaveLength(3);
    const fileRow = before.find((r) => r.evidence_kind === 'file');
    const absolute = path.join(mediaRoot, fileRow.evidence_path);
    const bytesBefore = await fs.readFile(absolute);
    expect(bytesBefore.length).toBeGreaterThan(0);

    // 1. THE ORIGINAL BYTES GO FIRST, through the real sweep, because that is the
    //    designed steady state and not an edge case: conversation_media purges on a
    //    30-day clock and this evidence on a 90-day one, so for the last 60 days of
    //    every file-evidence row's life the original is gone. If the "copy" were a
    //    second row pointing at the original's object_path, everything below would
    //    still pass while the evidence had quietly evaporated — so the original is
    //    really unlinked here before anything else is asserted.
    await q(`UPDATE conversation_media SET purge_at = NOW() - INTERVAL '1 hour'`);
    const mediaSweep = await new ConversationsSweep(
      ds,
      new ConfigService({ media: { root: mediaRoot } }),
    ).runOnce();
    expect(mediaSweep.mediaUnlinked).toBe(1);
    await expect(fs.stat(media.absolute)).rejects.toThrow(/ENOENT/);
    // And the evidence copy is untouched by that run: its own purge_at is 90 days out.
    expect(mediaSweep.evidenceUnlinked).toBe(0);
    expect(mediaSweep.evidenceRowsDeleted).toBe(0);
    expect((await fs.readFile(absolute)).equals(bytesBefore)).toBe(true);

    // 2. THE CONVERSATION GOES. conversations cascades members, outbox and media.
    const goneConv = await q(
      `WITH del AS (DELETE FROM conversations WHERE id = $1 RETURNING id)
       SELECT id FROM del`,
      [conv.id],
    );
    expect(goneConv).toHaveLength(1);

    // 3. BOTH USERS GO. Not one: both. This is the delete that D7 is about.
    const goneUsers = await q(
      `WITH del AS (DELETE FROM users WHERE id = ANY($1::uuid[]) RETURNING id)
       SELECT id FROM del`,
      [[conv.sharer, conv.listener]],
    );
    expect(goneUsers).toHaveLength(2);
    const [{ users }] = await q<{ users: string }>(
      `SELECT count(*)::text AS users FROM users WHERE id = ANY($1::uuid[])`,
      [[conv.sharer, conv.listener]],
    );
    expect(users).toBe('0');

    // 4. THE CASCADE DID REACH WHAT IT SHOULD: the media original is gone with the
    // conversation, so the provenance id below now names a row that no longer exists —
    // which is the steady state 008 chose a bare uuid for.
    const [{ media_rows, outbox_rows, member_rows }] = await q<{
      media_rows: string;
      outbox_rows: string;
      member_rows: string;
    }>(
      `SELECT (SELECT count(*) FROM conversation_media)::text   AS media_rows,
              (SELECT count(*) FROM conversation_outbox)::text  AS outbox_rows,
              (SELECT count(*) FROM conversation_members)::text AS member_rows`,
    );
    expect({ media_rows, outbox_rows, member_rows }).toEqual({
      media_rows: '0',
      outbox_rows: '0',
      member_rows: '0',
    });

    // 5. THE REPORT SURVIVES, with both parties nulled (004's SET NULLs) and
    //    conversation_id nulled (007's SET NULL).
    const [report] = await q(
      `SELECT reporter_user_id, reported_user_id, conversation_id, call_id, reason, details
         FROM reports WHERE id = $1`,
      [filed.reportId],
    );
    expect(report).toBeDefined();
    expect(report.reporter_user_id).toBeNull();
    expect(report.reported_user_id).toBeNull();
    expect(report.conversation_id).toBeNull();
    expect(report.reason).toBe('abuse');

    // 6. ALL THREE EVIDENCE ROWS SURVIVE, and they still say where they came from.
    const after = await evidenceRows(filed.reportId);
    expect(after).toHaveLength(3);
    expect(after.map((r) => `${r.evidence_kind}/${r.evidence_source}`).sort()).toEqual([
      'file/server_held',
      'text/reporter_supplied',
      'text/server_held',
    ]);
    for (const row of after) {
      // The bare uuid outlives its referent. A SET NULL foreign key would have blanked
      // this at exactly the moment it became the only record of which conversation it
      // was, and a CASCADE would have deleted the row.
      expect(row.conversation_id).toBe(conv.id);
      expect(row.deleted_at).toBeNull();
      expect(row.hold).toBe('90 days');
    }
    const fileAfter = after.find((r) => r.evidence_kind === 'file');
    expect(fileAfter.source_media_id).toBe(media.id);
    expect(fileAfter.sha256).toBe(fileRow.sha256);
    const textAfter = after.find((r) => r.evidence_source === 'server_held' && r.body);
    expect(textAfter.body).toBe('the message that was reported');

    // 7. AND THE BYTES. The copy is still on disk and still hashes to what the row says.
    const bytesAfter = await fs.readFile(absolute);
    expect(bytesAfter.equals(bytesBefore)).toBe(true);
    expect(createHash('sha256').update(bytesAfter).digest('hex')).toBe(fileAfter.sha256);
    // The original's bytes went at step 1 and its row went with the conversation at
    // step 2. Nothing of the reported file survives except this copy, which is exactly
    // what D7's promise rests on.
    expect(fileAfter.evidence_path).not.toBe(media.objectPath);
  });

  it('is not inside the subtree Delete Account rm -r’s', async () => {
    // users.service.ts:120-123 deletes <media.root>/users/<uuid> RECURSIVELY and
    // SYNCHRONOUSLY when an account is deleted, and the upload path stores objects at
    // users/<uploader>/<id> (modules/media/media.service.ts). So an evidence copy
    // written anywhere under that subtree would be destroyed by the reported user
    // pressing Delete Account — D7 reversed, by a filesystem call rather than by a
    // foreign key, and nothing in the database would show it had happened.
    const conv = await makeConversation();
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
      underUploaderSubtree: true,
      bytes: Buffer.from('the file the reported account is about to delete', 'utf8'),
    });
    expect(media.objectPath.startsWith(`users/${conv.listener}/`)).toBe(true);

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [media.id],
    });
    expect(filed.evidence.serverHeldFile).toBe(1);
    const [row] = await evidenceRows(filed.reportId);
    const absolute = path.join(mediaRoot, row.evidence_path);
    const before = await fs.readFile(absolute);
    expect(before.equals(media.bytes)).toBe(true);
    // Both members' subtrees, because either of them could be the one deleting.
    expect(row.evidence_path.startsWith('users/')).toBe(false);

    // THE EXACT DELETION users.service.ts PERFORMS, for both accounts.
    for (const userId of [conv.listener, conv.sharer]) {
      await fs.rm(path.join(path.resolve(mediaRoot), 'users', userId), {
        recursive: true,
        force: true,
      });
    }
    // The original is gone — so this really was the deletion, not a no-op.
    await expect(fs.stat(media.absolute)).rejects.toThrow(/ENOENT/);
    // The evidence is not.
    expect((await fs.readFile(absolute)).equals(before)).toBe(true);
    expect(createHash('sha256').update(before).digest('hex')).toBe(row.sha256);
  });
});

// ================================================== collectable by the real sweep

describe('what this writes is collectable by the sweep that already exists', () => {
  function sweepOn(root: string): ConversationsSweep {
    return new ConversationsSweep(ds, new ConfigService({ media: { root } }));
  }

  it('is left alone while the 90 days are running', async () => {
    const conv = await makeConversation();
    await rawOutbox(conv.id, conv.listener, 1, 'held');
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
    });
    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMessages: [{ senderId: conv.listener, n: 1 }],
      citedMediaIds: [media.id],
    });
    expect(filed.evidence.stored).toBe(2);

    const result = await sweepOn(mediaRoot).runOnce();
    expect({
      unlinked: result.evidenceUnlinked,
      failed: result.evidenceUnlinkFailed,
      deleted: result.evidenceRowsDeleted,
    }).toEqual({ unlinked: 0, failed: 0, deleted: 0 });
    expect(await evidenceRows(filed.reportId)).toHaveLength(2);
  });

  it('is unlinked and deleted once purge_at has passed, with no alarm', async () => {
    const conv = await makeConversation();
    await rawOutbox(conv.id, conv.listener, 1, 'held');
    const media = await makeMedia({
      conversationId: conv.id,
      uploaderId: conv.listener,
    });
    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMessages: [{ senderId: conv.listener, n: 1 }],
      citedMediaIds: [media.id],
      pastedTranscript: 'pasted too',
    });
    expect(filed.evidence.stored).toBe(3);

    const rows = await evidenceRows(filed.reportId);
    const fileRow = rows.find((r) => r.evidence_kind === 'file');
    const absolute = path.join(mediaRoot, fileRow.evidence_path);
    // The path this module chose is one the sweep can resolve. If it were not,
    // resolveUnderRoot would refuse it and the sweep would alarm instead of unlink —
    // the row would then be immortal and the 90-day hold would silently stop holding.
    expect(resolveUnderRoot(mediaRoot, fileRow.evidence_path)).toBe(absolute);
    await expect(fs.stat(absolute)).resolves.toBeDefined();

    // Ninety days and a sweep period later. Only purge_at is moved: the row is exactly
    // what this module wrote.
    await q(
      `UPDATE report_evidence SET purge_at = NOW() - INTERVAL '1 hour'
        WHERE report_id = $1`,
      [filed.reportId],
    );

    const result = await sweepOn(mediaRoot).runOnce();
    expect({
      unlinked: result.evidenceUnlinked,
      failed: result.evidenceUnlinkFailed,
      deleted: result.evidenceRowsDeleted,
      alarms: result.alarms,
    }).toEqual({ unlinked: 1, failed: 0, deleted: 3, alarms: 0 });

    expect(await evidenceRows(filed.reportId)).toHaveLength(0);
    await expect(fs.stat(absolute)).rejects.toThrow(/ENOENT/);
  });
});

// ==================================================== 008's provenance, in use

describe('008’s provenance, populated and usable', () => {
  // THE TITLE OF THE NEXT TEST IS DELIBERATELY ABOUT THIS MODULE, NOT ABOUT THE SWEEP.
  //
  // It runs 008's SUGGESTED predicate, which this file supplies — so no change to
  // conversations.sweep.ts can turn it red, and it must not be read as evidence that the
  // sweep carries that clause. It does not: `grep -c source_media_id
  // conversations.sweep.ts` is 0 at this commit, and the test below it
  // ("REPORTS THE GAP") measures what the real sweep actually does.
  //
  // What this test DOES prove, and what nothing else proves, is about THIS module: that
  // source_media_id is populated with a value such a predicate can read. A column
  // declared and never written — which is what report_evidence.envelope was before this
  // build, and what conversation_media.unlink_attempts still is — would leave BOTH rows
  // in the set, and that is the mutant this kills.
  it('populates source_media_id so that 008’s suggested predicate can read it', async () => {
    const conv = await makeConversation();
    const cited = await makeMedia({ conversationId: conv.id, uploaderId: conv.listener });
    const uncited = await makeMedia({ conversationId: conv.id, uploaderId: conv.listener });

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [cited.id],
    });
    expect(filed.evidence.serverHeldFile).toBe(1);

    // 008's own suggested predicate, run verbatim against rows this module really wrote.
    // This is what proves source_media_id is populated with a value that predicate can
    // read — a column declared and never written would leave BOTH rows in the set.
    const candidates = await q<{ id: string }>(STEP1_CITED_ORIGINAL_PREDICATE);
    expect(candidates.map((c) => c.id)).toEqual([uncited.id]);

    // And when the evidence is purged, the original stops being pinned.
    await q(`UPDATE report_evidence SET purge_at = NOW() - INTERVAL '1 hour'`);
    const after = await q<{ id: string }>(STEP1_CITED_ORIGINAL_PREDICATE);
    expect(after.map((c) => c.id).sort()).toEqual([cited.id, uncited.id].sort());
  });

  it('REPORTS THE GAP: step 1 as shipped still dooms a cited original', async () => {
    // Not a test of this module — a measurement of the sweep this module cannot edit,
    // kept here so the gap is a number somebody has to look at rather than a sentence
    // in a report. conversations.sweep.ts:328-358 has no reference to source_media_id,
    // so a closed conversation's cited original is pulled to purge_at = NOW() while the
    // report is live and is unlinked in the same run.
    const conv = await makeConversation({ closed: true });
    const cited = await makeMedia({ conversationId: conv.id, uploaderId: conv.listener });

    const filed = await service.file(conv.sharer, {
      conversationId: conv.id,
      reason: 'abuse',
      citedMediaIds: [cited.id],
    });
    const [evidence] = await evidenceRows(filed.reportId);
    expect(evidence.source_media_id).toBe(cited.id);

    const result = await new ConversationsSweep(
      ds,
      new ConfigService({ media: { root: mediaRoot } }),
    ).runOnce();
    // The original is doomed and unlinked despite the live citation.
    expect(result.mediaDoomed).toBe(1);
    expect(result.mediaUnlinked).toBe(1);
    await expect(fs.stat(cited.absolute)).rejects.toThrow(/ENOENT/);

    // AND THE EVIDENCE IS UNHARMED, which is why this is a gap and not a breach: the
    // copy has its own path, its own bytes and its own 90-day purge_at.
    const [after] = await evidenceRows(filed.reportId);
    expect(after.deleted_at).toBeNull();
    const copy = await fs.readFile(path.join(mediaRoot, after.evidence_path));
    expect(createHash('sha256').update(copy).digest('hex')).toBe(after.sha256);
  });
});
