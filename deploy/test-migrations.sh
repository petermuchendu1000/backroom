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
head_ "7b. A migration may not carry its own transaction control"
# =====================================================================
# 7a proves the ledger row and the migration body share a transaction — but its probe
# is a bare CREATE TABLE. It never exercised the one shape that BREAKS the guarantee,
# so it passed while THREE SHIPPED migrations violated it: 005, 006 and 010 each
# carried BEGIN; ... COMMIT;.
#
# MEASURED on the unguarded runner, PostgreSQL 15.20, with a probe file of
# `BEGIN; CREATE TABLE early_commit_probe (i int); COMMIT; SELECT 1 / 0;`:
#
#   [migrate] FATAL: ... failed and was rolled back. The database is unchanged by it
#             and the ledger has no row for it ... nothing needs undoing.
#   \dt    -> early_commit_probe    (it survived)
#   ledger -> 0 rows
#
# Every clause of that message was false, and the re-run it invites would die on
# CREATE TABLE ... already exists. The file's COMMIT closed the wrapper psql had
# opened, so the appended ledger INSERT ran in autocommit and the advisory lock taken
# with pg_advisory_xact_lock was released before the file finished.
#
# Asserted as BEHAVIOUR rather than as a list of known-bad filenames. Three earlier
# guards in this project were each written as a name enumeration and each turned out
# blind to the thing it was meant to catch; 7a was the fourth.
db=$(newdb)
mkdir -p "$WORK/m7b"
cat > "$WORK/m7b/${PROBE}_early_commit.sql" <<'SQL'
BEGIN;
CREATE TABLE early_commit_probe (i int);
COMMIT;
SELECT 1 / 0;
SQL
run_migrate "$db" "$WORK/m7b"
if [ "$RC" -ne 0 ]; then ok "a migration carrying BEGIN/COMMIT is refused (exit $RC)"; else no "a migration carrying BEGIN/COMMIT was accepted"; fi
contains "and the refusal says what is wrong with it" "carries its own transaction control" "$OUT"
check "it refused before opening a connection: no ledger table" "f" \
  "$(psql -tAc "SELECT to_regclass('public.schema_migrations') IS NOT NULL" -d "$db")"
check "and the early-committed table was never created" "f" \
  "$(psql -tAc "SELECT to_regclass('public.early_commit_probe') IS NOT NULL" -d "$db")"

# The escape hatch has to keep working, or a migration that genuinely cannot run
# inside a transaction would have no way to ship. Same file, one declaration added.
{ printf -- '-- migrate: no-transaction\n'; cat "$WORK/m7b/${PROBE}_early_commit.sql"; } \
  > "$WORK/m7b/declared.tmp"
mv "$WORK/m7b/declared.tmp" "$WORK/m7b/${PROBE}_early_commit.sql"
run_migrate "$db" "$WORK/m7b"
absent "a file declaring no-transaction is not caught by the guard" "carries its own transaction control" "$OUT"
contains "it takes the no-transaction path instead" "no-transaction: declared by the file" "$OUT"
contains "and ITS failure admits the database may be partly changed" "may be partly changed by it" "$OUT"
dropdb_ "$db"

# Regression over the real directory, by scanning it rather than naming files, so a
# migration added tomorrow is covered on the day it lands rather than the day someone
# remembers to extend a list.
txctl_bad=""
for _f in $REAL_FILES; do
  _p="$REAL_MIGRATIONS/$_f"
  if grep -q '^-- *migrate: *no-transaction' "$_p"; then continue; fi
  if grep -q -i -E '^[[:space:]]*(BEGIN|COMMIT|ROLLBACK|START[[:space:]]+TRANSACTION)[[:space:]]*;' "$_p"; then
    txctl_bad="$txctl_bad $_f"
  fi
done
check "no shipped migration carries unmarked transaction control" "" "$txctl_bad"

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
# Stronger than this used to be, and deliberately. The old form allowed the ledger
# table to EXIST as long as it held no rows, because ensure_ledger ran before the
# directory was validated. The runner now validates the directory first and connects
# afterwards, so a refused directory leaves no ledger table at all. The old assertion
# could not even be evaluated against that: EXISTS(SELECT 1 FROM schema_migrations)
# fails to plan when the table is absent, so psql returned nothing instead of 'f'.
check "nothing was applied — it refuses before opening a connection" "f" \
  "$(psql -tAc "SELECT to_regclass('public.schema_migrations') IS NOT NULL" -d "$db")"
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

# set +e AROUND THE HEREDOC, NOT JUST THE CAPTURE AFTER IT.
#
# This file runs under `set -eu` (:17), which makes a bare failing command kill the
# script. MEASURED, by adding a non-existent column to the audit_logs insert below:
# the suite exited 3 having printed 64 PASS lines instead of 145, ZERO FAIL lines, no
# trailer at all, and never printed `check "the fixture actually inserted"` — the one
# line written to make this fixture attributable was the one line that could not run,
# because `seed_rc=$?` is unreachable when set -e has already killed the shell. Case
# 9c below was fixed for exactly this and 9b was not. 81 of the suite's checks, the
# whole conversation-schema case among them, sit downstream of this heredoc.
set +e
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
set -e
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
head_ "9c. The conversation schema that 007_chat_threads.sql adds"
# =====================================================================
# 007 is the one file in this repository allowed to create conversation DDL, so
# every claim RULING-F1 makes about its shape is asserted here against a real
# PostgreSQL 15 rather than reviewed by reading.
#
# Two helpers, defined here because every statement they run is one this case
# EXPECTS to fail. Under `set -eu` (:17) a bare failing command kills the script:
# no FAIL line, no trailer, and every later case silently never runs. That exact
# mistake has already happened in this file once (see the note in case 9b), so the
# psql call is bracketed by `set +e`/`set -e` and its status captured.
#
# No `|| true` and no `2>/dev/null`: the error text is the evidence that the
# constraint which fired is the one named. Discarding it would turn "some other
# constraint fired" into a pass, which is how a schema test proves nothing.
sql_fails() { # sql_fails <description> <sqlstate> <db> <sql>
  set +e
  _sf_out=$(psql -v ON_ERROR_STOP=1 -q -v VERBOSITY=verbose -d "$3" -c "$4" 2>&1)
  _sf_rc=$?
  set -e
  if [ "$_sf_rc" -eq 0 ]; then
    no "$1 — the statement SUCCEEDED, so the constraint did not fire"
    return 0
  fi
  case "$_sf_out" in
    *"$2"*) ok "$1 (SQLSTATE $2)" ;;
    *)      no "$1 — it failed, but not with $2: $(printf '%s' "$_sf_out" | tr '\n' ' ')" ;;
  esac
}

