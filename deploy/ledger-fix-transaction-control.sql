-- deploy/ledger-fix-transaction-control.sql
--
-- ONE-OFF. Run once against each LONG-LIVED database that already has 005, 006 and 010
-- recorded in schema_migrations. Ephemeral databases (CI, a fresh volume) need nothing:
-- they build from the corrected files and record the new hashes themselves.
--
-- WHY THE FILES CHANGED
--
-- 005_delete_account_fks.sql, 006_delete_account_share_cascade.sql and
-- 010_device_id_unique.sql each shipped carrying their own `BEGIN; ... COMMIT;`.
-- deploy/migrate.sh pipes every migration AND its ledger INSERT into one
-- psql --single-transaction, so the file's COMMIT closed that wrapper early: the ledger
-- row was then written in its own transaction, and the advisory lock taken with
-- pg_advisory_xact_lock was released before the file had finished.
--
-- MEASURED on PostgreSQL 15.20, with a probe file that fails AFTER its own COMMIT
-- (`BEGIN; CREATE TABLE early_commit_probe (i int); COMMIT; SELECT 1 / 0;`):
--
--   [migrate] FATAL: ... failed and was rolled back. The database is unchanged by it
--             and the ledger has no row for it ... nothing needs undoing.
--   \dt    -> early_commit_probe    (it survived)
--   ledger -> 0 rows
--
-- Every clause of that message was false, and the re-run it invites dies on
-- CREATE TABLE ... already exists. In the three shipped files the COMMIT is the final
-- line, so nothing followed it to fail and the hazard stayed latent — but it was live.
--
-- The BEGIN/COMMIT have been removed, and migrate.sh now refuses any migration carrying
-- transaction control unless the file declares the no-transaction marker. Covered by
-- deploy/test-migrations.sh case 7b, which exists because case 7a asserted this exact
-- guarantee and passed anyway: 7a's probe was a bare CREATE TABLE, so it never
-- exercised the shape that breaks it.
--
-- WHY THIS SCRIPT IS NEEDED
--
-- migrate.sh records a sha256 per applied file and stops the deploy if those bytes later
-- change. Editing the three files changed their hashes, so a database holding the OLD
-- hashes refuses to migrate until the ledger is corrected. migrate.sh's own mismatch
-- message documents this remedy for an edit that is certain not to affect the schema.
--
-- WHY THE EDIT IS CERTAIN NOT TO AFFECT THE SCHEMA
--
-- psql already wraps each file in a transaction, so removing the file's own BEGIN/COMMIT
-- yields an identical statement stream. VERIFIED: a fresh database built from 001..010
-- after the edit reports "10 applied, 0 adopted, 0 already current (10 total)", 20
-- tables, and idx_users_device_id as "unique, btree, predicate (device_id IS NOT NULL)".
--
-- The hashes below are sha256 of the edited files. If the files have changed again
-- since, recompute them first and do not run this as-is:
--
--   sha256sum backend/migrations/005_delete_account_fks.sql \
--             backend/migrations/006_delete_account_share_cascade.sql \
--             backend/migrations/010_device_id_unique.sql
--
-- HOW TO RUN IT
--
--   docker exec -i ongero-postgres psql -U ongero -d ongero -v ON_ERROR_STOP=1 -f - \
--     < deploy/ledger-fix-transaction-control.sql
--
-- Idempotent: re-running sets the same three rows to the same values. It RAISES and
-- changes nothing at all if any of the three rows is missing, or if a filename somehow
-- matches more than one row — a ledger it does not recognise is one it must not edit.

DO $fix$
DECLARE
    r RECORD;
    n INTEGER;
BEGIN
    FOR r IN
        SELECT * FROM (VALUES
            ('005_delete_account_fks.sql',
             '2b03f58f9e6d7f0fd2b6537624a217a91993cd2fe600fabf43f21a5f238936e3'),
            ('006_delete_account_share_cascade.sql',
             'ffcdbf54e7893221843e182fb74fbfa0dda8ae667263616731929269df64d00e'),
            ('010_device_id_unique.sql',
             'b052c67e9acc5380defca4884ab0477058981e23e25657350f3fe2e196ac37ca')
        ) AS t(filename, sha256)
    LOOP
        UPDATE schema_migrations
           SET sha256 = r.sha256
         WHERE filename = r.filename;

        GET DIAGNOSTICS n = ROW_COUNT;

        -- Exactly one, or stop. Zero means this database never applied the file, so its
        -- hash is not ours to write; more than one means the ledger is not shaped the way
        -- this script assumes. Either way, guessing is worse than refusing. The whole DO
        -- block is a single statement, so this RAISE rolls back every row above it too.
        IF n <> 1 THEN
            RAISE EXCEPTION
                'expected exactly one ledger row for %, updated % — refusing to guess. '
                'No row has been changed.', r.filename, n;
        END IF;

        RAISE NOTICE 'ledger corrected: %', r.filename;
    END LOOP;
END $fix$;

-- Read back, so the operator sees the result rather than trusting the absence of an
-- error. The three rows above should now show the sha12 values 2b03f58f9e6d,
-- ffcdbf54e789 and b052c67e9acc, and all ten files should still be present.
SELECT filename,
       substring(sha256, 1, 12) AS sha12,
       adopted
  FROM schema_migrations
 ORDER BY filename;
