-- 006_delete_account_share_cascade.sql
--
-- Delete Account STILL does not work after 005, for the one population 005 was written
-- to rescue: a sharer who has had a call.
--
-- 005 enumerated the foreign keys pointing AT users(id) and repaired all of them. That
-- enumeration was the bug. `shares_sharer_id_fkey` has been ON DELETE CASCADE since
-- 001_init.sql, so deleting a user also deletes their `shares` rows — and
-- `calls_share_id_fkey` (calls.share_id -> shares.id) is NO ACTION, so a call that came
-- from one of those shares blocks the cascade. The delete fails one hop away from any
-- constraint that names `users`, which is why every check written so far reads clean.
--
-- MEASURED on PostgreSQL 15.20, database built from 001+002+003+004+005, fixture =
-- sharer A posts a share, listener B accepts it, the resulting call row carries
-- share_id (which is what hub.go's handlePreviewAccept writes):
--
--   DELETE FROM users WHERE id = A
--   ERROR:  update or delete on table "shares" violates foreign key constraint
--           "calls_share_id_fkey" on table "calls"
--   DETAIL:  Key (id)=(99999999-...) is still referenced from table "calls".
--
-- and, in the same transaction, the asymmetry that hid it: B — the LISTENER, who owns
-- no share — deletes fine (DELETE 1), with calls.listener_id correctly repointed to the
-- 005 tombstone. So the half of the population 005 was tested against worked, and the
-- half it was written for did not.
--
-- Why this was invisible to deploy/test-migrations.sh case 9b: its fixture inserts the
-- call with no share_id and gives the share to the OTHER user, so the cascade into
-- `shares` never fires; and its final guard selects only constraints whose confrelid is
-- `users`, which cannot see a blocker one table away. Both are fixed in the same change
-- as this file.
--
-- THE FIX, and why it is not a new retention decision.
--
-- calls.share_id is already NULLABLE (001_init.sql declares no NOT NULL on it), so
-- ON DELETE SET NULL is legal with no column change. It preserves every decision
-- already recorded:
--
--   * The call row SURVIVES. That is exactly what D9 chose for `calls` — "a call row
--     names TWO people", so one party leaving must not erase the other party's history.
--     005 delivered that for sharer_id/listener_id via the tombstone; this delivers it
--     for the row's continued existence, which the tombstone alone did not secure.
--   * The `share` itself is still DELETED, by the pre-existing CASCADE from 001. This
--     file does not change that, and does not need a decision about it: a share is a
--     request to be matched, not a record of a conversation.
--   * What is lost is only the POINTER from a surviving call to a deleted share. There
--     is nothing on the other end of it to read.
--
-- The alternative — making `shares` survive deletion too, by giving shares_sharer_id_fkey
-- the same tombstone treatment as calls — would keep the leaver's queued requests, their
-- topic and their 240-character preview_text alive after they asked to be deleted. That
-- is strictly more retention of the leaver's own words, so it is a product question and
-- not one this file should answer. It is raised for the owner rather than taken.
--
-- reports_call_id_fkey is left NO ACTION, deliberately and unchanged. It cannot block a
-- user delete: calls rows are never deleted by one (005 made both actor columns
-- SET DEFAULT), so nothing ever cascades into `calls`. 004 asserts that 'a' on purpose
-- and this file does not disturb it.
--
-- After this file there is exactly one NO ACTION foreign key left in the schema that a
-- `DELETE FROM users` can reach transitively, and it is reports_call_id_fkey, which is
-- unreachable for the reason above. The widened guard in test-migrations.sh case 9b
-- asserts that by deleting a user who owns a row in every table that references them,
-- rather than by enumerating constraint names.

-- A NAMING CORRECTION, recorded here because it cannot be recorded where it belongs.
--
-- 004_conversation_controls.sql creates no conversation table and no conversation DDL
-- of any kind: it adds users.last_seen_enabled and swaps three `reports` foreign keys.
-- Its header states "The conversation DDL waits for 005", and that is now false — 005
-- is 005_delete_account_fks.sql, which contains zero occurrences of "conversation".
-- No migration in this directory creates a conversations table.
--
-- 004's bytes are deliberately NOT corrected. deploy/migrate.sh:255-268 stops a deploy
-- if an applied migration's contents change, and 004 may already be applied somewhere.
-- Editing it to fix a comment would be a worse outcome than a wrong comment. So the
-- correction lives here, and a reader navigating by 004's forward reference should land
-- on this note rather than go looking for conversation DDL that does not exist.

-- No BEGIN/COMMIT in this file: deploy/migrate.sh wraps each migration and its ledger
-- row in ONE transaction (:192-198). A file that commits its own work closes that
-- transaction early and the ledger INSERT lands outside it, which is how a migration
-- becomes applied-but-unrecorded. The runner refuses transaction control unless the
-- file opts out of the wrapper with the marker documented at deploy/migrate.sh:173-179.

ALTER TABLE calls DROP CONSTRAINT calls_share_id_fkey;
ALTER TABLE calls ADD  CONSTRAINT calls_share_id_fkey
    FOREIGN KEY (share_id) REFERENCES shares(id) ON DELETE SET NULL;

COMMENT ON COLUMN calls.share_id IS
    'The share this call came from, or NULL once that share is gone. Nulled rather than '
    'blocking when the sharer deletes their account: see 006_delete_account_share_cascade.sql.';
