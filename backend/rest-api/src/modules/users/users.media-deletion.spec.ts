import { DataSource } from 'typeorm';

import { objectPathFor } from '../media/media.service';
import {
  MARK_UPLOADER_MEDIA_DELETED,
  uploaderPathPrefix,
} from './users.service';
import {
  dropRealDatabase,
  openRealDatabase,
} from '../conversations/test-support/real-db';

/**
 * Deleting an account must record that its media bytes are gone.
 *
 * REAL POSTGRESQL, NO MOCKS, NO SKIP PATH — and it runs the SHIPPED statement,
 * imported from users.service.ts, not a retyped copy. A test that rewrites the SQL
 * it is checking tests only itself.
 *
 * Without this, the row says the bytes exist after they have been removed:
 *   the read path 404s on a row that still advertises itself;
 *   the sweep's step 2 collects it, tries to unlink a path that is not there, and
 *     counts unlink_attempts toward an alarm about a failure that is a success
 *     nobody recorded;
 *   and the generated retention document's claim that object_path is "kept after
 *     the unlink so the deletion is auditable" is false, because deleted_at — the
 *     thing that would make it auditable — is never set.
 */
describe('a deleted account leaves no media row claiming live bytes', () => {
  let ds: DataSource;

  const ALICE = 'aaaa1111-1111-4111-8111-111111111111';
  const BOB = 'bbbb2222-2222-4222-8222-222222222222';
  const CALL = 'cccc3333-3333-4333-8333-333333333333';
  const CONV = 'dddd4444-4444-4444-8444-444444444444';

  beforeAll(async () => {
    ds = await openRealDatabase();
  });

  afterAll(async () => {
    await dropRealDatabase();
  });

  beforeEach(async () => {
    // NOT `TRUNCATE users CASCADE`. That removes the nil-UUID TOMBSTONE row that
    // 005_delete_account_fks.sql inserts, and calls.sharer_id/listener_id default
    // to it under ON DELETE SET DEFAULT — so the next INSERT into calls fails with
    // calls_sharer_id_fkey and the failure looks like a bug in the code under test
    // rather than in the fixture. Measured, by writing it the quick way first.
    await ds.query('DELETE FROM conversation_media');
    await ds.query('DELETE FROM conversations');
    await ds.query('DELETE FROM calls');
    await ds.query('DELETE FROM users WHERE id <> $1', [
      '00000000-0000-0000-0000-000000000000',
    ]);
    await ds.query(
      `INSERT INTO users (id) VALUES ($1), ($2)
       ON CONFLICT (id) DO NOTHING`,
      [ALICE, BOB],
    );
    await ds.query(
      `INSERT INTO calls (id, sharer_id, listener_id) VALUES ($1, $2, $3)`,
      [CALL, ALICE, BOB],
    );
    await ds.query(
      `INSERT INTO conversations (id, origin_call_id) VALUES ($1, $2)`,
      [CONV, CALL],
    );
    await ds.query(
      `INSERT INTO conversation_media
         (conversation_id, uploader_id, object_path, content_type, byte_size, purge_at)
       VALUES ($1, $2, $3, 'image/jpeg', 100, NOW() + interval '30 days')`,
      [CONV, ALICE, objectPathFor(ALICE, 'm1')],
    );

    // The fixture must exist before anything below means anything.
    const [row] = await ds.query('SELECT count(*)::int AS n FROM conversation_media');
    expect(row.n).toBe(1);
  });

  it('the path prefix matches what the media module actually writes', () => {
    // If objectPathFor ever stops being `users/<id>/<mediaId>`, the LIKE pattern
    // silently matches nothing and the statement below becomes a no-op that still
    // reports success. This is the assertion that stops that being quiet.
    const written = objectPathFor(ALICE, 'm1');
    const pattern = uploaderPathPrefix(ALICE);
    expect(pattern.endsWith('%')).toBe(true);
    expect(written.startsWith(pattern.slice(0, -1))).toBe(true);
  });

  it('uploader_id is already NULL by the time the purge runs, so it cannot be matched on', async () => {
    // THE REASON THE STATEMENT MATCHES ON object_path. uploader_id is
    // ON DELETE SET NULL (007_chat_threads.sql:245) and deleteAccount removes the
    // users row BEFORE purging media, so the obvious `WHERE uploader_id = $1`
    // matches nothing and reports success having done nothing.
    await ds.query('DELETE FROM users WHERE id = $1', [ALICE]);

    const [media] = await ds.query('SELECT uploader_id FROM conversation_media');
    expect(media.uploader_id).toBeNull();

    const byUploader = await ds.query(
      'SELECT id FROM conversation_media WHERE uploader_id = $1',
      [ALICE],
    );
    expect(byUploader).toHaveLength(0);
  });

  it('the shipped statement marks the row deleted after the account is gone', async () => {
    await ds.query('DELETE FROM users WHERE id = $1', [ALICE]);

    const before = await ds.query(
      'SELECT deleted_at FROM conversation_media',
    );
    expect(before[0].deleted_at).toBeNull();

    await ds.query(MARK_UPLOADER_MEDIA_DELETED, [uploaderPathPrefix(ALICE)]);

    const after = await ds.query('SELECT deleted_at FROM conversation_media');
    expect(after[0].deleted_at).not.toBeNull();
  });

  it('it does not touch another account\'s media', async () => {
    await ds.query(
      `INSERT INTO conversation_media
         (conversation_id, uploader_id, object_path, content_type, byte_size, purge_at)
       VALUES ($1, $2, $3, 'image/png', 50, NOW() + interval '30 days')`,
      [CONV, BOB, objectPathFor(BOB, 'm2')],
    );

    await ds.query('DELETE FROM users WHERE id = $1', [ALICE]);
    await ds.query(MARK_UPLOADER_MEDIA_DELETED, [uploaderPathPrefix(ALICE)]);

    const rows = await ds.query(
      `SELECT object_path, deleted_at FROM conversation_media ORDER BY object_path`,
    );
    const mine = rows.find((r: any) => r.object_path.includes(ALICE));
    const theirs = rows.find((r: any) => r.object_path.includes(BOB));
    expect(mine.deleted_at).not.toBeNull();
    // Bob is still a user and his bytes are still there. A prefix match that
    // caught him would be deleting a stranger's photo on someone else's request.
    expect(theirs.deleted_at).toBeNull();
  });

  it('it does not rewrite a timestamp the sweep already set', async () => {
    // COALESCE, not an unconditional NOW(). This is a backstop for rows nothing
    // else reached, not a rewriter of history: the audit value of deleted_at is
    // that it says WHEN, and a second pass must not move it.
    const earlier = '2026-01-01T00:00:00.000Z';
    await ds.query('UPDATE conversation_media SET deleted_at = $1', [earlier]);
    await ds.query('DELETE FROM users WHERE id = $1', [ALICE]);

    await ds.query(MARK_UPLOADER_MEDIA_DELETED, [uploaderPathPrefix(ALICE)]);

    const [row] = await ds.query('SELECT deleted_at FROM conversation_media');
    expect(new Date(row.deleted_at).toISOString()).toBe(earlier);
  });
});
