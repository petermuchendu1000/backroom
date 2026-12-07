-- 008_media_provenance_and_pairing.sql — three refusals the integrator could not fix.
--
-- WHY 008. `ls backend/migrations/` at HEAD, 2026-12-07, shows 001..007 and nothing
-- else; 007_chat_threads.sql is the highest, so 008 is the next free number.
-- deploy/migrate.sh:239-241 refuses two migrations that share a number, and
-- deploy/migrate.sh:252-268 records a sha256 per applied file and refuses to run if
-- one changes — so 001..007 are immutable and every correction to them is a new file.
-- This is that file.
--
-- Applied by deploy/migrate.sh:191-199 inside ONE transaction (`--single-transaction`).
-- Nothing below needs to escape it: there is no CREATE INDEX CONCURRENTLY and no
-- ALTER TYPE ... ADD VALUE, only ADD COLUMN, ADD CONSTRAINT and COMMENT.
--
-- EVERY COLUMN THIS FILE ADDS CARRIES A COMMENT BEGINNING 'RETAINED:' OR 'EPHEMERAL:'.
-- That is a mechanism, not a style rule: docs/14_DATA_RETENTION.md is GENERATED from
-- those comments by deploy/retention-table.py, and deploy/test-migrations.sh case 11
-- fails if a column lacks one or if the checked-in document no longer matches the
-- schema. Under owner decision D3 — which traded data minimisation for the obligation
-- that every retained field is NAMED — a new column missing from that table is a
-- published-promise defect, not a documentation nit.
--
-- NO FOREIGN KEY BELOW POINTS AT users(id), so the delete-outwards guarantee that
-- deploy/test-migrations.sh case 9b asserts behaviourally is untouched. Case 9b's
-- recursive walk reports any NO ACTION / RESTRICT constraint on a table reachable from
-- users by CASCADE; this file adds one FK-shaped reference and deliberately makes it
-- not a foreign key at all (see (1)).
--
-- ---------------------------------------------------------------------------------
-- (1) report_evidence HAD NO REFERENCE TO THE MEDIA ROW ITS BYTES CAME FROM.
--
-- conversations.sweep.ts:321-326 records the gap in its own words: step 1 "cannot tell
-- 'cited by a live report' from 'not cited' and will doom a cited original". There was
-- no column to join on — not a nullable FK, not a bare id, nothing.
--
-- THE CHOICE: a BARE UUID WITH NO FOREIGN KEY, exactly as report_evidence.conversation_id
-- already is (007_chat_threads.sql:325-328, :587-590), and for the same reason, which
-- MEASURED on PostgreSQL 15.20 against a database built from 001..007:
--
--   * ON DELETE CASCADE is forbidden outright by D7. Measured: with a CASCADE FK,
--     `DELETE FROM conversation_media WHERE id = <the original>` took the evidence row
--     with it — `count(*) FROM report_evidence` went 1 -> 0. D7 says the evidence
--     survives both accounts and the conversation; the whole design is that evidence is
--     an independent COPY under its own evidence_path with its own purge_at.
--
--   * ON DELETE SET NULL is not forbidden, and is still wrong. Measured: with a SET NULL
--     FK, deleting the media row left the evidence row present with `evidence_path` and
--     `sha256` intact — and `source_media_id` NULL. That is the provenance erased at
--     exactly the moment it becomes the only surviving record of where the bytes came
--     from. And that moment is not an edge case, it is the DESIGNED STEADY STATE: media
--     purges on a 30-day clock and evidence on a 90-day one, so for the last 60 days of
--     every file-evidence row's life the media row is gone. A SET NULL FK would blank
--     this column on every row that ever reaches the age it exists to document.
--
--   * So the reference outlives its referent, which is the one thing a foreign key
--     cannot express. Bare UUID. The cost, stated rather than hidden: nothing stops a
--     writer storing an id that names no media row, and nothing will notice. That cost
--     is already accepted on conversation_id three columns up, and the mitigation is the
--     same — the row is written by one code path, in the same transaction that reads the
--     media row it copied.
--
-- WHAT STEP 1 CAN NOW ASK, which it could not before:
--     AND NOT EXISTS (SELECT 1 FROM report_evidence re
--                      WHERE re.source_media_id = md.id
--                        AND re.deleted_at IS NULL
--                        AND re.purge_at > NOW())
-- Writing that predicate is NOT this file's job and this file does not claim it is
-- written. Declaring the column is not populating it.
--
-- ---------------------------------------------------------------------------------
-- (2) A CONVERSATION COULD HAVE A THIRD MEMBER.
--
-- MEASURED at HEAD on PostgreSQL 15.20: a third `INSERT INTO conversation_members` for
-- a conversation that already had its sharer and its listener returned `INSERT 0 1`,
-- `count(*) FROM conversation_members` read 3, and the `peer.user_id <> me.user_id`
-- join that every statement in conversations.sql.ts is built on
-- (conversations.sql.ts:230, :311, :336, :395, :419) returned 2 ROWS for one caller.
-- MARK_READ's UPDATE ... FROM then has two candidate peers and FETCH_PENDING duplicates
-- every body.
--
-- HOW, and why not the other three candidates:
--
--   * a CHECK cannot do it. CHECK sees one row; counting the other rows of another row's
--     table is a subquery, which PostgreSQL rejects in a CHECK outright.
--
--   * a BEFORE INSERT TRIGGER counting rows is the obvious answer and is racy. Two
--     concurrent inserts under READ COMMITTED each see 2 existing rows, each allows,
--     both commit, and the conversation has four members. Closing that needs an explicit
--     lock on a parent row in the trigger body. NOT MEASURED HERE — it is an argument
--     about a design this file does not ship, and it is recorded so the next person does
--     not reach for the trigger thinking the choice was arbitrary.
--
--   * a partial unique index on a DERIVED SLOT (member_slot SMALLINT CHECK (slot IN
--     (1,2)), UNIQUE (conversation_id, member_slot)) is race-free and needs a value no
--     existing writer supplies. Any DEFAULT makes it worse, not better: DEFAULT 1 makes
--     the SECOND, legitimate member collide on slot 1 and the feature dies on arrival —
--     the precise failure mode a careless "the third insert failed" test would pass over.
--
--   * THE SLOT ALREADY EXISTS. It is `role`. conversation_role is a two-value enum
--     ('sharer','listener', 007_chat_threads.sql:48) and a conversation's two members are
--     the two sides of the originating call: CREATE_CONVERSATION inserts exactly one of
--     each (conversations.sql.ts:109-117), as do every fixture and every test
--     (test-support/real-db.ts:217-220, conversations.statements.spec.ts:370-374,
--     deploy/test-migrations.sh:688-690). So UNIQUE (conversation_id, role) caps the
--     table at two rows per conversation using a column every writer already supplies,
--     with no new column, no default, no trigger and no application change.
--
-- IT IS A UNIQUE INDEX, which is what makes it hold under concurrency: the second
-- inserter blocks on the index entry and then raises 23505, rather than reading a count
-- that was true a moment ago.
--
-- WHAT IT ALSO FORBIDS, deliberately: two sharers, or two listeners, in one conversation.
-- That is the design (one call, one sharer, one listener), and it is a STRONGER
-- statement than "at most two rows" — a bare count would admit a conversation of two
-- sharers, in which `role` no longer identifies either side. It does not forbid a
-- conversation with ONE member, which is a real intermediate state: 007's member insert
-- and conversation insert are one statement, but a future repair path may add the second
-- side separately, and a constraint that demanded two would make the first insert
-- impossible.
--
-- ---------------------------------------------------------------------------------
-- (3) THE UNLINK-RETRY ALARM WAS PROCESS-LOCAL.
--
-- conversations.sweep.ts:208-218 says so in its own comment: the attempt counter is a
-- `new Map<string, number>()`, "PROCESS-LOCAL AND LOST ON RESTART, because
-- conversation_media carries no attempt column and 007 is applied and immutable — a
-- durable counter is a new migration". This is that migration. A row that fails to
-- unlink on three instances once each never reaches the 3-attempt alarm, and a redeploy
-- resets every count to zero, so a permanently stuck file can be silently retried for
-- ever while the published media bound quietly stops holding.
--
-- A COUNTER AND A TIMESTAMP, NOT AN AUDIT LOG. Two columns on the existing row: no
-- attempt table, no error text, no history. The error text belongs in the log line the
-- sweep already writes; what cannot live in a log line is the number the alarm reads.

