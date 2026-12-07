import { execFileSync } from 'child_process';
import * as path from 'path';
import { DataSource } from 'typeorm';

/**
 * A real PostgreSQL connection for the conversations specs.
 *
 * THERE IS NO SKIP PATH IN THIS FILE, DELIBERATELY.
 *
 * F8 exists because a mock cannot test ON CONFLICT, a CHECK, cascade behaviour
 * or a statement's ordering, and this repo already has one green suite over a
 * completely broken Delete Account precisely because it mocks the repository.
 * A spec that skips when the database is absent is the same failure wearing a
 * different hat: it goes green in CI, nobody looks, and the next regression
 * ships. So if there is no database, or the schema is not migrated, these
 * specs FAIL. Loudly, with the command that fixes it.
 *
 * Not collected by jest: the suite pattern is `.*\.spec\.ts$` (package.json).
 */

/** Repo root, from this file: test-support → conversations → modules → src → rest-api → backend. */
const REPO_ROOT = path.resolve(__dirname, '../../../../../..');

/**
 * The same POSTGRES_*-then-PG* resolution src/config/configuration.ts uses, so
 * one set of variables serves the CI postgres service (F8) and a local unix
 * socket (PGHOST=/var/run/postgresql PGPORT=5433 PGUSER=postgres).
 */
const PG = {
  host: process.env.POSTGRES_HOST ?? process.env.PGHOST ?? 'localhost',
  port: parseInt(process.env.POSTGRES_PORT ?? process.env.PGPORT ?? '5432', 10),
  username: process.env.POSTGRES_USER ?? process.env.PGUSER ?? 'postgres',
  password: process.env.POSTGRES_PASSWORD ?? process.env.PGPASSWORD ?? '',
};

/**
 * ONE DATABASE PER RUN OF THIS FILE.
 *
 * Not the shared development database, and not a database some operator was
 * supposed to migrate first. Two reasons, both measured rather than guessed:
 * jest runs suites in parallel workers, and another real-Postgres spec in this
 * same directory truncates tables, so a shared database makes either suite's
 * counts a race; and a database that is up but UNMIGRATED is the most
 * dangerous state a spec can meet, because every "the row is absent"
 * assertion passes against it.
 */
const TEST_DB = `conv_stmt_spec_${process.pid}_${Date.now().toString(36)}`;

let admin: DataSource | null = null;

export function describeTarget(): string {
  return `${PG.username}@${PG.host}:${PG.port}/${TEST_DB}`;
}

function makeDataSource(database: string): DataSource {
  return new DataSource({
    type: 'postgres',
    host: PG.host,
    port: PG.port,
    username: PG.username,
    password: PG.password,
    database,
    // The same two settings the app runs with. No entities at all: these specs
    // exercise raw SQL against a schema owned by backend/migrations/*.sql.
    synchronize: false,
    entities: [],
    logging: false,
    // Six, because the F10 concurrency proof holds one connection's
    // transaction open while a second blocks on it. A pool of one would
    // deadlock, and a deadlock reads as a timeout rather than as a result.
    extra: { max: 6 },
  });
}

/**
 * Build a database, migrate it with the real runner, and prove the schema
 * arrived before handing it back.
 */
export async function openRealDatabase(): Promise<DataSource> {
  admin = makeDataSource(process.env.POSTGRES_ADMIN_DB ?? 'postgres');
  await admin.initialize();
  await admin.query(`CREATE DATABASE ${TEST_DB}`);

  // deploy/migrate.sh, with its exit code asserted. No `|| true` and no
  // 2>/dev/null anywhere: execFileSync throws on a non-zero status, and the
  // catch re-raises with the runner's own output, so a migration failure reads
  // as a migration failure instead of as a dozen missing tables.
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
      `deploy/migrate.sh exited ${e.status} against ${describeTarget()}; the ` +
        `schema is NOT present, so nothing below would mean anything.\n` +
        `stdout: ${e.stdout?.toString() ?? ''}\n` +
        `stderr: ${e.stderr?.toString() ?? ''}`,
    );
  }

  const ds = makeDataSource(TEST_DB);
  await ds.initialize();

  const [{ present }] = await ds.query(`
    SELECT (to_regclass('public.conversations')        IS NOT NULL
        AND to_regclass('public.conversation_members') IS NOT NULL
        AND to_regclass('public.conversation_outbox')  IS NOT NULL
        AND to_regclass('public.conversation_media')   IS NOT NULL) AS present
  `);
  if (!present) {
    await ds.destroy();
    throw new Error(
      `migrate.sh exited 0 but the conversations schema is not on ` +
        `${describeTarget()}. These specs do not skip and do not adapt: an ` +
        `unmigrated database makes every "absent" assertion pass.`,
    );
  }
  return ds;
}

