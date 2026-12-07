-- backroom — 004_conversation_controls.sql
--
-- Applied exactly once by deploy/migrate.sh (deploy/migrate.sh:20-21), inside
-- one transaction, with its sha256 recorded in schema_migrations. So this file
-- needs no IF NOT EXISTS discipline and no DROP-before-ADD: the runner, not the
-- file, guarantees the single apply.
--
-- It deliberately creates NO conversation table. deploy/migrate.sh:255-268
-- refuses to let an applied migration be edited — it stops the deploy and tells
-- you to add a new numbered file instead. Anything whose shape is still being
-- argued about therefore must NOT be in here, or the argument ends in a
-- hand-edited ledger. The conversation DDL waits for 005.
--
-- What it does contain is the two pieces that are settled.

-- ---------------------------------------------------------------- (a) D4
-- Last seen is RECIPROCAL: turning yours off hides theirs from you. This column
-- is only the storage for that; the gate on both directions of the read is
-- query-side and is not this file's business. Default TRUE preserves today's
-- behaviour for every existing row — 001_init.sql's users.last_seen_at
-- (001_init.sql:48) is already populated and visible, so defaulting to FALSE
-- would silently switch the feature off for the whole table.
ALTER TABLE users ADD COLUMN last_seen_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- --------------------------------------------------- (b) the reports FK repair
-- 001_init.sql:234-235 declares
--     reporter_user_id UUID NOT NULL REFERENCES users(id),
--     reported_user_id UUID NOT NULL REFERENCES users(id),
-- and 001_init.sql:246
--     reviewed_by UUID REFERENCES users(id),
-- with no ON DELETE action, which is NO ACTION. That blocks DELETE FROM users
-- in BOTH directions. Measured on a database built from 001+002+003: deleting
-- either party to a single report fails with
--     ERROR: 23503: update or delete on table "users" violates foreign key
--     constraint "reports_reported_user_id_fkey" on table "reports"
-- So once anything writes a reports row, a stranger can make you permanently
-- undeletable by reporting you, and the reporter loses Delete Account too.
--
-- SET NULL rather than CASCADE: a report is moderation evidence about an
-- account that no longer exists, and deleting the account must not delete the
-- case. The row survives with the departed party's id nulled.
--
-- The NOT NULLs have to go with it. PostgreSQL accepts ON DELETE SET NULL on a
-- NOT NULL column at constraint-creation time and only fails when the delete
-- fires, as a 23502 instead of a 23503 — the same account still undeletable,
-- with a less obvious error. Measured.
--
-- Only the columns that point at users(id) are touched. reports.call_id
-- (001_init.sql:231) references calls(id) and is left exactly as it is: a call
-- row is not an actor, nothing here is about deleting calls, and widening the
-- blast radius of this migration is how a one-line repair becomes a schema
-- change nobody reviewed.
ALTER TABLE reports DROP CONSTRAINT reports_reporter_user_id_fkey;
ALTER TABLE reports DROP CONSTRAINT reports_reported_user_id_fkey;
ALTER TABLE reports DROP CONSTRAINT reports_reviewed_by_fkey;

ALTER TABLE reports ALTER COLUMN reporter_user_id DROP NOT NULL;
ALTER TABLE reports ALTER COLUMN reported_user_id DROP NOT NULL;

ALTER TABLE reports ADD CONSTRAINT reports_reporter_user_id_fkey
    FOREIGN KEY (reporter_user_id) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE reports ADD CONSTRAINT reports_reported_user_id_fkey
    FOREIGN KEY (reported_user_id) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE reports ADD CONSTRAINT reports_reviewed_by_fkey
    FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL;