sql_ok() { # sql_ok <description> <db> <sql>
  set +e
  _so_out=$(psql -v ON_ERROR_STOP=1 -q -v VERBOSITY=verbose -d "$2" -c "$3" 2>&1)
  _so_rc=$?
  set -e
  if [ "$_so_rc" -eq 0 ]; then ok "$1"
  else no "$1 — exit $_so_rc: $(printf '%s' "$_so_out" | tr '\n' ' ')"; fi
}

CU_A='a0000000-0000-4000-8000-000000000001'
CU_B='b0000000-0000-4000-8000-000000000002'
CU_CALL='c0000000-0000-4000-8000-000000000001'

db=$(newdb)
run_migrate "$db" "$REAL_MIGRATIONS"
check "baseline run succeeds" "0" "$RC"
check "007's conversations table exists" "t" \
  "$(psql -tAc "SELECT to_regclass('public.conversations') IS NOT NULL" -d "$db")"

# ---------------------------------------------- F1: the contested column shapes
#
# keep_deadline NULLABLE WITH NO DEFAULT is the single most consequential line in
# 007. MEASURED against the draft that declares it NOT NULL: POST /conversations
# raises 23502 and `SELECT count(*) FROM conversations` is 0 — no conversation is
# ever created and the feature is dead on arrival. This assertion is what stops
# that being reintroduced by someone who reads NOT NULL as the safer choice.
check "keep_deadline is nullable with no default (F1)" "YES|NODEFAULT" \
  "$(psql -d "$db" -tAc "SELECT is_nullable || '|' || coalesce(column_default,'NODEFAULT')
       FROM information_schema.columns
      WHERE table_name='conversations' AND column_name='keep_deadline'")"

check "no last_read_n, last_body or preview column on any conversation table (F1)" "(none)" \
  "$(psql -d "$db" -tAc "SELECT coalesce(string_agg(table_name||'.'||column_name, ',' ORDER BY table_name, column_name),'(none)')
       FROM information_schema.columns
      WHERE table_schema='public' AND table_name LIKE 'conversation%'
        AND column_name IN ('last_read_n','last_body','preview','last_preview','preview_text')")"

check "no conversation_touch trigger, or any other trigger, on a conversation table (F1)" "(none)" \
  "$(psql -d "$db" -tAc "SELECT coalesce(string_agg(tgname, ',' ORDER BY tgname),'(none)')
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND c.relname LIKE 'conversation%'")"

check "last_sender_id and last_has_media are kept (F1)" "last_has_media,last_sender_id" \
  "$(psql -d "$db" -tAc "SELECT string_agg(column_name, ',' ORDER BY column_name)
       FROM information_schema.columns
      WHERE table_name='conversations' AND column_name IN ('last_sender_id','last_has_media')")"

# ------------------------------------------------- D5: BOTH sweep indexes exist
#
# Two indexes, not one, and the second is load-bearing rather than belt-and-braces.
# The draft's single index is on (keep_deadline) WHERE kept_at IS NULL, and that
# index cannot collect an unarmed row: with keep_deadline NULL no `keep_deadline <
# NOW()` predicate ever matches, so a conversation whose phone was force-quit and
# never reported a session end would be retained for ever. D5 says that population
# exists by design. The definitions are compared in full rather than by name,
# because an index with the right name and the wrong predicate is the failure mode.
check "_due is partial on exactly (keep_deadline) WHERE kept_at IS NULL AND keep_deadline IS NOT NULL" \
  "CREATE INDEX idx_conversations_sweep_due ON public.conversations USING btree (keep_deadline) WHERE ((kept_at IS NULL) AND (keep_deadline IS NOT NULL))" \
  "$(psql -d "$db" -tAc "SELECT coalesce(pg_get_indexdef(c.oid),'(absent)') FROM pg_class c WHERE c.relname='idx_conversations_sweep_due'")"
check "_unarmed is partial on exactly (created_at) WHERE kept_at IS NULL AND keep_deadline IS NULL (D5, load-bearing)" \
  "CREATE INDEX idx_conversations_sweep_unarmed ON public.conversations USING btree (created_at) WHERE ((kept_at IS NULL) AND (keep_deadline IS NULL))" \
  "$(psql -d "$db" -tAc "SELECT coalesce(pg_get_indexdef(c.oid),'(absent)') FROM pg_class c WHERE c.relname='idx_conversations_sweep_unarmed'")"
check "and both really are partial, not full indexes with a matching name" "2" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relname IN ('idx_conversations_sweep_due','idx_conversations_sweep_unarmed')
        AND i.indpred IS NOT NULL")"

# ------------------------------------ the conversation can actually be created
#
# The fixture's own exit code is asserted BEFORE anything is counted. A fixture
# that failed to insert makes every later assertion read as "correctly absent",
# and that trap has already bitten this project once (case 9b carries the same
# guard for the same reason).
sql_ok "the conversation fixture's users and call actually inserted" "$db" \
  "INSERT INTO users (id) VALUES ('$CU_A'), ('$CU_B');
   INSERT INTO calls (id, sharer_id, listener_id) VALUES ('$CU_CALL', '$CU_A', '$CU_B');"

# POST /conversations as the design specifies it: one statement, ON CONFLICT
# (origin_call_id), BOTH member rows, the ::conversation_role casts F10 requires,
# and NO keep_deadline — D5 arms that at client-reported session end, which has
# not happened at create time. This is the statement that raises 23502 against the
# draft's NOT NULL.
cat > "$WORK/create_conversation.sql" <<SQL
WITH ins AS (
    INSERT INTO conversations (origin_call_id, topic)
    VALUES ('$CU_CALL', 'General')
    ON CONFLICT (origin_call_id) DO NOTHING
    RETURNING id
)
INSERT INTO conversation_members (conversation_id, user_id, role)
SELECT ins.id, m.uid, m.r::conversation_role
  FROM ins, (VALUES ('$CU_A'::uuid, 'sharer'), ('$CU_B'::uuid, 'listener')) AS m(uid, r);
SQL
set +e
CONV_OUT=$(psql -v ON_ERROR_STOP=1 -q -v VERBOSITY=verbose -d "$db" -f "$WORK/create_conversation.sql" 2>&1)
CONV_RC=$?
set -e
if [ "$CONV_RC" -eq 0 ]; then ok "a conversation can actually be created, supplying no keep_deadline"
else no "POST /conversations failed — $(printf '%s' "$CONV_OUT" | tr '\n' ' ')"; fi
check "one conversation row, two member rows, keep_deadline NULL" "1,2,true" \
  "$(psql -d "$db" -tAc "SELECT (SELECT count(*) FROM conversations) || ',' ||
                                (SELECT count(*) FROM conversation_members) || ',' ||
                                (SELECT (keep_deadline IS NULL)::text FROM conversations)")"