/** Drop the per-run database. Called from afterAll, after the DataSource closes. */
export async function dropRealDatabase(): Promise<void> {
  if (!admin?.isInitialized) {
    return;
  }
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.destroy();
  admin = null;
}

/** Fixed ids, so a failure names a row you can go and look at. */
export const ID = {
  tombstone: '00000000-0000-0000-0000-000000000000',
  sharer: 'aaaaaaaa-0000-0000-0000-00000000000a',
  listener: 'bbbbbbbb-0000-0000-0000-00000000000b',
  stranger: 'eeeeeeee-0000-0000-0000-00000000000e',
  call: 'cccccccc-0000-0000-0000-00000000000c',
  conversation: 'dddddddd-0000-0000-0000-00000000000d',
  /** A well-formed uuid that is deliberately not in any table. */
  absent: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
};

/**
 * Empty every table these specs touch.
 *
 * TRUNCATE ... CASCADE rather than DELETE: it reaches the children without
 * depending on the FK graph being what it was last week, and it resets nothing
 * these specs read (no sequences are involved — all the keys are uuids or
 * counters on member rows).
 */
export async function resetTables(ds: DataSource): Promise<void> {
  await ds.query(
    `TRUNCATE conversation_outbox, conversation_members, conversation_media,
              conversations, report_evidence, reports, feedbacks, calls, shares,
              users CASCADE`,
  );
}

export interface PairOptions {
  /** NULL leaves the conversation unkept and therefore unwritable. */
  kept?: boolean;
  closed?: boolean;
  /** D4's flags, viewer first. */
  sharerLastSeenEnabled?: boolean;
  listenerLastSeenEnabled?: boolean;
}

/**
 * Seed the tombstone, two accounts, a call and a conversation with both member
 * rows, and RETURN NOTHING USEFUL ON FAILURE — the caller asserts the counts.
 *
 * Deliberately NOT routed through CREATE_CONVERSATION: a fixture built by the
 * statement under test cannot distinguish "the statement works" from "the
 * fixture and the statement are wrong in the same direction".
 */