-- =========================================================== (1) provenance

ALTER TABLE report_evidence
  ADD COLUMN source_media_id UUID;

-- A text evidence row has no media original: one row holds one artefact
-- (report_evidence_one_artefact, 007_chat_threads.sql:392-394), and a body copied from
-- conversation_outbox did not come from a file. Without this, a writer could hang media
-- provenance on a text row, and step 1's "is this original cited" EXISTS would count
-- that text row as pinning the file — a doomed original kept alive by evidence that is
-- not a copy of it.
ALTER TABLE report_evidence
  ADD CONSTRAINT report_evidence_source_media_is_file CHECK (
    source_media_id IS NULL OR evidence_kind = 'file'
  );

-- The index step 1's EXISTS reads. Partial on the two predicates that query carries, so
-- purged evidence does not keep an original alive and NULLs (reporter_supplied evidence,
-- and every text row) are not in the index at all.
CREATE INDEX idx_report_evidence_source_media
  ON report_evidence (source_media_id)
  WHERE source_media_id IS NOT NULL AND deleted_at IS NULL;

COMMENT ON COLUMN report_evidence.source_media_id IS
  'RETAINED: which conversation_media row these copied bytes came from. A BARE UUID '
  'WITH NO FOREIGN KEY, like conversation_id above and for the same reason: the '
  'original purges at 30 days and this copy at 90, so a SET NULL foreign key would '
  'erase the provenance on every row that reaches the age it exists to document, and a '
  'CASCADE would delete the evidence D7 says survives. NULL means the reporter supplied '
  'the file themselves, or there is no file.';