check "and it is in the _unarmed population, not the _due one" "1,0" \
  "$(psql -d "$db" -tAc "SELECT (SELECT count(*) FROM conversations WHERE kept_at IS NULL AND keep_deadline IS NULL) || ',' ||
                                (SELECT count(*) FROM conversations WHERE kept_at IS NULL AND keep_deadline IS NOT NULL)")"

# Not a bare assignment: `X=$(psql ...)` is itself a command, so under `set -eu`
# (:17) a psql that fails here kills the whole script — no FAIL line, no trailer.
# MEASURED while writing this case, twice.
set +e
CONV_ID=$(psql -v ON_ERROR_STOP=1 -d "$db" -tAc \
            "SELECT coalesce((SELECT id::text FROM conversations LIMIT 1), '')")
conv_id_rc=$?
set -e
check "reading the conversation id back succeeds" "0" "$conv_id_rc"
check "the conversation id is a uuid" "36" "$(printf '%s' "$CONV_ID" | wc -c | tr -d ' ')"
# If the create failed, CONV_ID is empty and every statement below would die with
# 22P02 "invalid input syntax for type uuid" rather than with the constraint it is
# testing. Substituting a well-formed id that matches no row keeps each later
# assertion attributable to the thing it asserts. MEASURED: without this, breaking
# keep_deadline back to NOT NULL produced twelve 22P02 failures that named no
# constraint.
if [ -z "$CONV_ID" ]; then
  CONV_ID='00000000-0000-4000-8000-0000000000ff'
  no "the conversation was never created, so every assertion below it is unattributable"
fi
sql_ok "the conversation can be marked kept" "$db" \
  "UPDATE conversations SET kept_at = NOW() WHERE id = '$CONV_ID'"

# -------------------------------------------------------- strict contiguity
#
# A CORRECTION, MEASURED. The brief for this work described "the strict-contiguity
# PK on conversation_outbox" as the thing that rejects a gap. IT DOES NOT, and the
# first assertion below is what proves it: a raw INSERT of sender_n = 3 with no
# n = 1 or n = 2 present SUCCEEDS. The primary key (conversation_id, sender_id,
# sender_n) constrains UNIQUENESS — which is what makes a retried send idempotent —
# and says nothing whatever about gaps.
#
# The gap is refused one layer up, by the send statement testing
# n = conversation_members.sent_n + 1. So the schema element that makes contiguity
# strict is the sent_n COUNTER, not the PK, and all three facts are asserted
# separately so that a future change cannot satisfy the headline by accident.
sql_ok "a raw insert of sender_n=3 with no n=1 or n=2 SUCCEEDS — the PK does not constrain gaps" "$db" \
  "INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body)
   VALUES ('$CONV_ID', '$CU_A', 3, 'gap')"
sql_fails "the PK does reject a DUPLICATE (conversation, sender, n) — this is the idempotency of a retry" \
  "23505" "$db" \
  "INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body)
   VALUES ('$CONV_ID', '$CU_A', 3, 'dupe')"
sql_ok "clear the outbox before testing the guard" "$db" "DELETE FROM conversation_outbox"

# The design's send guard, reduced to the contiguity question. Everything else in
# the real statement (the closed/not_kept/bad_media verdicts) is BUILD 2's; what is
# being tested here is the schema that makes the guard possible.
cat > "$WORK/send_guard.sql" <<'SQL'
WITH guard AS (
    SELECT m.sent_n
      FROM conversation_members m
     WHERE m.conversation_id = :'conv' AND m.user_id = :'sender'
     FOR UPDATE
), ins AS (
    INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body)
    SELECT :'conv', :'sender', :n::bigint, 'hi'
      FROM guard WHERE :n::bigint = sent_n + 1
    RETURNING sender_n
), bump AS (
    UPDATE conversation_members m SET sent_n = :n::bigint
     WHERE m.conversation_id = :'conv' AND m.user_id = :'sender'
       AND EXISTS (SELECT 1 FROM ins)
    RETURNING m.sent_n
)
SELECT CASE WHEN EXISTS (SELECT 1 FROM ins) THEN 'accepted' ELSE 'out_of_order' END;
SQL
send_n() { # send_n <n> -> echoes the verdict
  psql -v ON_ERROR_STOP=1 -tA -d "$db" \
    -v conv="$CONV_ID" -v sender="$CU_A" -v n="$1" -f "$WORK/send_guard.sql"
}
check "n=1 is accepted against sent_n=0" "accepted" "$(send_n 1)"
check "n=3 is refused as out_of_order — the gap is rejected by sent_n, not by the PK" \
  "out_of_order" "$(send_n 3)"
check "...and the refused gap inserted nothing and did not move sent_n" "1,1" \
  "$(psql -d "$db" -tAc "SELECT (SELECT count(*) FROM conversation_outbox) || ',' ||
                                (SELECT sent_n FROM conversation_members WHERE user_id='$CU_A')")"
check "n=2 is then accepted, so the counter is a watermark and not a lock" "accepted" "$(send_n 2)"
check "...leaving exactly 1,2 in the outbox" "1,2" \
  "$(psql -d "$db" -tAc "SELECT string_agg(sender_n::text, ',' ORDER BY sender_n) FROM conversation_outbox")"

# ------------------------------------------------- CHECK (read_n <= acked_n)
#
# The schema-level backstop for the defect that destroyed undelivered messages: a
# mark-read that advanced acked_n acknowledged bodies the device never received,
# after which the fetch returned nothing for ever and the next ack deleted them.
# The statement-level fix is F2; this CHECK is what makes a regression raise 23514
# instead of silently destroying three messages.
#
# The precondition is asserted first. MEASURED while writing this case: against an
# EMPTY conversation_members the same UPDATE exits 0, because it matches no row and
# the CHECK never fires — a textbook vacuous green.
check "there is a member row for the CHECK to fire on" "2" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM conversation_members")"
sql_fails "CHECK (read_n <= acked_n) fires when read_n is pushed past acked_n" "23514" "$db" \
  "UPDATE conversation_members SET read_n = 5 WHERE user_id = '$CU_B'"
check "...and it names the constraint, so a failure says which invariant broke" "1" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM pg_constraint
      WHERE conname = 'conversation_members_read_le_acked' AND contype = 'c'")"
sql_ok "read_n may be raised as far as acked_n" "$db" \
  "UPDATE conversation_members SET acked_n = 2, read_n = 2 WHERE user_id = '$CU_B'"

# --------------------------------------------------- the has_content CHECK
sql_fails "has_content rejects a message with neither body nor media" "23514" "$db" \
  "INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body, media_id)
   VALUES ('$CONV_ID', '$CU_B', 1, NULL, NULL)"
sql_fails "has_content rejects an EMPTY-STRING body too, which IS NOT NULL would have admitted" \
  "23514" "$db" \
  "INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body)
   VALUES ('$CONV_ID', '$CU_B', 1, '')"
