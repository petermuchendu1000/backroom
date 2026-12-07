#!/bin/sh
# Ongero — tests for deploy/migrate.sh, against a real PostgreSQL server.
#
# Run it:
#
#     PGHOST=... PGPORT=... PGUSER=... ./deploy/test-migrations.sh
#
# It needs a server it may create and drop databases on. It does NOT skip when
# one is absent — it fails. A durability test that quietly skips is how a
# durability bug reaches production.
#
# The first case is a RED CONTROL: it asserts that the naive way of applying a
# migration (psql -f, no ON_ERROR_STOP, no transaction) reports SUCCESS while
# leaving the database half-migrated. If that control ever stops failing, every
# green result below it is meaningless and the suite says so.

set -eu

unset CDPATH
HERE=$(cd -- "$(dirname -- "$0")" && pwd)
REPO=$(dirname "$HERE")
MIGRATE="$HERE/migrate.sh"
REAL_MIGRATIONS="$REPO/backend/migrations"

# Every number below that counts migrations is DERIVED from the directory, never
# typed. This suite copies the real migrations directory and writes its own probe
# files into the copy, so a typed count or a typed probe number silently becomes
# wrong the day someone adds a migration — and it does not fail with "the count
# moved", it fails with a dozen unrelated-looking assertions across four cases.
#
# That has now happened twice. Once when 004_conversation_controls.sql was added
# (62 passed became 48 passed / 14 failed), and once when the probes were renumbered
# from 004 to 005 to dodge it — which only moved the collision to the next
# migration, and 005 was the very next one written. A comment saying "keep probe
# numbers ahead of the highest real migration" is a discipline; this is a mechanism.
#
# LC_ALL=C so the glob below and migrate.sh agree on order: migrate.sh applies in
# C-collation filename order, and a suite that enumerated them differently would
# assert against a sequence the runner never produces.
LC_ALL=C
export LC_ALL

REAL_FILES=""
REAL_N=0
REAL_MAX=0
for _f in "$REAL_MIGRATIONS"/[0-9][0-9][0-9]_*.sql; do
  [ -e "$_f" ] || continue
  _b=${_f##*/}
  REAL_FILES="$REAL_FILES $_b"
  REAL_N=$((REAL_N + 1))
  _n=${_b%%_*}
  # Strip leading zeros by hand: $((008)) is an octal error in POSIX sh.
  while : ; do
    case $_n in 0?*) _n=${_n#0} ;; *) break ;; esac
  done
  [ "$_n" -gt "$REAL_MAX" ] && REAL_MAX=$_n
done
[ "$REAL_N" -gt 0 ] || { printf 'no migrations found in %s\n' "$REAL_MIGRATIONS" >&2; exit 1; }

# A number no real migration has, so a probe written into a copy of the real
# directory can never collide with one.
PROBE=$(printf '%03d' $((REAL_MAX + 1)))

# The ledger string ledger_in should return when the first $1 files were adopted
# (recorded as already-present) and every later one was applied.
expect_ledger() {
  _want=$1; _i=0; _out=""
  for _lf in $REAL_FILES; do
    _i=$((_i + 1))
    if [ "$_i" -le "$_want" ]; then _v=true; else _v=false; fi
    if [ -z "$_out" ]; then _out="$_lf:$_v"; else _out="$_out,$_lf:$_v"; fi
  done
  printf '%s' "$_out"
}

WORK="${TMPDIR:-/tmp}/ongero-migrate-tests.$$"
mkdir -p "$WORK"
trap 'rm -rf "$WORK"' EXIT INT TERM

pass=0
fail=0

ok()   { printf '  \033[32mPASS\033[0m %s\n' "$1"; pass=$((pass + 1)); }
no()   { printf '  \033[31mFAIL\033[0m %s\n' "$1"; fail=$((fail + 1)); }
head_() { printf '\n\033[1m%s\033[0m\n' "$1"; }

check() { # check <description> <expected> <actual>
  if [ "$2" = "$3" ]; then ok "$1"; else no "$1 — expected [$2], got [$3]"; fi
}

contains() { # contains <description> <needle> <haystack>
  case "$3" in
    *"$2"*) ok "$1" ;;
    *)      no "$1 — [$2] not found in output" ;;
  esac
}

