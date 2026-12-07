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

/** Read a connection setting, honouring POSTGRES_* then PG*, then the default. */
function setting(postgres: string, pg: string, fallback: string): string {
  return process.env[postgres] ?? process.env[pg] ?? fallback;
}

export function describeTarget(): string {
  return `${setting('POSTGRES_USER', 'PGUSER', 'backroom')}@${setting(
    'POSTGRES_HOST',
    'PGHOST',
    'localhost',
  )}:${setting('POSTGRES_PORT', 'PGPORT', '5432')}/${setting(
    'POSTGRES_DB',
    'PGDATABASE',
    'backroom',
  )}`;
}

/**
 * Connect, and prove the schema is there.
 *
 * The migration check is an assertion, not a branch: a database that is up but
 * unmigrated is the most dangerous state for a spec, because every "row is
 * absent" assertion passes against it.
 */
export async function openRealDatabase(): Promise<DataSource> {
  const ds = new DataSource({
    type: 'postgres',
    host: setting('POSTGRES_HOST', 'PGHOST', 'localhost'),
    port: parseInt(setting('POSTGRES_PORT', 'PGPORT', '5432'), 10),
    username: setting('POSTGRES_USER', 'PGUSER', 'backroom'),
    password: setting('POSTGRES_PASSWORD', 'PGPASSWORD', 'backroom_dev_password'),
    database: setting('POSTGRES_DB', 'PGDATABASE', 'backroom'),
    // The same two settings the app runs with. No entities at all: these specs
    // exercise raw SQL against a schema owned by backend/migrations/*.sql.
    synchronize: false,
    entities: [],
    logging: false,
    // Two is the minimum the F10 concurrency proof needs: one connection holds
    // a transaction open while a second blocks on it. A pool of one deadlocks
    // instead of interleaving, which would look like a timeout rather than a
    // result.
    extra: { max: 6 },
  });

  await ds.initialize();

  const [{ present }] = await ds.query(`
    SELECT (to_regclass('public.conversations')        IS NOT NULL
        AND to_regclass('public.conversation_members') IS NOT NULL
        AND to_regclass('public.conversation_outbox')  IS NOT NULL) AS present
  `);
  if (!present) {
    await ds.destroy();
    throw new Error(
      `the conversations schema is not on ${describeTarget()} — run ` +
        `MIGRATIONS_DIR=backend/migrations sh deploy/migrate.sh against it ` +
        `first. These specs do not skip; an unmigrated database makes every ` +
        `"absent" assertion pass.`,
    );
  }
  return ds;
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

  // The caller asserts these BEFORE any assertion about behaviour counts. A
  // fixture that silently inserted nothing makes every later "it is absent"
  // check pass, which is the exact trap that has already bitten this project.
  const [counts] = await ds.query(`
    SELECT (SELECT count(*) FROM users)::int                AS users,
           (SELECT count(*) FROM conversations)::int        AS conversations,
           (SELECT count(*) FROM conversation_members)::int AS members
  `);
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

/** Wait a real interval. Used only to prove a statement is BLOCKED, not to poll. */
export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