sql_ok "and accepts a message that has a body" "$db" \
  "INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body)
   VALUES ('$CONV_ID', '$CU_B', 1, 'real content')"

# ---------------------------------------------------- D2: the signing key
#
# A STABLE PER-DEVICE KEY MAKES AN ANONYMOUS USER LINKABLE ACROSS CONVERSATIONS BY
# THIS SERVICE. The owner was told that and accepted it. The UNIQUE on public_key
# is not incidental — it is the linkability mechanism — so it is asserted as a
# behaviour rather than described in a comment nobody runs.
sql_ok "a device can register a signing key" "$db" \
  "INSERT INTO device_signing_keys (user_id, algorithm, public_key)
   VALUES ('$CU_A', 'ed25519', decode(repeat('41', 32), 'hex'))"
sql_fails "the same public key cannot be claimed by a second account — this is what makes a device linkable" \
  "23505" "$db" \
  "INSERT INTO device_signing_keys (user_id, algorithm, public_key)
   VALUES ('$CU_B', 'ed25519', decode(repeat('41', 32), 'hex'))"
sql_fails "a key of the wrong length is refused, so a verifier never guesses" "23514" "$db" \
  "INSERT INTO device_signing_keys (user_id, algorithm, public_key)
   VALUES ('$CU_B', 'ed25519', decode('4142', 'hex'))"

CU_KEY=$(psql -d "$db" -tAc "SELECT id FROM device_signing_keys WHERE user_id = '$CU_A'")
check "the key id was read back" "36" "$(printf '%s' "$CU_KEY" | wc -c | tr -d ' ')"
sql_fails "a signature with no key to check it against is refused" "23514" "$db" \
  "INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body, signature)
   VALUES ('$CONV_ID', '$CU_A', 3, 'signed', decode(repeat('42', 64), 'hex'))"
sql_fails "and a key with no signature is refused too" "23514" "$db" \
  "INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body, sender_key_id)
   VALUES ('$CONV_ID', '$CU_A', 3, 'signed', '$CU_KEY')"
sql_ok "a message carrying both a signature and its key is accepted" "$db" \
  "INSERT INTO conversation_outbox (conversation_id, sender_id, sender_n, body, sender_key_id, signature)
   VALUES ('$CONV_ID', '$CU_A', 3, 'signed', '$CU_KEY', decode(repeat('42', 64), 'hex'))"

# ----------------------------- report_evidence: the three completeness CHECKs
#
# A row may not lie about what it is. Each CHECK is exercised with a row that
# satisfies the other two, so a pass attributes the refusal to the constraint named
# rather than to whichever one happens to fire first.
REP='d0000000-0000-4000-8000-00000000000d'
sql_ok "the report fixture actually inserted" "$db" \
  "INSERT INTO reports (id, reporter_user_id, reported_user_id, reason, conversation_id)
   VALUES ('$REP', '$CU_B', '$CU_A', 'other', '$CONV_ID')"
SHA='0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

sql_fails "a row claiming to be a file with no path/sha256/byte_size is refused" "23514" "$db" \
  "INSERT INTO report_evidence (report_id, purge_at, evidence_kind, evidence_source)
   VALUES ('$REP', NOW() + INTERVAL '90 days', 'file', 'server_held')"
sql_fails "...and a file whose sha256 is not a sha256 is refused" "23514" "$db" \
  "INSERT INTO report_evidence (report_id, purge_at, evidence_kind, evidence_source,
                                evidence_path, sha256, byte_size)
   VALUES ('$REP', NOW() + INTERVAL '90 days', 'file', 'server_held', '/ev/a.jpg', 'unknown', 10)"
sql_fails "a row claiming to be text with no body is refused" "23514" "$db" \
  "INSERT INTO report_evidence (report_id, purge_at, evidence_kind, evidence_source)
   VALUES ('$REP', NOW() + INTERVAL '90 days', 'text', 'reporter_supplied')"
sql_fails "...and an empty-string body is not a quoted message either" "23514" "$db" \
  "INSERT INTO report_evidence (report_id, purge_at, evidence_kind, evidence_source, body)
   VALUES ('$REP', NOW() + INTERVAL '90 days', 'text', 'reporter_supplied', '')"
sql_fails "a row may not be both a body and a file" "23514" "$db" \
  "INSERT INTO report_evidence (report_id, purge_at, evidence_kind, evidence_source,
                                body, evidence_path, sha256, byte_size)
   VALUES ('$REP', NOW() + INTERVAL '90 days', 'text', 'reporter_supplied',
           'quoted', '/ev/b.jpg', '$SHA', 10)"
sql_ok "a complete text evidence row is accepted" "$db" \
  "INSERT INTO report_evidence (report_id, conversation_id, purge_at, evidence_kind,
                                evidence_source, body)
   VALUES ('$REP', '$CONV_ID', NOW() + INTERVAL '90 days', 'text', 'reporter_supplied',
           'quoted message kept as evidence')"
sql_ok "a complete file evidence row is accepted" "$db" \
  "INSERT INTO report_evidence (report_id, conversation_id, purge_at, evidence_kind,
                                evidence_source, evidence_path, sha256, byte_size)
   VALUES ('$REP', '$CONV_ID', NOW() + INTERVAL '90 days', 'file', 'server_held',
           '/ev/c.jpg', '$SHA', 2048)"
check "evidence_path is UNIQUE, so one stored object is one row" "1" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM pg_constraint c
      WHERE c.conrelid = 'report_evidence'::regclass AND c.contype = 'u'
        AND pg_get_constraintdef(c.oid) = 'UNIQUE (evidence_path)'")"

# ------------------------------- D7: the evidence survives BOTH accounts
#
# Asserted present FIRST. If the two inserts above had failed, "the evidence row is
# still there" would read as "correctly absent" and this case would claim the
# strongest retention guarantee in the schema while testing nothing.
check "two evidence rows and one report exist before anything is deleted" "2,1" \
  "$(psql -d "$db" -tAc "SELECT (SELECT count(*) FROM report_evidence) || ',' ||
                                (SELECT count(*) FROM reports WHERE id='$REP')")"
set +e
BOTH_OUT=$(psql -v ON_ERROR_STOP=1 -q -v VERBOSITY=verbose -d "$db" \
             -c "DELETE FROM users WHERE id IN ('$CU_A', '$CU_B')" 2>&1)
BOTH_RC=$?
set -e
if [ "$BOTH_RC" -eq 0 ]; then ok "BOTH users can be deleted with a conversation, messages, a key and evidence"
else no "deleting both parties failed — $(printf '%s' "$BOTH_OUT" | tr '\n' ' ')"; fi
check "both users really are gone" "0" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM users WHERE id IN ('$CU_A','$CU_B')")"
check "the report survives with BOTH actors nulled" "t" \
  "$(psql -d "$db" -tAc "SELECT reporter_user_id IS NULL AND reported_user_id IS NULL
                           FROM reports WHERE id='$REP'")"
