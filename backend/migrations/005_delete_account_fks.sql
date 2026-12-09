-- 005_delete_account_fks.sql
--
-- Delete Account does not work. 004 repaired the three `reports` actor columns, which
-- closed the attack where a stranger made you permanently undeletable by reporting you.
-- It left five foreign keys to users(id) still NO ACTION, and one of them is
-- calls_sharer_id_fkey. Every user of a voice-support app has had a call, so
-- `DELETE FROM users` — and therefore DELETE /api/v1/users/me — fails for essentially
-- every real account. Measured on PostgreSQL 15 against 001+002+003+004:
--
--   ERROR: update or delete on table "users" violates foreign key constraint
--          "calls_sharer_id_fkey" on table "calls"
--
-- The five: calls.sharer_id, calls.listener_id, feedbacks.by_user_id,
-- audit_logs.user_id, shares.matched_listener_id.
--
-- They do not all get the same treatment, because they are not the same kind of fact.
--
-- calls      — a call row names TWO people. Destroying it would erase the other
--              person's history as a side effect of your deletion, so the row survives
--              and the leaver is anonymised. sharer_id and listener_id are NOT NULL and
--              the product owner chose to keep them so, which rules out SET NULL:
--              ON DELETE SET DEFAULT, with the default being a single permanent
--              tombstone user, is the only mechanism that anonymises the party without
--              dropping the NOT NULL or touching application code.
--              Accepted cost, stated explicitly by the owner: every deleted user
--              collapses into ONE identity here. Two different deleted people are
--              indistinguishable in `calls`. If both parties to a call delete, the row
--              shows the tombstone on both sides.
-- feedbacks  — feedback is about the service, and quality metrics should not move
--              retroactively when someone leaves. The row survives, anonymised.
--              by_user_id loses NOT NULL. Disputed feedback is no longer traceable.
-- audit_logs — this is evidence. An audit entry that CASCADEs away when the subject
--              deletes their account is an audit trail with a hole exactly where it
--              matters. Already nullable, so SET NULL is legal as-is.
-- shares     — matched_listener_id is already nullable. Nothing writes this column
--              today (backend/rest-api/src/modules/shares/ holds only shares.module.ts
--              and the Go side uses Redis `share:` keys), so this is latent rather than
--              live — but the column exists and the constraint blocks, so it is fixed
--              here rather than left as a trap for the first code that writes it.
--
-- Eight further FKs to users(id) were already ON DELETE CASCADE and are untouched:
-- blocks (x2), boundaries, listener_availability, payments, profiles,
-- shares.sharer_id, subscriptions.
--
-- CONSEQUENCE FOR PUBLISHED COPY: call records and feedback now OUTLIVE account
-- deletion in anonymised form. The privacy page's "Deleting your account" section must
-- say so before this ships.

-- No BEGIN/COMMIT in this file: deploy/migrate.sh wraps each migration and its ledger
-- row in ONE transaction (:192-198). A file that commits its own work closes that
-- transaction early and the ledger INSERT lands outside it, which is how a migration
-- becomes applied-but-unrecorded. The runner refuses transaction control unless the
-- file opts out of the wrapper with the marker documented at deploy/migrate.sh:173-179.

-- The tombstone. A real users row, because a foreign key must point at one.
--
-- The nil UUID is deliberate: it is recognisable on sight in a query result, it can
-- never collide with uuid_generate_v4(), and anyone who finds it in production data
-- can search for it. `email` is the only UNIQUE column on users and it is nullable, so
-- this row collides with nothing.
--
-- is_suspended is TRUE so that it can never authenticate even if a token were somehow
-- minted for it: jwt.strategy.ts reads that column and rejects. anonymous is TRUE
-- because it is not a person.
--
-- ON CONFLICT DO NOTHING so that this file is safe to apply to a database where the row
-- somehow already exists. The migration runner applies each file exactly once, so this
-- is belt-and-braces rather than load-bearing.
INSERT INTO users (id, anonymous, is_suspended, suspended_at, suspension_reason)
VALUES (
    '00000000-0000-0000-0000-000000000000',
    TRUE,
    TRUE,
    NOW(),
    'tombstone: not a person. Deleted accounts are repointed here so that call rows '
    'naming two people survive one of them leaving. Never delete this row.'
)
ON CONFLICT (id) DO NOTHING;

COMMENT ON TABLE users IS
    'Accounts. The nil-UUID row is a tombstone, not a person: see 005_delete_account_fks.sql.';

-- calls: anonymise the leaver, keep the row for the other party.
--
-- SET DEFAULT requires the column default to be set FIRST — PostgreSQL evaluates the
-- default at delete time, and a column whose default is NULL would raise a NOT NULL
-- violation instead of the error we are trying to remove.
ALTER TABLE calls ALTER COLUMN sharer_id   SET DEFAULT '00000000-0000-0000-0000-000000000000';
ALTER TABLE calls ALTER COLUMN listener_id SET DEFAULT '00000000-0000-0000-0000-000000000000';

ALTER TABLE calls DROP CONSTRAINT calls_sharer_id_fkey;
ALTER TABLE calls ADD  CONSTRAINT calls_sharer_id_fkey
    FOREIGN KEY (sharer_id) REFERENCES users(id) ON DELETE SET DEFAULT;

ALTER TABLE calls DROP CONSTRAINT calls_listener_id_fkey;
ALTER TABLE calls ADD  CONSTRAINT calls_listener_id_fkey
    FOREIGN KEY (listener_id) REFERENCES users(id) ON DELETE SET DEFAULT;

-- feedbacks: keep the rating, drop the link.
ALTER TABLE feedbacks ALTER COLUMN by_user_id DROP NOT NULL;

ALTER TABLE feedbacks DROP CONSTRAINT feedbacks_by_user_id_fkey;
ALTER TABLE feedbacks ADD  CONSTRAINT feedbacks_by_user_id_fkey
    FOREIGN KEY (by_user_id) REFERENCES users(id) ON DELETE SET NULL;

-- audit_logs: evidence survives the subject. Already nullable.
ALTER TABLE audit_logs DROP CONSTRAINT audit_logs_user_id_fkey;
ALTER TABLE audit_logs ADD  CONSTRAINT audit_logs_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL;

-- shares: latent today, fixed before it becomes live.
ALTER TABLE shares DROP CONSTRAINT shares_matched_listener_id_fkey;
ALTER TABLE shares ADD  CONSTRAINT shares_matched_listener_id_fkey
    FOREIGN KEY (matched_listener_id) REFERENCES users(id) ON DELETE SET NULL;