-- ============================================================ (2) two members

-- BEFORE DEPLOYING THIS TO A DATABASE THAT ALREADY HAS 007, RUN THIS. Adding a UNIQUE
-- constraint builds an index over the rows already there, so an existing conversation
-- with a duplicated role makes the whole migration fail. MEASURED on PG 15.20 against a
-- database built from 001..007 and seeded with a three-member conversation:
--
--   ERROR:  could not create unique index "conversation_members_one_per_role"
--   DETAIL:  Key (conversation_id, role)=(a1000000-...-00000000000e, listener) is duplicated.
--   [migrate] FATAL: 008_... failed and was rolled back. The database is unchanged by it
--             and the ledger has no row for it.
--
-- So the failure mode is SAFE — one transaction, rolled back, no ledger row, re-runnable
-- once the data is fixed — but it is a failed deploy, and the operator should know which
-- rows to look at rather than reading it off a FATAL line:
--
--   SELECT conversation_id, role, count(*), array_agg(user_id)
--     FROM conversation_members GROUP BY 1, 2 HAVING count(*) > 1;
--
-- Expected to return zero rows at HEAD: CREATE_CONVERSATION inserts exactly one of each
-- role (conversations.sql.ts:109-117) and no other code path writes this table, so the
-- third row is reachable only by hand. That is a claim about the code at this commit,
-- not a guarantee about a database somebody has been poking at.
ALTER TABLE conversation_members
  ADD CONSTRAINT conversation_members_one_per_role UNIQUE (conversation_id, role);

-- =========================================================== (3) the counter

ALTER TABLE conversation_media
  ADD COLUMN unlink_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (unlink_attempts >= 0),
  ADD COLUMN unlink_last_error_at TIMESTAMPTZ;

COMMENT ON COLUMN conversation_media.unlink_attempts IS
  'RETAINED: how many times the sweep has tried and failed to unlink these bytes. '
  'Durable because the alarm is a question about the ROW, not about one process: the '
  'in-memory counter it replaces reset on every redeploy and never aggregated across '
  'instances, so a file failing once on each of three instances never reached the '
  '3-attempt alarm. A counter, not a log: there is no attempt table and no error text.';
COMMENT ON COLUMN conversation_media.unlink_last_error_at IS
  'RETAINED: when the most recent unlink attempt failed. One timestamp, overwritten '
  'each time, so a stuck row says how long it has been stuck without keeping a history '
  'of how it got there. NULL means no attempt has ever failed.';