check "the evidence survives both accounts, with the copied body intact (D7)" "2,quoted message kept as evidence" \
  "$(psql -d "$db" -tAc "SELECT (SELECT count(*) FROM report_evidence) || ',' ||
                                (SELECT body FROM report_evidence WHERE evidence_kind='text')")"
check "membership and bodies went with the accounts, as they should" "0,0" \
  "$(psql -d "$db" -tAc "SELECT (SELECT count(*) FROM conversation_members) || ',' ||
                                (SELECT count(*) FROM conversation_outbox)")"
# And the evidence outlives the conversation too, which is the half a foreign key
# would have broken: reports.conversation_id is SET NULL, report_evidence's copy is
# a bare UUID with no constraint, so it is still there to say where this came from.
sql_ok "the conversation can then be swept" "$db" \
  "DELETE FROM conversations WHERE id = '$CONV_ID'"
check "reports.conversation_id is nulled, report_evidence's copy survives" "true,2" \
  "$(psql -d "$db" -tAc "SELECT (SELECT (conversation_id IS NULL)::text FROM reports WHERE id='$REP') || ',' ||
                                (SELECT count(*) FROM report_evidence WHERE conversation_id='$CONV_ID')")"

# ----------------------------------------- D3: the retention enumeration
#
# D3 retains conversation metadata broadly, and the cost the owner accepted is that
# every retained field must be ENUMERABLE, because an open category cannot be
# published. The enumeration is the set of columns whose catalog comment begins
# 'RETAINED:'. This asserts that the privacy page's retention table can actually be
# GENERATED from the catalog rather than transcribed by hand — and that the one
# table whose rows do not outlive delivery contributes nothing to it.
#
# THE EXPECTED LIST GREW BECAUSE THE SCOPE DID, NOT BECAUSE THIS WEAKENED. It was
# the seven tables the retention document covered when only the chat feature was
# enumerated. The owner was then asked whether to extend the enumeration to all
# 19 tables and answered YES, and 009_retention_comments.sql classified the
# remaining 130 columns, so the true set is now every table in the product schema
# EXCEPT conversation_outbox — whose rows are destroyed on delivery and which the
# next check still requires to contribute nothing.
#
# It stays an EQUALITY, not a subset test: that is what makes it able to fail. A
# new table whose columns nobody classified is absent from this list and turns
# this red, which is the whole mechanism D3 is relying on. schema_migrations is
# absent because it is migrate.sh's own ledger of applied files and carries no
# column comments — see NON_PRODUCT_TABLES in deploy/retention-table.py.
check "every table that outlives message bodies contributes retained columns" \
  "audit_logs,blocks,boundaries,calls,conversation_media,conversation_members,conversations,crisis_resources,device_signing_keys,feedbacks,listener_availability,payments,profiles,report_evidence,reports,shares,subscriptions,users" \
  "$(psql -d "$db" -tAc "SELECT string_agg(DISTINCT c.relname, ',' ORDER BY c.relname)
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname='public' AND c.relkind='r' AND a.attnum > 0 AND NOT a.attisdropped
        AND col_description(c.oid, a.attnum) LIKE 'RETAINED:%'")"
check "conversation_outbox retains nothing — every row is destroyed on delivery" "0" \
  "$(psql -d "$db" -tAc "SELECT count(*)
       FROM pg_class c
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relname='conversation_outbox' AND a.attnum > 0 AND NOT a.attisdropped
        AND col_description(c.oid, a.attnum) LIKE 'RETAINED:%'")"
check "...and every one of its columns is positively marked EPHEMERAL, so none is merely unlabelled" "t" \
  "$(psql -d "$db" -tAc "SELECT count(*) FILTER (WHERE col_description(c.oid, a.attnum) LIKE 'EPHEMERAL:%')
                              = count(*)
       FROM pg_class c
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relname='conversation_outbox' AND a.attnum > 0 AND NOT a.attisdropped")"
check "every column of every new conversation table is accounted for, retained or ephemeral" "0" \
  "$(psql -d "$db" -tAc "SELECT count(*)
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname='public' AND c.relkind='r' AND a.attnum > 0 AND NOT a.attisdropped
        AND c.relname IN ('conversations','conversation_members','conversation_media',
                          'conversation_outbox','device_signing_keys','report_evidence')
        AND coalesce(col_description(c.oid, a.attnum), '') NOT LIKE 'RETAINED:%'
        AND coalesce(col_description(c.oid, a.attnum), '') NOT LIKE 'EPHEMERAL:%'")"
check "D4's reciprocity is recorded on the column it gates, not only in a document" "t" \
  "$(psql -d "$db" -tAc "SELECT col_description('users'::regclass, a.attnum) LIKE '%BOTH DIRECTIONS%'
       FROM pg_attribute a
      WHERE a.attrelid = 'users'::regclass AND a.attname = 'last_seen_enabled'")"
dropdb_ "$db"

# =====================================================================
head_ "9d. The three repairs 008_media_provenance_and_pairing.sql adds"
# =====================================================================
# Each of these is a refusal the last build's integrator recorded as needing DDL it
# was not allowed to write, so each assertion below has a MEASURED red state at
# 007 that it is here to keep closed:
#
#   (1) report_evidence had no reference of any kind to the conversation_media row
#       its bytes were copied from (conversations.sweep.ts:321-326 says so), so the
#       sweep's step 1 "will doom a cited original".
#   (2) a third conversation_members row inserted fine. MEASURED at 007 on PG 15.20:
#       `INSERT 0 1`, count 3, and the `peer.user_id <> me.user_id` join every
#       statement is built on returned 2 ROWS for one caller.
#   (3) the unlink attempt counter was a process-local Map (sweep.ts:208-218), lost
#       on restart and never aggregated across instances.
db=$(newdb)
run_migrate "$db" "$REAL_MIGRATIONS"
check "baseline run succeeds" "0" "$RC"

MP_A='a8000000-0000-4000-8000-000000000001'
MP_B='b8000000-0000-4000-8000-000000000002'
MP_C='c8000000-0000-4000-8000-000000000003'
MP_D='d8000000-0000-4000-8000-000000000004'
MP_CALL1='18000000-0000-4000-8000-000000000001'
MP_CALL2='18000000-0000-4000-8000-000000000002'
MP_CONV1='28000000-0000-4000-8000-000000000001'
MP_CONV2='28000000-0000-4000-8000-000000000002'
MP_MED_CITED='38000000-0000-4000-8000-000000000001'
MP_MED_LOOSE='38000000-0000-4000-8000-000000000002'
MP_REP='48000000-0000-4000-8000-000000000001'

