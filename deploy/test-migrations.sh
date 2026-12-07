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
contains "reports 4 applied" "4 applied" "$OUT"
check "ledger records all four as run, not adopted" \
  "001_init.sql:false,002_mpesa_payments.sql:false,003_payment_gateways.sql:false,004_conversation_controls.sql:false" "$(ledger_in "$db")"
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
contains "reports 4 already current" "4 already current" "$OUT"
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
contains "applies the post-ledger migrations instead of adopting them" "1 applied" "$OUT"
check "ledger marks the three pre-ledger files adopted, 004 applied" \
  "001_init.sql:true,002_mpesa_payments.sql:true,003_payment_gateways.sql:true,004_conversation_controls.sql:false" "$(ledger_in "$db")"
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
contains "applies exactly three" "3 applied" "$OUT"
check "001_init.sql adopted, the rest applied" \
  "001_init.sql:true,002_mpesa_payments.sql:false,003_payment_gateways.sql:false,004_conversation_controls.sql:false" "$(ledger_in "$db")"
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
# 005, not 004: the probes in this suite are written into a copy of the REAL
# migrations directory, and migrate.sh refuses two files with the same number
# (case 9a is the test for that refusal). A probe numbered the same as a real
# migration does not test "a new migration is picked up" — it tests the
# duplicate-number refusal, from the wrong case. Keep probe numbers ahead of
# the highest real migration.
cat > "$WORK/m6/005_chat_probe.sql" <<'SQL'
CREATE TABLE chat_probe (id UUID PRIMARY KEY DEFAULT uuid_generate_v4());
SQL
run_migrate "$db" "$WORK/m6"
check "exits 0" "0" "$RC"
contains "applies exactly one" "1 applied" "$OUT"
check "the new table exists" "t" \
  "$(psql -tAc "SELECT to_regclass('public.chat_probe') IS NOT NULL" -d "$db")"
check "and only it was added to the ledger" "5" \
  "$(psql -d "$db" -tAc 'SELECT count(*) FROM schema_migrations')"
dropdb_ "$db"

# =====================================================================
head_ "7. A failing migration leaves nothing behind"
# =====================================================================
db=$(newdb)
cp -r "$REAL_MIGRATIONS" "$WORK/m7"
cat > "$WORK/m7/005_broken.sql" <<'SQL'
CREATE TABLE should_not_survive (i int);
SELECT 1/0;
SQL
run_migrate "$db" "$WORK/m7"
if [ "$RC" -ne 0 ]; then ok "refuses (exit $RC)"; else no "reported SUCCESS on a broken migration"; fi
check "the failed migration's table does not exist" "f" \
  "$(psql -tAc "SELECT to_regclass('public.should_not_survive') IS NOT NULL" -d "$db")"
check "and it has no ledger row" "0" \
  "$(psql -d "$db" -tAc "SELECT count(*) FROM schema_migrations WHERE filename='005_broken.sql'")"
check "the four that came before it did commit" "4" \
  "$(psql -d "$db" -tAc 'SELECT count(*) FROM schema_migrations')"
contains "says nothing needs undoing" "nothing needs undoing" "$OUT"

# fix it and re-run — the retry must work without manual cleanup
cat > "$WORK/m7/005_broken.sql" <<'SQL'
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
  "ALTER TABLE schema_migrations ADD CONSTRAINT no_probe CHECK (filename <> '005_atomic_probe.sql')" >/dev/null
cat > "$WORK/m7a/005_atomic_probe.sql" <<'SQL'
CREATE TABLE atomic_probe (i int);
SQL
run_migrate "$db" "$WORK/m7a"
if [ "$RC" -ne 0 ]; then ok "a rejected ledger row fails the run (exit $RC)"; else no "the run succeeded despite the ledger INSERT being rejected"; fi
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
