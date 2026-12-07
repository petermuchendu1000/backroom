import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource } from 'typeorm';

import { ID } from '../../conversations/test-support/real-db';

/**
 * Fixtures for the media specs, on top of the conversations suite's real-db
 * harness.
 *
 * openRealDatabase()/seedPair() are REUSED rather than copied, because they
 * carry the discipline this file would otherwise have to restate: one database
 * per run, migrated by deploy/migrate.sh with its exit code asserted, the
 * schema proved present before anything is asserted about it, and NO SKIP PATH
 * when the database is absent. See that file's header.
 *
 * What is added here is a SECOND conversation with its own member, which
 * seedPair does not build and which the access-control proofs need: "a member
 * of a different conversation is refused" is not expressible with one
 * conversation, and asserting it against a non-member instead would quietly
 * replace the test with an easier one.
 */

/** Ids for the second conversation. ID.* covers the first. */
export const ID2 = {
  /** A real account that is a member of conversation 2 and nothing else. */
  outsider: 'cccccccc-0000-0000-0000-0000000000c1',
  /** The other side of conversation 2's originating call. Not a member. */
  outsiderPeer: 'cccccccc-0000-0000-0000-0000000000c2',
  call: 'cccccccc-0000-0000-0000-0000000000c3',
  conversation: 'cccccccc-0000-0000-0000-0000000000c4',
};

/**
 * Add a second conversation that `ID2.outsider` is a member of.
 *
 * Called AFTER seedPair (which truncates). Asserts its own effect and throws
 * rather than expect()ing, for the reason real-db.ts gives: this file is not a
 * spec and must not depend on a test-framework global.
 *
 * Only ONE member row is inserted, deliberately: 008's
 * conversation_members_one_per_role bounds a conversation at two members and
 * does not require two, and one member is all these proofs need. A second row
 * would be a second thing to keep in step for no assertion's benefit.
 */
export async function seedSecondConversation(ds: DataSource): Promise<void> {
  await ds.query(
    `INSERT INTO users (id, anonymous, last_seen_enabled)
     VALUES ($1, TRUE, TRUE), ($2, TRUE, TRUE)`,
    [ID2.outsider, ID2.outsiderPeer],
  );
  await ds.query(
    `INSERT INTO calls (id, sharer_id, listener_id, status)
     VALUES ($1, $2, $3, 'ended')`,
    [ID2.call, ID2.outsider, ID2.outsiderPeer],
  );
  await ds.query(
    `INSERT INTO conversations (id, origin_call_id, topic, kept_at)
     VALUES ($1, $2, 'another topic', NOW())`,
    [ID2.conversation, ID2.call],
  );
  await ds.query(
    `INSERT INTO conversation_members (conversation_id, user_id, role)
     VALUES ($1, $2, 'sharer'::conversation_role)`,
    [ID2.conversation, ID2.outsider],
  );

  const [counts] = await ds.query(`
    SELECT (SELECT count(*) FROM users)::int                AS users,
           (SELECT count(*) FROM conversations)::int        AS conversations,
           (SELECT count(*) FROM conversation_members)::int AS members,
           (SELECT count(*) FROM conversation_media)::int   AS media
  `);
  // seedPair leaves 4 users / 1 conversation / 2 members; this adds 2 / 1 / 1.
  const want = { users: 6, conversations: 2, members: 3, media: 0 };
  if (
    counts.users !== want.users ||
    counts.conversations !== want.conversations ||
    counts.members !== want.members ||
    counts.media !== want.media
  ) {
    throw new Error(
      `seedSecondConversation did not build the fixture it claims: wanted ` +
        `${JSON.stringify(want)}, got ${JSON.stringify(counts)}. In ` +
        `particular a non-zero media count would make every "no row was ` +
        `written" assertion below read someone else's row.`,
    );
  }
  // ID.stranger must be a member of NOTHING, or the non-member proofs are
  // about a member. Asserted rather than assumed.
  const [strangerRow] = await ds.query(
    `SELECT count(*)::int AS n FROM conversation_members WHERE user_id = $1`,
    [ID.stranger],
  );
  if (strangerRow.n !== 0) {
    throw new Error(
      `ID.stranger is a member of ${strangerRow.n} conversation(s); the ` +
        `non-member refusal proofs need it to be a member of none`,
    );
  }
}

/** A fresh, empty media root on the real filesystem. */
export async function makeMediaRoot(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'media-spec-root-'));
}

/**
 * Every entry under a directory, DIRECTORIES INCLUDED, relative and sorted.
 *
 * filesUnder() below deliberately lists regular files only, which is right for
 * "were any bytes stored". It is WRONG for "was anything written", and the
 * difference hid a real finding: `refuses an upload from someone who is not a
 * member, and writes nothing` was green for as long as it existed over an
 * implementation that created `<root>/users/<caller_uuid>/` on EVERY refused
 * upload, because the only assertion was `filesUnder(root) === []` and a
 * directory is not a file. A test whose title says "writes nothing" has to be
 * able to see a directory.
 */
export async function entriesUnder(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push(entry.isDirectory() ? `${rel}/` : rel);
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), rel);
      }
    }
  };
  await walk(root, '');
  return out.sort();
}

/** Every regular file under a directory, as paths relative to it. Sorted. */
export async function filesUnder(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), rel);
      } else {
        out.push(rel);
      }
    }
  };
  await walk(root, '');
  return out.sort();
}

export interface MediaRow {
  id: string;
  conversation_id: string;
  uploader_id: string | null;
  object_path: string;
  content_type: string;
  byte_size: string;
  purge_at: Date;
  deleted_at: Date | null;
}

export async function mediaRows(ds: DataSource): Promise<MediaRow[]> {
  return ds.query(
    `SELECT id, conversation_id, uploader_id, object_path, content_type,
            byte_size::text AS byte_size, purge_at, deleted_at
       FROM conversation_media ORDER BY created_at, id`,
  );
}

/**
 * Put a media row in the table WITHOUT going through the upload, so a spec can
 * construct a state the upload cannot produce: a hostile object_path, or a row
 * whose bytes were never written.
 *
 * The same device real-db.ts uses for rawOutbox/setCounters, and for the same
 * reason — a fixture built by the code under test cannot distinguish "the code
 * works" from "the code and the fixture are wrong in the same direction".
 */
export async function rawMediaRow(
  ds: DataSource,
  row: {
    id: string;
    conversationId: string;
    uploaderId: string | null;
    objectPath: string;
    contentType?: string;
    byteSize?: number;
    purgeAtInterval?: string;
  },
): Promise<void> {
  await ds.query(
    `INSERT INTO conversation_media
       (id, conversation_id, uploader_id, object_path, content_type, byte_size,
        purge_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::bigint,
             NOW() + $7::interval)`,
    [
      row.id,
      row.conversationId,
      row.uploaderId,
      row.objectPath,
      row.contentType ?? 'image/jpeg',
      row.byteSize ?? 100,
      row.purgeAtInterval ?? '30 days',
    ],
  );
}