# set +e AROUND THE HEREDOC, not just the capture after it: this file is `set -eu`
# (:17), so a failing psql inside a bare heredoc kills the script before
# `seed_rc=$?` can be reached — which is how a previous version of case 9b printed
# 64 PASS lines, no FAIL lines and no trailer. Note the fixture inserts only the
# SHARER of each conversation: the listener rows are inserted below, by name, so
# that a cap which wrongly blocked the second legitimate member fails a check that
# says so rather than collapsing the whole fixture into one unattributable error.
set +e
psql -v ON_ERROR_STOP=1 -q -d "$db" >/dev/null <<SQL
INSERT INTO users (id) VALUES ('$MP_A'), ('$MP_B'), ('$MP_C'), ('$MP_D');
INSERT INTO calls (id, sharer_id, listener_id, status) VALUES
  ('$MP_CALL1', '$MP_A', '$MP_B', 'ended'),
  ('$MP_CALL2', '$MP_C', '$MP_D', 'ended');
INSERT INTO conversations (id, origin_call_id, topic) VALUES
  ('$MP_CONV1', '$MP_CALL1', 'provenance'),
  ('$MP_CONV2', '$MP_CALL2', 'the race');
INSERT INTO conversation_members (conversation_id, user_id, role)
  VALUES ('$MP_CONV1', '$MP_A', 'sharer');
INSERT INTO conversation_members (conversation_id, user_id, role)
  VALUES ('$MP_CONV2', '$MP_C', 'sharer');
INSERT INTO conversation_media (id, conversation_id, uploader_id, object_path, content_type, byte_size, purge_at)
  VALUES ('$MP_MED_CITED', '$MP_CONV1', '$MP_A', 'media/cited.jpg',  'image/jpeg', 1234, NOW() + INTERVAL '30 days'),
         ('$MP_MED_LOOSE', '$MP_CONV1', '$MP_A', 'media/uncited.jpg','image/jpeg', 4321, NOW() + INTERVAL '30 days');
INSERT INTO reports (id, reporter_user_id, reported_user_id, reason, conversation_id)
  VALUES ('$MP_REP', '$MP_B', '$MP_A', 'other', '$MP_CONV1');
SQL
seed_rc=$?
set -e
# ASSERTED BEFORE ANYTHING IS MEASURED. A seed that aborted on a bad enum once made
# three tables read "correctly empty" in this repo, and every count below would read
# zero while the case reported success.
check "the fixture actually inserted" "0" "$seed_rc"
check "two conversations, one member each, two media rows, one report" "2,2,2,1" \
  "$(psql -d "$db" -tAc "SELECT (SELECT count(*) FROM conversations) || ',' ||
                                (SELECT count(*) FROM conversation_members) || ',' ||
                                (SELECT count(*) FROM conversation_media) || ',' ||
                                (SELECT count(*) FROM reports)")"

# --------------------------------- (2) a conversation may have exactly two members
#
# THE SECOND MEMBER FIRST. A constraint that capped the table at ONE row per
# conversation, or that collided on a DEFAULTED slot value, would refuse this insert
# and so kill the feature outright — and it would still pass a careless "the third
# one failed" assertion. So the legitimate insert is asserted before the refusal is.
sql_ok "the SECOND, legitimate member still inserts — a cap that blocked this would kill the feature" \
  "$db" "INSERT INTO conversation_members (conversation_id, user_id, role)
           VALUES ('$MP_CONV1', '$MP_B', 'listener')"
check "...leaving that conversation with its two members" "2" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM conversation_members WHERE conversation_id='$MP_CONV1'")"

# Both roles, because the constraint is on (conversation_id, role) and a third member
# can only arrive wearing one of the two. Testing one role would leave the other open.
sql_fails "a THIRD member is refused — as a listener" "23505" "$db" \
  "INSERT INTO conversation_members (conversation_id, user_id, role)
     VALUES ('$MP_CONV1', '$MP_C', 'listener')"
# A DIFFERENT USER, and that is not cosmetic. MEASURED: with $MP_C reused here, this
# assertion passed against a schema with the constraint REMOVED — because the listener
# insert above had then succeeded, so $MP_C was already a member and the insert collided
# with PRIMARY KEY (conversation_id, user_id) instead. It raised 23505 either way and
# proved nothing about the cap. $MP_D is a member of no conversation at this point.
sql_fails "a THIRD member is refused — as a sharer too" "23505" "$db" \
  "INSERT INTO conversation_members (conversation_id, user_id, role)
     VALUES ('$MP_CONV1', '$MP_D', 'sharer')"
check "and the refusals left the two legitimate members untouched" "2" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM conversation_members WHERE conversation_id='$MP_CONV1'")"

# WHY IT HOLDS UNDER CONCURRENCY, measured rather than argued. A BEFORE INSERT
# trigger counting rows was the obvious candidate and is racy: two transactions under
# READ COMMITTED each see one existing member, each allow, both commit, four members.
# So conversation 2 has only its sharer, and two overlapping transactions both try to
# become its listener. The winner holds the index entry uncommitted; the loser must
# BLOCK on it and then raise 23505 once the winner commits.
cat > "$WORK/conc_winner.sql" <<SQL
BEGIN;
INSERT INTO conversation_members (conversation_id, user_id, role)
  VALUES ('$MP_CONV2', '$MP_D', 'listener');