absent() { # absent <description> <needle> <haystack>
  case "$3" in
    *"$2"*) no "$1 — [$2] WAS present in output" ;;
    *)      ok "$1" ;;
  esac
}

# ------------------------------------------------------------- server check
if ! psql -v ON_ERROR_STOP=1 -d postgres -tAc 'SELECT 1' >/dev/null 2>&1; then
  printf 'FATAL: no PostgreSQL server reachable as %s@%s:%s\n' \
    "${PGUSER:-?}" "${PGHOST:-?}" "${PGPORT:-5432}" >&2
  printf 'These tests require one. Refusing to skip.\n' >&2
  exit 1
fi

SERVER_VERSION=$(psql -d postgres -tAc 'SHOW server_version')
printf 'PostgreSQL %s\n' "$SERVER_VERSION"
case "$SERVER_VERSION" in
  15.*) printf 'matches the deployed major version (postgres:15-alpine)\n' ;;
  *)    printf '\033[33mWARNING: deployed stack runs postgres:15-alpine; this is %s\033[0m\n' "$SERVER_VERSION" ;;
esac

DBN=0
newdb() { # newdb -> echoes a fresh database name
  DBN=$((DBN + 1))
  name="mig_test_$$_$DBN"
  psql -v ON_ERROR_STOP=1 -d postgres -q -c "DROP DATABASE IF EXISTS $name" >/dev/null 2>&1
  psql -v ON_ERROR_STOP=1 -d postgres -q -c "CREATE DATABASE $name" >/dev/null
  printf '%s' "$name"
}

dropdb_() { psql -d postgres -q -c "DROP DATABASE IF EXISTS $1" >/dev/null 2>&1 || true; }

run_migrate() { # run_migrate <db> <migrations_dir> -> prints output, sets RC
  db=$1; dir=$2
  set +e
  OUT=$(PGDATABASE="$db" MIGRATIONS_DIR="$dir" MIGRATE_WAIT_SECONDS=5 sh "$MIGRATE" 2>&1)
  RC=$?
  set -e
}

tables_in() { # tables_in <db> -> comma-separated
  psql -v ON_ERROR_STOP=1 -d "$1" -tAc \
    "SELECT coalesce(string_agg(table_name, ',' ORDER BY table_name), '(none)')
       FROM information_schema.tables WHERE table_schema='public'"
}

ledger_in() { # ledger_in <db> -> "filename:adopted,..."
  psql -v ON_ERROR_STOP=1 -d "$1" -tAc \
    "SELECT coalesce(string_agg(filename || ':' || adopted, ',' ORDER BY filename), '(empty)')
       FROM schema_migrations"
}

# =====================================================================
head_ "0. RED CONTROL — the naive path reports success while half-failing"
# =====================================================================
# This is the hazard migrate.sh exists to remove. If this case stops behaving
# badly, the tests below prove nothing.
db=$(newdb)
cat > "$WORK/halffail.sql" <<'SQL'
CREATE TABLE control_a (i int);
SELECT 1/0;
CREATE TABLE control_b (i int);
SQL

set +e
psql -q -d "$db" -f "$WORK/halffail.sql" >/dev/null 2>&1
naive_rc=$?
set -e
check "naive 'psql -f' exits 0 despite the error (this is the trap)" "0" "$naive_rc"
check "...and leaves the database half-migrated" "control_a,control_b" "$(tables_in "$db")"

db2=$(newdb)
set +e
psql -q -d "$db2" -v ON_ERROR_STOP=1 --single-transaction -f "$WORK/halffail.sql" >/dev/null 2>&1
safe_rc=$?
set -e
if [ "$safe_rc" -ne 0 ]; then
  ok "ON_ERROR_STOP + --single-transaction reports failure (exit $safe_rc)"
else
  no "ON_ERROR_STOP + --single-transaction reported SUCCESS — the fix does not work"