export async function seedPair(
  ds: DataSource,
  opts: PairOptions = {},
): Promise<{ users: number; conversations: number; members: number }> {
  await resetTables(ds);
  await ds.query(
    `INSERT INTO users (id, anonymous, last_seen_enabled) VALUES
       ($1, TRUE, TRUE), ($2, TRUE, $5), ($3, TRUE, $6), ($4, TRUE, TRUE)`,
    [
      ID.tombstone,
      ID.sharer,
      ID.listener,
      ID.stranger,
      opts.sharerLastSeenEnabled ?? true,
      opts.listenerLastSeenEnabled ?? true,
    ],
  );
  await ds.query(
    `INSERT INTO calls (id, sharer_id, listener_id, status)
     VALUES ($1, $2, $3, 'ended')`,
    [ID.call, ID.sharer, ID.listener],
  );
  await ds.query(
    `INSERT INTO conversations (id, origin_call_id, topic, kept_at, closed_at)
     VALUES ($1, $2, 'a topic',
             CASE WHEN $3::boolean THEN NOW() END,
             CASE WHEN $4::boolean THEN NOW() END)`,
    [ID.conversation, ID.call, opts.kept ?? true, opts.closed ?? false],
  );
  await ds.query(
    `INSERT INTO conversation_members (conversation_id, user_id, role) VALUES
       ($1, $2, 'sharer'::conversation_role),
       ($1, $3, 'listener'::conversation_role)`,
    [ID.conversation, ID.sharer, ID.listener],
  );

  // THE FIXTURE ASSERTS ITSELF, so no call site can forget to.
  //
  // This used to be documented as "seedPair returns its own row counts so the
  // caller asserts the fixture BEFORE any assertion about behaviour counts" —
  // and that held for 5 of 40 call sites. The other 35 discarded the return
  // value, so the anti-vacuous-green property was a property of five tests
  // while being described as a property of the harness. Asserting here makes
  // it true of all of them, and the counts are still returned so the call
  // sites that check them explicitly keep reading.
  //
  // THROWN, NOT expect()ed, deliberately: this file is not a spec (jest's
  // testRegex is `.*\.spec\.ts$`), so it should not depend on a test-framework
  // global being installed. A thrown Error fails the test that called it and
  // names the shape it actually got.
  const [counts] = await ds.query(`
    SELECT (SELECT count(*) FROM users)::int                AS users,
           (SELECT count(*) FROM conversations)::int        AS conversations,
           (SELECT count(*) FROM conversation_members)::int AS members
  `);
  const want = { users: 4, conversations: 1, members: 2 };
  if (
    counts.users !== want.users ||
    counts.conversations !== want.conversations ||
    counts.members !== want.members
  ) {
    throw new Error(
      `seedPair did not build the fixture it claims: wanted ` +
        `${JSON.stringify(want)}, got ${JSON.stringify(counts)}. Nothing ` +
        `asserted after this point would mean what it says — in particular ` +
        `every "the row is absent" check would pass for the wrong reason.`,
    );
  }
  return counts;
}

/** Insert a body straight into the outbox, bypassing the send statement. */
export async function rawOutbox(
  ds: DataSource,
  senderId: string,
  n: number,
  body: string,
): Promise<void> {
  await ds.query(
    `INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body)
     VALUES ($1, $2, $3, $4)`,
    [ID.conversation, senderId, n, body],
  );
}

/** Set a member's counters directly, to put the DB in a state under test. */
export async function setCounters(
  ds: DataSource,
  userId: string,
  c: { sentN?: number; ackedN?: number; readN?: number },
): Promise<void> {
  await ds.query(
    `UPDATE conversation_members
        SET sent_n  = COALESCE($3::bigint, sent_n),
            acked_n = COALESCE($4::bigint, acked_n),
            read_n  = COALESCE($5::bigint, read_n)
      WHERE conversation_id = $1 AND user_id = $2`,
    [
      ID.conversation,
      userId,
      c.sentN ?? null,
      c.ackedN ?? null,
      c.readN ?? null,
    ],
  );
}

/** Read one member row's three counters as numbers. */
export async function counters(
  ds: DataSource,
  userId: string,
): Promise<{ sentN: number; ackedN: number; readN: number }> {
  const rows = await ds.query(
    `SELECT sent_n::int AS s, acked_n::int AS a, read_n::int AS r
       FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`,
    [ID.conversation, userId],
  );
  if (rows.length !== 1) {
    throw new Error(`expected one member row for ${userId}, got ${rows.length}`);
  }
  return { sentN: rows[0].s, ackedN: rows[0].a, readN: rows[0].r };
}

/**
 * How many backends in THIS database are waiting on a lock another backend holds.
 *
 * This is the deterministic half of every "the second statement is blocked"
 * assertion below. A wall-clock wait alone can only say "it has not answered
 * yet", which a slow runner also satisfies — so a concurrency test resting on a
 * timer can go green for the wrong reason. pg_blocking_pids() reports the
 * actual wait-for graph, so `blockedBackends() === 1` says the second statement
 * is parked behind a lock and not merely slow. Both assertions are kept: the
 * timer proves it has not settled, this proves WHY.
 */
export async function blockedBackends(ds: DataSource): Promise<number> {
  const [row] = await ds.query(
    `SELECT count(*)::int AS n
       FROM pg_stat_activity
      WHERE datname = current_database()
        AND cardinality(pg_blocking_pids(pid)) > 0`,
  );
  return row.n;
}

/** Wait a real interval. Used only to prove a statement is BLOCKED, not to poll. */
export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