SELECT pg_sleep(3);
COMMIT;
SQL
psql -v ON_ERROR_STOP=1 -q -d "$db" -f "$WORK/conc_winner.sql" >"$WORK/conc_winner.out" 2>&1 &
conc_pid=$!
# Long enough for the winner to have taken the index entry, short enough to still be
# inside its 3-second hold.
sleep 1
# lock_timeout so a schema with NO unique index cannot wedge the suite: without one
# the loser does not block at all and simply succeeds, which is the red state.
set +e
CONC_OUT=$(psql -v ON_ERROR_STOP=1 -q -v VERBOSITY=verbose -d "$db" \
             -c "SET lock_timeout = '20s'" \
             -c "INSERT INTO conversation_members (conversation_id, user_id, role)
                   VALUES ('$MP_CONV2', '$MP_A', 'listener')" 2>&1)
CONC_RC=$?
wait "$conc_pid"
conc_win_rc=$?
# Read while set -e is still off: if the file is absent the variable is empty and the
# suite carries on, rather than a missing file killing the script. No 2>/dev/null.
CONC_WIN_OUT=$(cat "$WORK/conc_winner.out")
set -e
# The winner's own exit code, asserted FIRST: if it failed there was no committed row
# to collide with, so the loser's refusal would prove nothing.
if [ "$conc_win_rc" -eq 0 ]; then
  ok "the concurrent winner committed its member row"
else
  no "the concurrent winner failed, so the loser's refusal proves nothing — $(printf '%s' "$CONC_WIN_OUT" | tr '\n' ' ')"
fi
if [ "$CONC_RC" -eq 0 ]; then
  no "the concurrent loser's insert SUCCEEDED — the cap does not hold under concurrency, which is exactly how a counting trigger fails"
else
  contains "the concurrent loser blocked and was then refused" "23505" "$CONC_OUT"
fi
check "so the raced conversation has exactly two members, not three" "2" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM conversation_members WHERE conversation_id='$MP_CONV2'")"
check "the enforcement is a UNIQUE INDEX on (conversation_id, role), not a count somebody takes" "u|true|conversation_id,role" \
  "$(psql -d "$db" -tAc "SELECT con.contype::text || '|' || i.indisunique::text || '|' ||
            (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
               FROM unnest(con.conkey) WITH ORDINALITY AS k(att, ord)
               JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.att)
       FROM pg_constraint con JOIN pg_index i ON i.indexrelid = con.conindid
      WHERE con.conname = 'conversation_members_one_per_role'")"

# ------------------------------------- (1) evidence knows which original it copied
#
# D7 says report_evidence survives both accounts AND the conversation, so this
# reference must not be a cascading foreign key — the design is that evidence is an
# independent COPY. MEASURED on PG 15.20 while choosing: with ON DELETE CASCADE,
# deleting the media row took the evidence row with it (count 1 -> 0); with ON DELETE
# SET NULL the row survived with evidence_path and sha256 intact but source_media_id
# NULL — the provenance erased on day 30 of a 90-day hold, which is the designed
# steady state, not an edge case. Hence a bare UUID, like conversation_id beside it.
check "report_evidence.source_media_id exists, and is a bare uuid" "uuid|YES" \
  "$(psql -d "$db" -tAc "SELECT data_type || '|' || is_nullable FROM information_schema.columns
      WHERE table_name='report_evidence' AND column_name='source_media_id'")"
check "report_evidence's ONLY foreign key is still report_id -> reports (D7)" "report_evidence_report_id_fkey -> reports" \
  "$(psql -d "$db" -tAc "SELECT string_agg(conname || ' -> ' || confrelid::regclass::text, ', ' ORDER BY conname)
       FROM pg_constraint WHERE conrelid='report_evidence'::regclass AND contype='f'")"
sql_ok "evidence can be registered against the original it was copied from" "$db" \
  "INSERT INTO report_evidence (report_id, conversation_id, purge_at, evidence_kind,
                                evidence_source, evidence_path, sha256, byte_size, source_media_id)
     VALUES ('$MP_REP', '$MP_CONV1', NOW() + INTERVAL '90 days', 'file', 'server_held',
             'evidence/copy.jpg', repeat('b', 64), 1234, '$MP_MED_CITED')"
# THE QUESTION STEP 1 COULD NOT ASK. One of the two media rows is cited by a live
# report and the other is not, and the predicate must separate them — a reference
# that matched both, or neither, would still pass a one-row fixture.
check "the sweep can now tell a cited original from an uncited one" "media/cited.jpg" \
  "$(psql -d "$db" -tAc "SELECT string_agg(md.object_path, ',' ORDER BY md.object_path)
       FROM conversation_media md
      WHERE EXISTS (SELECT 1 FROM report_evidence re
                     WHERE re.source_media_id = md.id
                       AND re.deleted_at IS NULL
                       AND re.purge_at > NOW())")"
sql_fails "a TEXT evidence row may not carry media provenance" "23514" "$db" \
  "INSERT INTO report_evidence (report_id, purge_at, evidence_kind, evidence_source, body, source_media_id)
     VALUES ('$MP_REP', NOW() + INTERVAL '90 days', 'text', 'server_held', 'quoted', '$MP_MED_CITED')"
# AND NOW THE MEASUREMENT D7 ASKS FOR: delete the original, show the copy intact.
sql_ok "the cited ORIGINAL can be deleted, as the 30-day media clock will delete it" "$db" \
  "DELETE FROM conversation_media WHERE id = '$MP_MED_CITED'"
# coalesce, not a bare comparison: with the ON DELETE SET NULL variant this column is
# NULL, the comparison is NULL, the whole concatenation is NULL and the assertion would
# fail having printed nothing. The red has to NAME what went wrong.
check "the evidence row survives it, with path, sha256 and provenance all intact (D7)" "1|evidence/copy.jpg|bbbbbbbb|true" \
  "$(psql -d "$db" -tAc "SELECT count(*) || '|' || coalesce(max(evidence_path), 'PATH-GONE') || '|' ||
                                coalesce(left(max(sha256), 8), 'SHA-GONE') || '|' ||
                                coalesce(bool_and(source_media_id = '$MP_MED_CITED')::text, 'PROVENANCE-NULLED')
       FROM report_evidence WHERE evidence_kind = 'file'")"

# ------------------------------------------ (3) the unlink counter is durable
check "conversation_media carries an attempt counter, NOT NULL, defaulting to 0" "integer|NO|0|timestamp with time zone|YES" \
  "$(psql -d "$db" -tAc "SELECT string_agg(data_type || '|' || is_nullable ||
            CASE WHEN column_default IS NULL THEN '' ELSE '|' || column_default END,
            '|' ORDER BY column_name)
       FROM information_schema.columns
      WHERE table_name='conversation_media'
        AND column_name IN ('unlink_attempts','unlink_last_error_at')")"
sql_ok "a failed unlink can record itself on the row" "$db" \
  "UPDATE conversation_media
      SET unlink_attempts = unlink_attempts + 1, unlink_last_error_at = NOW()
    WHERE id = '$MP_MED_LOOSE'"
# A SEPARATE psql INVOCATION, which is the whole point of the column: the Map it
# replaces lived in one process, so a count that survives a new backend is the
# property under test and not an implementation detail. Nothing in this assertion
# would be true of the in-memory counter.
check "and the count is still there from a NEW connection — which the process-local Map never was" "1|true" \
  "$(psql -d "$db" -tAc "SELECT unlink_attempts || '|' || (unlink_last_error_at IS NOT NULL)
       FROM conversation_media WHERE id = '$MP_MED_LOOSE'")"
sql_fails "a negative attempt count is refused" "23514" "$db" \
  "UPDATE conversation_media SET unlink_attempts = -1 WHERE id = '$MP_MED_LOOSE'"

# D3: all three new columns must be NAMED in the retention enumeration, or case 11
# below is the only thing standing between an undisclosed field and a published
# privacy page. This asserts the three by name, so a regenerated document that
# happened to match a schema missing one of them cannot read as green.
check "all three new columns are marked RETAINED, by name" \
  "conversation_media.unlink_attempts,conversation_media.unlink_last_error_at,report_evidence.source_media_id" \
  "$(psql -d "$db" -tAc "SELECT string_agg(c.relname || '.' || a.attname, ',' ORDER BY c.relname, a.attname)
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname='public' AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attname IN ('source_media_id','unlink_attempts','unlink_last_error_at')
        AND col_description(c.oid, a.attnum) LIKE 'RETAINED:%'")"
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