fi
check "...and rolls the whole file back" "(none)" "$(tables_in "$db2")"
dropdb_ "$db"; dropdb_ "$db2"

# =====================================================================
head_ "1. An empty database gets the whole schema"
# =====================================================================
db=$(newdb)
run_migrate "$db" "$REAL_MIGRATIONS"
check "exits 0" "0" "$RC"
contains "reports $REAL_N applied" "$REAL_N applied" "$OUT"
check "ledger records all $REAL_N as run, not adopted" \
  "$(expect_ledger 0)" "$(ledger_in "$db")"
t=$(tables_in "$db")
contains "users exists" "users" "$t"
contains "payments exists" "payments" "$t"
check "003's column is present" "t" \
  "$(psql -tAc "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_name='payments' AND column_name='provider')" -d "$db")"

# =====================================================================
head_ "2. Running it again changes nothing"
# =====================================================================
before=$(psql -d "$db" -tAc "SELECT string_agg(filename || applied_at::text, '|' ORDER BY filename) FROM schema_migrations")
run_migrate "$db" "$REAL_MIGRATIONS"
check "exits 0" "0" "$RC"
contains "reports 0 applied" "0 applied" "$OUT"
contains "reports $REAL_N already current" "$REAL_N already current" "$OUT"
after=$(psql -d "$db" -tAc "SELECT string_agg(filename || applied_at::text, '|' ORDER BY filename) FROM schema_migrations")
check "no ledger row was rewritten" "$before" "$after"
dropdb_ "$db"

# =====================================================================
head_ "3. A database initdb.d already built is adopted, never re-run"
# =====================================================================
# This is the real production case: postgres_data already exists, the three
# pre-ledger files ran when the volume was created, and there is no ledger.
# Re-running 001_init.sql here would fail — its CREATE TYPE statements are
# unguarded. Only those three are in migrate.sh's LEGACY list, and that list is
# closed, so every later migration must be APPLIED here rather than adopted —
# which is the other half of what this case proves.
db=$(newdb)
for f in 001_init.sql 002_mpesa_payments.sql 003_payment_gateways.sql; do
  psql -v ON_ERROR_STOP=1 -q -d "$db" -f "$REAL_MIGRATIONS/$f" >/dev/null
done
run_migrate "$db" "$REAL_MIGRATIONS"
check "exits 0" "0" "$RC"
contains "reports 3 adopted" "3 adopted" "$OUT"
contains "applies the post-ledger migrations instead of adopting them" "$((REAL_N - 3)) applied" "$OUT"
check "ledger marks the three pre-ledger files adopted, the rest applied" \
  "$(expect_ledger 3)" "$(ledger_in "$db")"
contains "says it did not run them" "not run" "$OUT"
dropdb_ "$db"

# =====================================================================
head_ "4. A half-built database is completed, not refused"
# =====================================================================
# Only 001_init.sql ran. 002 and 003 are re-runnable (IF NOT EXISTS, DO/EXCEPTION),
# so the right answer is to adopt 001_init.sql and apply everything after it.
db=$(newdb)
psql -v ON_ERROR_STOP=1 -q -d "$db" -f "$REAL_MIGRATIONS/001_init.sql" >/dev/null
run_migrate "$db" "$REAL_MIGRATIONS"
check "exits 0" "0" "$RC"
contains "adopts exactly one" "1 adopted" "$OUT"
contains "applies everything after 001" "$((REAL_N - 1)) applied" "$OUT"
check "001_init.sql adopted, the rest applied" \
  "$(expect_ledger 1)" "$(ledger_in "$db")"
check "payments table now exists" "t" \
  "$(psql -tAc "SELECT to_regclass('public.payments') IS NOT NULL" -d "$db")"
dropdb_ "$db"

