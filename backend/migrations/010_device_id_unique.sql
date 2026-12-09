-- 010_device_id_unique.sql
--
-- users.device_id is the whole credential, and nothing stopped two rows sharing one.
--
-- POST /auth/anonymous takes `deviceId` and nothing else (auth/dto/auth.dto.ts:4-11),
-- looks it up with a plain findOne and creates a row when it finds none
-- (auth.service.ts:53-72). 001_init.sql:54 indexed the column but did NOT make it
-- unique, and the lookup has no ORDER BY. So two concurrent first-launches with the
-- same device id both find nothing, both insert, and from then on which account that
-- install signs into is ARBITRARY — decided by whichever row the planner happens to
-- return. One person's history silently splits in two, and half of it becomes
-- unreachable from their own phone.
--
-- SessionManager.kt:118-121 already names this race on the client side ("two screens
-- resuming together both see an expired token... it is two user rows away from being a
-- real bug") and serialises it with a mutex. A mutex in one process does not help two
-- processes, a retry after a timeout, or a reinstall racing a background refresh. The
-- guarantee has to be in the database.
--
-- The privacy notice now tells people their phone has one permanent identity with us.
-- This is what makes that sentence true rather than usually true.
--
-- PARTIAL, because device_id is nullable and a NULL device id is not an identity.
-- PostgreSQL already treats NULLs as distinct in a unique index, so the predicate is
-- not strictly required — it is here so the index does not carry rows it can never
-- constrain, and so the intent is readable without knowing that rule. The nil-UUID
-- tombstone row from 005 has no device_id and is unaffected.

-- No BEGIN/COMMIT in this file: deploy/migrate.sh wraps each migration and its ledger
-- row in ONE transaction (:192-198). A file that commits its own work closes that
-- transaction early and the ledger INSERT lands outside it, which is how a migration
-- becomes applied-but-unrecorded. The runner refuses transaction control unless the
-- file opts out of the wrapper with the marker documented at deploy/migrate.sh:173-179.

-- FAIL LOUDLY RATHER THAN MERGE. If a deployed database already has two accounts
-- sharing a device id, CREATE UNIQUE INDEX would abort with a message naming one
-- duplicate value and nothing else. Deciding what to do about those accounts —
-- whose conversations survive, whose subscription stands — is a product judgement
-- and NOT something a migration should make silently at 3am. This raises first, with
-- the count and the ids, so whoever runs it can see the size of the problem before
-- they touch anything.
DO $$
DECLARE
    dupes INTEGER;
    sample TEXT;
BEGIN
    SELECT count(*), string_agg(DISTINCT device_id, ', ')
      INTO dupes, sample
      FROM (
        SELECT device_id
          FROM users
         WHERE device_id IS NOT NULL
         GROUP BY device_id
        HAVING count(*) > 1
      ) d;

    IF dupes > 0 THEN
        RAISE EXCEPTION
            'cannot make users.device_id unique: % device id(s) are shared by more '
            'than one account. Merge or remove them first, deliberately. Affected: %',
            dupes, left(sample, 500);
    END IF;
END $$;

DROP INDEX idx_users_device_id;

CREATE UNIQUE INDEX idx_users_device_id
    ON users (device_id)
 WHERE device_id IS NOT NULL;

-- The column comment 009 wrote said this identifier resolves one install to one row.
-- That was true of intent and not of the schema. It is now enforced, and the comment
-- says which.
COMMENT ON COLUMN users.device_id IS
    'RETAINED: the identifier your phone generates on first launch and sends every '
    'time it contacts us. It is not a name or a number, but it is permanent, it is '
    'the ONLY credential — POST /auth/anonymous accepts it alone — and since '
    '010_device_id_unique.sql it is UNIQUE, so one phone resolves to exactly one '
    'account rather than arbitrarily to one of several. Survives for the life of the '
    'account and is removed with it.';