head_ "11. The published retention table still matches the schema"
# Owner decision D3 traded data minimisation for one obligation: every retained
# field is NAMED. docs/14_DATA_RETENTION.md is that naming, and it is generated
# from the COMMENT on each column rather than written by hand, because a
# hand-written list is accurate only until the next migration.
#
# So this case is the mechanism behind the promise. A new column with no
# RETAINED:/EPHEMERAL: comment, or a comment whose wording moved without the
# document being regenerated, turns the suite red here. Without it, the only
# thing standing between an undisclosed field and a published privacy page is
# somebody remembering.
db=$(newdb)
run_migrate "$db" "$REAL_MIGRATIONS"
check "baseline run succeeds" "0" "$RC"

if ! command -v python3 >/dev/null 2>&1; then
  no "python3 is absent, so the retention table cannot be checked at all"
else
  # In an `if`, not bare: this file is `set -eu` (:17) and a non-zero exit here
  # is the whole point of the case, so a bare call would kill the script and
  # take the trailer with it.
  set +e
  RET_OUT=$(PGDATABASE="$db" python3 "$REPO/deploy/retention-table.py" --check 2>&1)
  RET_RC=$?
  set -e
  if [ "$RET_RC" -eq 0 ]; then
    ok "docs/14_DATA_RETENTION.md matches the schema"
  else
    no "the retention table is stale or a column is undocumented — $(printf '%s' "$RET_OUT" | tr '\n' ' ')"
  fi

  # And the generator must not be able to report success over an empty schema:
  # a document that lists nothing would read as "we keep nothing", which is the
  # most dangerous output this script has. Run it against a database with no
  # conversation tables and require that it REFUSES.
  empty=$(newdb)
  set +e
  EMPTY_OUT=$(PGDATABASE="$empty" python3 "$REPO/deploy/retention-table.py" 2>&1)
  EMPTY_RC=$?
  set -e
  if [ "$EMPTY_RC" -ne 0 ]; then
    ok "and it refuses to emit a table for a database with no conversation tables"
  else
    no "it produced a retention table from an empty schema, which would publish as \"we keep nothing\""
  fi
  contains "saying why, rather than emitting an empty document" "no columns found" "$EMPTY_OUT"
  dropdb_ "$empty"
fi
dropdb_ "$db"

head_ "12. One phone is one account"

# users.device_id is the WHOLE credential: POST /auth/anonymous accepts it alone and
# returns a bearer token for the matching row. 001_init.sql indexed it but did not
# make it unique, so two concurrent first-launches could create two accounts for one
# phone and the install then signed into an arbitrary one of them — half a person's
# history unreachable from their own device, silently. 010 makes it unique.
db=$(newdb)
run_migrate "$db" "$REAL_MIGRATIONS"
check "baseline run succeeds" "0" "$RC"

check "the device_id index is UNIQUE, not merely an index" "1" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM pg_indexes WHERE tablename='users' AND indexname='idx_users_device_id' AND indexdef LIKE 'CREATE UNIQUE INDEX%'")"

sql_ok "one phone can claim an account" "$db" \
  "INSERT INTO users (id, device_id) VALUES ('d1111111-1111-4111-8111-111111111111','phone-A')"

# The assertion that matters. In an `if`, not bare: this file is set -eu (:17) and a
# bare failing command would kill the script and take the trailer with it.
set +e
DUP_OUT=$(psql -v ON_ERROR_STOP=1 -q -d "$db" \
            -c "INSERT INTO users (id, device_id) VALUES ('d2222222-2222-4222-8222-222222222222','phone-A')" 2>&1)
DUP_RC=$?
set -e
if [ "$DUP_RC" -ne 0 ]; then ok "a second account cannot claim the same phone"
else no "TWO accounts now share one device_id; the install will sign into an arbitrary one"; fi
contains "and it is refused by the unique index by name" "idx_users_device_id" "$DUP_OUT"

# device_id is nullable and a NULL is not an identity. PostgreSQL treats NULLs as
# distinct, and the index is partial anyway — but the nil-UUID tombstone from 005 has
# no device_id, so a constraint that caught NULLs would make the schema unusable.
sql_ok "accounts with no device id are not constrained against each other" "$db" \
  "INSERT INTO users (id) VALUES ('d3333333-3333-4333-8333-333333333333'), ('d4444444-4444-4444-8444-444444444444')"

check "the tombstone is still there, unaffected" "1" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM users WHERE id='00000000-0000-0000-0000-000000000000'")"

# THE MIGRATION MUST REFUSE RATHER THAN MERGE. A deployed database may already hold
# two accounts sharing a phone, and deciding whose conversations and whose
# subscription survive is a product judgement, not something a migration does
# silently. So 010 raises first, naming the count and the ids.
db2=$(newdb)
MIG_TMP="$WORK/pre010"
rm -rf "$MIG_TMP"; mkdir -p "$MIG_TMP"
for _m in "$REAL_MIGRATIONS"/[0-9][0-9][0-9]_*.sql; do
  case ${_m##*/} in 010_*) : ;; *) cp "$_m" "$MIG_TMP/" ;; esac
done
run_migrate "$db2" "$MIG_TMP"
check "a database one migration behind builds" "0" "$RC"

psql -v ON_ERROR_STOP=1 -q -d "$db2" >/dev/null 2>&1 <<SQL
INSERT INTO users (id, device_id) VALUES
  ('d5555555-5555-4555-8555-555555555555','shared-phone'),
  ('d6666666-6666-4666-8666-666666666666','shared-phone');
SQL
dup_seed_rc=$?
check "the duplicate fixture actually inserted" "0" "$dup_seed_rc"

set +e
PRE_OUT=$(psql -v ON_ERROR_STOP=1 -q -d "$db2" -f "$REAL_MIGRATIONS/010_device_id_unique.sql" 2>&1)
PRE_RC=$?
set -e
if [ "$PRE_RC" -ne 0 ]; then ok "010 refuses a database that already has duplicates"
else no "010 silently accepted a database with two accounts on one phone"; fi
contains "saying how many, so an operator can judge the damage first" "shared by more" "$PRE_OUT"
check "and it changed nothing: the old non-unique index is intact" "1" \
  "$(psql -d "$db2" -tAc "SELECT count(*) FROM pg_indexes WHERE tablename='users' AND indexname='idx_users_device_id' AND indexdef NOT LIKE 'CREATE UNIQUE%'")"
dropdb_ "$db2"
dropdb_ "$db"

# =====================================================================
printf '\n\033[1m%d passed, %d failed\033[0m\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