# =====================================================================
head_ "5. Editing an applied migration stops the deploy"
# =====================================================================
db=$(newdb)
cp -r "$REAL_MIGRATIONS" "$WORK/m5"
run_migrate "$db" "$WORK/m5"
check "first run succeeds" "0" "$RC"
printf '\n-- an innocent-looking edit\n' >> "$WORK/m5/002_mpesa_payments.sql"
run_migrate "$db" "$WORK/m5"
if [ "$RC" -ne 0 ]; then ok "second run refuses (exit $RC)"; else no "second run ACCEPTED an edited migration"; fi
contains "names the file" "002_mpesa_payments.sql" "$OUT"
contains "says the contents changed" "contents have changed" "$OUT"
contains "offers the deliberate correction" "UPDATE schema_migrations" "$OUT"
dropdb_ "$db"

# =====================================================================
head_ "6. A new migration is picked up and recorded"
# =====================================================================
db=$(newdb)
cp -r "$REAL_MIGRATIONS" "$WORK/m6"
run_migrate "$db" "$WORK/m6"
check "baseline run succeeds" "0" "$RC"
# $PROBE, computed at the top of this file: these probes go into a copy of the
# REAL migrations directory, and migrate.sh refuses two files with the same number
# (case 9a is the test for that refusal). A probe numbered the same as a real
# migration would not test "a new migration is picked up" — it would test the
# duplicate-number refusal, from the wrong case, and take a dozen other assertions
# down with it.
cat > "$WORK/m6/${PROBE}_chat_probe.sql" <<'SQL'
CREATE TABLE chat_probe (id UUID PRIMARY KEY DEFAULT uuid_generate_v4());
SQL
run_migrate "$db" "$WORK/m6"
check "exits 0" "0" "$RC"
contains "applies exactly one" "1 applied" "$OUT"
check "the new table exists" "t" \
  "$(psql -tAc "SELECT to_regclass('public.chat_probe') IS NOT NULL" -d "$db")"
check "and only it was added to the ledger" "$((REAL_N + 1))" \
  "$(psql -d "$db" -tAc 'SELECT count(*) FROM schema_migrations')"
dropdb_ "$db"

# =====================================================================
head_ "7. A failing migration leaves nothing behind"
# =====================================================================
db=$(newdb)
cp -r "$REAL_MIGRATIONS" "$WORK/m7"
cat > "$WORK/m7/${PROBE}_broken.sql" <<'SQL'
CREATE TABLE should_not_survive (i int);
SELECT 1/0;
SQL
run_migrate "$db" "$WORK/m7"
# `$RC -ne 0` alone passes on ANY non-zero exit, from any cause — including a run
# that died before it ever reached this probe, in which case the three assertions
# below all pass for the wrong reason (no table because nothing ran, no ledger row
# because nothing ran). So the failure is attributed to the probe before anything
# is concluded from its absence.
if [ "$RC" -ne 0 ]; then ok "refuses (exit $RC)"; else no "reported SUCCESS on a broken migration"; fi
contains "and the failure is this probe's, not something earlier" "${PROBE}_broken.sql failed" "$OUT"
contains "for the reason the probe contains" "division by zero" "$OUT"
check "the failed migration's table does not exist" "f" \
  "$(psql -tAc "SELECT to_regclass('public.should_not_survive') IS NOT NULL" -d "$db")"
check "and it has no ledger row" "0" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM schema_migrations WHERE filename='${PROBE}_broken.sql'")"
check "the $REAL_N that came before it did commit" "$REAL_N" \
  "$(psql -d "$db" -tAc 'SELECT count(*) FROM schema_migrations')"
contains "says nothing needs undoing" "nothing needs undoing" "$OUT"

# fix it and re-run — the retry must work without manual cleanup
cat > "$WORK/m7/${PROBE}_broken.sql" <<'SQL'
CREATE TABLE now_fixed (i int);
SQL
run_migrate "$db" "$WORK/m7"
check "a corrected re-run succeeds with no manual cleanup" "0" "$RC"
check "and applies it" "t" \
  "$(psql -tAc "SELECT to_regclass('public.now_fixed') IS NOT NULL" -d "$db")"
dropdb_ "$db"

# =====================================================================
head_ "7a. The migration and its ledger row commit together"
# =====================================================================
# migrate.sh claims a crash can never leave a migration applied but unrecorded,
# because the INSERT is fed to the same psql invocation as the migration body.
# A crash is awkward to stage; a ledger INSERT that fails is not, and it proves
# the same thing — if the two were separate statements the table below would
# survive the failed INSERT.
db=$(newdb)
cp -r "$REAL_MIGRATIONS" "$WORK/m7a"
run_migrate "$db" "$WORK/m7a"
check "baseline run succeeds" "0" "$RC"
psql -v ON_ERROR_STOP=1 -q -d "$db" -c \
  "ALTER TABLE schema_migrations ADD CONSTRAINT no_probe CHECK (filename <> '${PROBE}_atomic_probe.sql')" >/dev/null
cat > "$WORK/m7a/${PROBE}_atomic_probe.sql" <<'SQL'
CREATE TABLE atomic_probe (i int);
SQL
run_migrate "$db" "$WORK/m7a"
if [ "$RC" -ne 0 ]; then ok "a rejected ledger row fails the run (exit $RC)"; else no "the run succeeded despite the ledger INSERT being rejected"; fi
# Attribution, for the same reason as case 7 and more sharply here: this case's
# whole claim is that the ledger INSERT and the migration body share a transaction.
# A non-zero exit from any OTHER cause makes `atomic_probe` absent too, so without
# naming the CHECK violation the assertion below proves only that the file did not
# run — which is what it was measured doing in two earlier red states.
contains "because the ledger INSERT was rejected" "no_probe" "$OUT"
contains "by the check constraint, not by the migration body" "check constraint" "$OUT"
check "and the migration it belongs to was rolled back with it" "f" \
  "$(psql -tAc "SELECT to_regclass('public.atomic_probe') IS NOT NULL" -d "$db")"
dropdb_ "$db"

# =====================================================================
head_ "8. ALTER TYPE ... ADD VALUE and its use in one migration"
# =====================================================================
# PostgreSQL refuses to use a new enum value in the transaction that added it.
# A file that needs both halves declares no-transaction; one that does not must
# still work inside the wrapper.
db=$(newdb)
mkdir -p "$WORK/m8"
cat > "$WORK/m8/001_enum.sql" <<'SQL'
CREATE TYPE mood AS ENUM ('ok');
SQL
cat > "$WORK/m8/002_add_and_use.sql" <<'SQL'
-- migrate: no-transaction
ALTER TYPE mood ADD VALUE IF NOT EXISTS 'great';
CREATE TABLE feelings (m mood NOT NULL DEFAULT 'great');
SQL
run_migrate "$db" "$WORK/m8"
check "exits 0" "0" "$RC"
contains "honours the declaration" "no-transaction" "$OUT"
check "the table using the new value exists" "t" \
  "$(psql -tAc "SELECT to_regclass('public.feelings') IS NOT NULL" -d "$db")"
check "both are recorded" "2" "$(psql -d "$db" -tAc 'SELECT count(*) FROM schema_migrations')"

# the same file WITHOUT the declaration must fail, proving the marker is doing
# the work rather than the behaviour being automatic
db2=$(newdb)
mkdir -p "$WORK/m8b"
cp "$WORK/m8/001_enum.sql" "$WORK/m8b/"
grep -v 'migrate: no-transaction' "$WORK/m8/002_add_and_use.sql" > "$WORK/m8b/002_add_and_use.sql"
run_migrate "$db2" "$WORK/m8b"
if [ "$RC" -ne 0 ]; then ok "without the marker it fails (exit $RC) — the marker is load-bearing"; else no "it succeeded without the marker; case 8 proves nothing"; fi
dropdb_ "$db"; dropdb_ "$db2"

# =====================================================================
head_ "9. An empty migrations directory is refused, not reported as success"
# =====================================================================
db=$(newdb)
mkdir -p "$WORK/m9"
run_migrate "$db" "$WORK/m9"
if [ "$RC" -ne 0 ]; then ok "refuses (exit $RC)"; else no "reported success having applied nothing"; fi
contains "says why" "refusing to report success" "$OUT"

run_migrate "$db" "$WORK/does-not-exist"
if [ "$RC" -ne 0 ]; then ok "a missing directory is refused too (exit $RC)"; else no "a missing directory reported success"; fi
dropdb_ "$db"

# =====================================================================
head_ "9a. Order must be in the filename, and unambiguous"
# =====================================================================
# The original schema file was called init.sql and sorted LAST in C collation,
# so the first version of this runner tried to apply 002 before it. Only the
# docker-compose initdb.d rename knew the real order. These two checks are what
# stop that recurring, and they are the reason the apply order does not depend
# on the container's locale.
db=$(newdb)
mkdir -p "$WORK/m9a"
cp "$REAL_MIGRATIONS"/*.sql "$WORK/m9a/"
cp "$WORK/m9a/003_payment_gateways.sql" "$WORK/m9a/later.sql"
run_migrate "$db" "$WORK/m9a"
if [ "$RC" -ne 0 ]; then ok "an unnumbered migration is refused (exit $RC)"; else no "an unnumbered migration was accepted"; fi
contains "names the offending file" "later.sql" "$OUT"
contains "says where order must live" "Order has to live in the filename" "$OUT"
check "nothing was applied — it refuses before touching the database" "f" \
  "$(psql -tAc "SELECT to_regclass('public.schema_migrations') IS NOT NULL AND EXISTS(SELECT 1 FROM schema_migrations)" -d "$db")"
rm "$WORK/m9a/later.sql"

cp "$WORK/m9a/003_payment_gateways.sql" "$WORK/m9a/003_duplicate_number.sql"
run_migrate "$db" "$WORK/m9a"
if [ "$RC" -ne 0 ]; then ok "two migrations with the same number are refused (exit $RC)"; else no "a duplicate migration number was accepted"; fi
contains "says which number clashes" "numbered 003" "$OUT"
rm "$WORK/m9a/003_duplicate_number.sql"

run_migrate "$db" "$WORK/m9a"
check "and the same directory, once corrected, applies cleanly" "0" "$RC"
dropdb_ "$db"

# =====================================================================
head_ "9b. Delete Account: nothing in the schema blocks deleting a user"
# =====================================================================
# DELETE /api/v1/users/me is only as good as the foreign keys pointing at
# users(id). Two separate defects have shipped here already: the `reports` actor
# columns let a stranger make you permanently undeletable by reporting you, and
# calls_sharer_id_fkey then made deletion impossible for anyone who had ever had
# a call — which is every user of a voice-support app. Neither was caught by the
# service tests, because those mock the repository and never touch a constraint.
#
# The last assertion in this case used to select only constraints whose confrelid
# is `users`, on the reasoning that a delete can only be blocked by something
# pointing at the row being deleted. That is false, and it hid a third defect for
# a whole commit. shares_sharer_id_fkey is ON DELETE CASCADE, so deleting a user
# deletes their shares; calls_share_id_fkey pointed at `shares` with NO ACTION, so
# a call born from one of those shares blocked the delete ONE HOP AWAY from any
# constraint naming `users`. Measured: a SHARER who had a call could not be
# deleted after 005, while a LISTENER could — and this case passed, because its
# fixture gave the share to the other user and left the call's share_id NULL,
# which is the single combination that avoids the blocker.
#
# So the fixture below now gives the LEAVER the share, and points the call at it.
# And the guard is behavioural: the delete either works or it does not. A
# constraint-name query can only ever assert the absence of the blockers someone
# already thought of.
db=$(newdb)
run_migrate "$db" "$REAL_MIGRATIONS"
check "baseline run succeeds" "0" "$RC"

psql -v ON_ERROR_STOP=1 -q -d "$db" >/dev/null <<'SQL'
INSERT INTO users (id) VALUES
  ('11111111-1111-1111-1111-111111111111'),
  ('22222222-2222-2222-2222-222222222222');
-- The leaver OWNS this share, and the call carries its share_id. That is the live
-- shape: hub.go's handlePreviewAccept writes share_id onto the call it creates.
-- With the share owned by the other user, or share_id left NULL, the cascade into
-- `shares` never fires and calls_share_id_fkey is never exercised.
INSERT INTO shares (id, sharer_id, topic, tone, preview_text, duration_minutes, matched_listener_id)
  VALUES ('99999999-9999-9999-9999-999999999999',
          '11111111-1111-1111-1111-111111111111','t','calm','p',5,
          '22222222-2222-2222-2222-222222222222');
INSERT INTO calls (share_id, sharer_id, listener_id)
  VALUES ('99999999-9999-9999-9999-999999999999',
          '11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222');
INSERT INTO feedbacks (call_id, by_user_id, rating)
  SELECT id, '11111111-1111-1111-1111-111111111111', 'helped' FROM calls LIMIT 1;
INSERT INTO audit_logs (event_type, user_id)
  VALUES ('test.event', '11111111-1111-1111-1111-111111111111');
-- A second share, owned by the OTHER user and matched to the leaver, so the
-- shares.matched_listener_id SET NULL that 005 added is still exercised.
INSERT INTO shares (sharer_id, topic, tone, preview_text, duration_minutes, matched_listener_id)
  VALUES ('22222222-2222-2222-2222-222222222222','t','calm','p',5,'11111111-1111-1111-1111-111111111111');
INSERT INTO reports (reporter_user_id, reported_user_id, reason)
  VALUES ('22222222-2222-2222-2222-222222222222','11111111-1111-1111-1111-111111111111','other');
SQL
seed_rc=$?
# The seed must be asserted before anything is measured: if it silently failed, every
# count below would read zero and the case would pass having tested nothing.
check "the fixture actually inserted" "0" "$seed_rc"
check "one call, one feedback, one audit row, two shares, one report" "1,1,1,2,1" \
  "$(psql -d "$db" -tAc "SELECT (SELECT count(*) FROM calls) || ',' || (SELECT count(*) FROM feedbacks) || ',' || (SELECT count(*) FROM audit_logs WHERE event_type='test.event') || ',' || (SELECT count(*) FROM shares) || ',' || (SELECT count(*) FROM reports)")"
check "and the call really is linked to the leaver's own share" "t" \
  "$(psql -d "$db" -tAc "SELECT share_id='99999999-9999-9999-9999-999999999999' FROM calls")"

# In an `if`, not bare: this file runs under `set -eu` (:17), and the whole point of
# this case is that the DELETE fails when the schema is wrong. A bare failing command
# would kill the script, so the case would take the trailer and every later case down
# with it instead of printing one FAIL line.
#
# The error is captured rather than discarded, so a FAIL says which constraint
# blocked instead of only that something did. That is the difference between this
# case naming the next defect and this case saying "cannot be deleted".
set +e
DEL_OUT=$(psql -v ON_ERROR_STOP=1 -q -d "$db" \
            -c "DELETE FROM users WHERE id='11111111-1111-1111-1111-111111111111'" 2>&1)
DEL_RC=$?
set -e
if [ "$DEL_RC" -eq 0 ]; then ok "the user can be deleted at all"
else no "a user with a call, feedback, audit entry, share and report cannot be deleted — $(printf '%s' "$DEL_OUT" | tr '\n' ' ')"; fi

check "the call row survives, with the leaver anonymised and the peer untouched" "t" \
  "$(psql -d "$db" -tAc "SELECT sharer_id='00000000-0000-0000-0000-000000000000' AND listener_id='22222222-2222-2222-2222-222222222222' FROM calls")"
check "the call outlived the share it came from, with the link nulled" "t" \
  "$(psql -d "$db" -tAc "SELECT share_id IS NULL FROM calls")"
check "the leaver's own share is gone, as the pre-existing cascade intends" "0" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM shares WHERE id='99999999-9999-9999-9999-999999999999'")"
check "the feedback survives with its author nulled" "t" \
  "$(psql -d "$db" -tAc "SELECT by_user_id IS NULL FROM feedbacks")"
check "the audit entry survives with its actor nulled" "t" \
  "$(psql -d "$db" -tAc "SELECT user_id IS NULL FROM audit_logs WHERE event_type='test.event'")"
check "the other user's share survives with its match nulled" "t" \
  "$(psql -d "$db" -tAc "SELECT matched_listener_id IS NULL FROM shares WHERE sharer_id='22222222-2222-2222-2222-222222222222'")"
check "the report survives with the reported user nulled" "t" \
  "$(psql -d "$db" -tAc "SELECT reported_user_id IS NULL AND reporter_user_id IS NOT NULL FROM reports")"

# Not "no FK to users is blocking" — that query is what missed calls_share_id_fkey.
# This walks the delete OUTWARDS: start at users, follow every FK whose delete
# action actually removes the child row (CASCADE only; SET NULL and SET DEFAULT
# leave the child in place and so propagate nothing), and report any NO ACTION or
# RESTRICT constraint pointing at any table that delete can reach. That is the set
# of constraints a DELETE FROM users can be stopped by, at any depth.
check "no foreign key reachable from deleting a user is left blocking" "" \
  "$(psql -d "$db" -tAc "
WITH RECURSIVE reachable(rel) AS (
    SELECT 'users'::regclass
  UNION
    SELECT c.conrelid
      FROM pg_constraint c JOIN reachable r ON c.confrelid = r.rel
     WHERE c.contype = 'f' AND c.confdeltype = 'c'
)
SELECT string_agg(c.conname || ' (on ' || c.conrelid::regclass || ' -> ' || c.confrelid::regclass || ')', ', ' ORDER BY c.conname)
  FROM pg_constraint c
  JOIN reachable r ON c.confrelid = r.rel
 WHERE c.contype = 'f' AND c.confdeltype IN ('a','r')")"

# The tombstone exists, cannot authenticate, and cannot itself be deleted while a
# call still points at it — deleting it would try to set the default to the row
# being removed.
check "the tombstone is present and suspended" "t" \
  "$(psql -d "$db" -tAc "SELECT is_suspended FROM users WHERE id='00000000-0000-0000-0000-000000000000'")"
if psql -q -d "$db" -c "DELETE FROM users WHERE id='00000000-0000-0000-0000-000000000000'" >/dev/null 2>&1
then no "the tombstone was deleted, leaving call rows pointing at nothing"
else ok "the tombstone cannot be deleted out from under the rows that point at it"; fi
dropdb_ "$db"

# =====================================================================
head_ "10. The password is never printed"
# =====================================================================
# The password under test has to be the one the server actually accepts. An
# earlier version passed a made-up canary, which worked against a local cluster
# started with --auth=trust and failed in CI against scram-sha-256 — and when
# the run failed, the two redaction assertions passed VACUOUSLY, because a
# script that printed nothing at all had certainly not printed the password.
# So: use the real one, and require the run to succeed before believing the
# absence means anything.
SECRET="${PGPASSWORD:-}"
HOW="the real PGPASSWORD"
if [ -z "$SECRET" ]; then
  # A trust-auth server ignores the value, so any non-empty string exercises
  # the same code path. Still worth asserting: it is what gets echoed if
  # where_am_i() is ever changed to print the whole connection string. But say
  # so, because it is the weaker of the two checks and the stronger one is the
  # whole reason this case exists.
  SECRET="canary-not-printed-$$"
  HOW="an invented canary — PGPASSWORD is unset, so this server is not asking for one"
fi

db=$(newdb)
set +e
OUT=$(PGDATABASE="$db" PGPASSWORD="$SECRET" MIGRATIONS_DIR="$REAL_MIGRATIONS" \
      MIGRATE_WAIT_SECONDS=5 sh "$MIGRATE" 2>&1)
RC=$?
set -e
check "run succeeds" "0" "$RC"
if [ "$RC" -eq 0 ]; then
  absent "the password does not appear in the output ($HOW)" "$SECRET" "$OUT"
  contains "the connection is reported redacted" "@" "$OUT"
else
  no "cannot judge redaction: the run failed, so its silence proves nothing"
fi
dropdb_ "$db"

# =====================================================================
printf '\n\033[1m%d passed, %d failed\033[0m\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
