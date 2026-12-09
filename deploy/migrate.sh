#!/bin/sh
# Ongero — apply database migrations to a database that may already exist.
#
# WHY THIS EXISTS
#
# docker-compose.yml mounts backend/migrations/*.sql into
# docker-entrypoint-initdb.d. Postgres runs those files ONLY when it initialises
# an EMPTY data directory. On any box whose postgres_data volume already exists
# they are skipped — no error, no log line, an empty schema.
# docs/10_PRODUCTION_DEPLOYMENT.md has documented that since the stack was
# written, and the documented remedy was to remember to run psql by hand.
# Remembering is not a mechanism. deploy/verify.sh had to grow a hand-written
# probe for a column only 003 adds, because checking for the table could not
# tell "002 ran" from "003 ran" — that does not scale past the next migration.
#
# So: a ledger table, and a runner that refuses rather than guesses.
#
# WHAT IT GUARANTEES
#
#   * Every .sql file in MIGRATIONS_DIR is applied exactly once, in C-collation
#     filename order, and recorded.
#   * A migration and its ledger row commit together or not at all, so a crash
#     can never leave "applied but unrecorded" for a transactional migration.
#     That holds only for a file THIS SCRIPT WRAPS. A file that commits its own
#     work closes the wrapper, and the ledger INSERT then lands outside it — which
#     is why such a file is refused below rather than trusted.
#   * A file whose bytes changed after it was applied stops the deploy. Editing
#     an applied migration is how two environments silently diverge.
#   * A database that initdb.d already built is ADOPTED, not re-run. init.sql
#     is not re-runnable (its CREATE TYPE statements are unguarded), so running
#     it against a live database would fail halfway through.
#   * Nothing is half-applied. Proven by deploy/test-migrations.sh, which opens
#     with a red control showing the naive path (psql -f, no ON_ERROR_STOP)
#     exits 0 while leaving the database half-migrated.
#   * A migration carrying its own BEGIN/COMMIT is REFUSED, before anything is
#     applied, unless it declares no-transaction. Its COMMIT would close the
#     wrapper this script opens, so the ledger row would be written in a separate
#     transaction — and a failure after that point leaves the migration APPLIED
#     AND UNRECORDED while the message below cheerfully says the opposite.
#     Measured: a file of `BEGIN; CREATE TABLE t; COMMIT; SELECT 1/0;` left the
#     table in place, wrote no ledger row, and printed "the database is unchanged
#     by it ... nothing needs undoing".
#     This was first written down in 009_retention_comments.sql:74-81, which names
#     the mechanism, quotes both warnings verbatim and names 006 as doing it —
#     and then 010 shipped the same day carrying the same BEGIN/COMMIT. A comment
#     that identifies a defect is not a guard against it, which is why this is a
#     refusal in code rather than a note to the next author.
#
# WHAT IT DOES NOT DO
#
#   * No down-migrations. A mistake is corrected by a new numbered file, so the
#     ledger stays a true history of what this database has had done to it.
#   * Adoption records the file's CURRENT bytes. If a legacy file was edited
#     after the database was built, adoption records the edited bytes as though
#     they had run. That is unavoidable without a record that never existed; it
#     applies only to the three files named in LEGACY below, once.
#
# Secrets: this script never prints PGPASSWORD. Connection reporting is
# redacted to user@host:port/db.

set -eu

# C collation for the whole script. The glob below is the apply order, and
# glob order follows the locale: under en_US.UTF-8 a file named init.sql sorts
# among the numbered ones instead of after them. A migration that runs out of
# order is a migration that fails, so the order must not depend on which image
# this happens to run in.
LC_ALL=C
export LC_ALL

MIGRATIONS_DIR="${MIGRATIONS_DIR:-/migrations}"
WAIT_SECONDS="${MIGRATE_WAIT_SECONDS:-60}"

# Files that predate the ledger. Each is "filename:kind:object". If the object
# is already present, the file is recorded as adopted instead of being run:
# every database built before this runner existed had these three applied by
# docker-entrypoint-initdb.d, and 001_init.sql cannot be run twice.
#
# These are the same three objects deploy/verify.sh probes, and for the same
# reason: 003 only ALTERs the table 002 creates, so the table cannot tell them
# apart and a column has to.
#
# This list is CLOSED. A migration added from now on belongs in
# backend/migrations/ and nowhere else — the initdb.d mounts have been removed
# from docker-compose.yml precisely so there is one path, and a new file needs
# no entry here because the ledger already knows it has never run.
LEGACY="001_init.sql:table:users
002_mpesa_payments.sql:table:payments
003_payment_gateways.sql:column:payments.provider"

# Any 64-bit constant; it only has to be the same in every copy of this script.
# Taken as a transaction-scoped advisory lock around each migration so two
# runners cannot interleave DDL. The real guard against double-apply is the
# ledger's primary key: a second runner's INSERT conflicts and its whole
# transaction rolls back.
LOCK_KEY=8472391055

log()  { printf '[migrate] %s\n' "$*"; }
die()  { printf '[migrate] FATAL: %s\n' "$*" >&2; exit 1; }

# -tA: tuples only, unaligned — so the result is the bare value.
q() { psql -v ON_ERROR_STOP=1 -tAc "$1"; }

where_am_i() {
  printf '%s@%s:%s/%s' \
    "${PGUSER:-?}" "${PGHOST:-?}" "${PGPORT:-5432}" "${PGDATABASE:-?}"
}

# ---------------------------------------------------------------- connection
wait_for_server() {
  i=0
  while [ "$i" -lt "$WAIT_SECONDS" ]; do
    if psql -v ON_ERROR_STOP=1 -tAc 'SELECT 1' >/dev/null 2>&1; then
      log "connected to $(where_am_i)"
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  die "no connection to $(where_am_i) after ${WAIT_SECONDS}s"
}

# ------------------------------------------------------------------- ledger
ensure_ledger() {
  psql -v ON_ERROR_STOP=1 --single-transaction -q <<'SQL'
-- IF NOT EXISTS raises a NOTICE every run once the table is there. The notice
-- is not news, and a log line that appears on every healthy start is a log
-- line nobody reads on the start that is not healthy.
SET client_min_messages = warning;

CREATE TABLE IF NOT EXISTS schema_migrations (
    filename   TEXT PRIMARY KEY,
    sha256     TEXT        NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- TRUE means: this file was already in effect when the ledger was created,
    -- so it was recorded rather than executed. See LEGACY in deploy/migrate.sh.
    adopted    BOOLEAN     NOT NULL DEFAULT FALSE
);

COMMENT ON TABLE schema_migrations IS
    'One row per applied migration. Written by deploy/migrate.sh in the same transaction as the migration itself.';
SQL
}

recorded_sha() {
  q "SELECT sha256 FROM schema_migrations WHERE filename = $(sql_lit "$1")"
}

# Single-quote a value for SQL. Doubling embedded quotes is the whole escape
# rule for a standard-conforming string literal, and filenames here come from a
# directory listing, not from user input.
sql_lit() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"; }

object_exists() {
  case "$1" in
    table)
      q "SELECT to_regclass('public.$2') IS NOT NULL"
      ;;
    column)
      tbl=${2%%.*}; col=${2#*.}
      q "SELECT EXISTS (SELECT 1 FROM information_schema.columns
                         WHERE table_schema='public'
                           AND table_name=$(sql_lit "$tbl")
                           AND column_name=$(sql_lit "$col"))"
      ;;
    *) die "unknown sentinel kind '$1'" ;;
  esac
}

# ------------------------------------------------------------------- applying
# Adopt: record a legacy file as applied WITHOUT running it, because the object
# it creates is already present.
adopt() {
  f=$1; sum=$2
  psql -v ON_ERROR_STOP=1 --single-transaction -q -c \
    "INSERT INTO schema_migrations (filename, sha256, adopted)
     VALUES ($(sql_lit "$f"), $(sql_lit "$sum"), TRUE)"
  log "adopted   $f  (already in effect; not run)"
}

# Apply: run the file and record it. The ledger INSERT is fed to the SAME psql
# invocation as the migration body, so --single-transaction makes the pair
# atomic. Without that, a crash between the two leaves a migration applied and
# unrecorded, and the next deploy runs it again.
apply() {
  f=$1; sum=$2; path=$3

  # A migration may opt out of the wrapping transaction. PostgreSQL 15 allows
  # ALTER TYPE ... ADD VALUE inside a transaction, but refuses to let the new
  # value be USED until it is committed:
  #     ERROR: unsafe use of new value "..." of enum type ...
  #     HINT:  New enum values must be committed before they can be used.
  # A file that needs both halves must say so and must be idempotent, because
  # without a transaction its ledger row is written separately and a crash in
  # between leaves it applied and unrecorded.
  # $mig$ is PostgreSQL dollar-quoting, not a shell variable. The single quotes
  # are what stops the shell touching it, so SC2016 is exactly backwards here.
  # shellcheck disable=SC2016
  if grep -q '^-- *migrate: *no-transaction' "$path"; then
    log "applying  $f  (no-transaction: declared by the file)"
    { printf 'DO $mig$ BEGIN PERFORM pg_advisory_lock(%s); END $mig$;\n' "$LOCK_KEY"; cat "$path"; } \
      | psql -v ON_ERROR_STOP=1 -q -f - \
      || die "$f failed. Nothing was recorded; the database may be partly changed by it, because this file declared no-transaction."
    psql -v ON_ERROR_STOP=1 --single-transaction -q -c \
      "INSERT INTO schema_migrations (filename, sha256) VALUES ($(sql_lit "$f"), $(sql_lit "$sum"))"
  else
    log "applying  $f"
    {
      printf 'DO $mig$ BEGIN PERFORM pg_advisory_xact_lock(%s); END $mig$;\n' "$LOCK_KEY"
      cat "$path"
      printf "\nINSERT INTO schema_migrations (filename, sha256) VALUES (%s, %s);\n" \
        "$(sql_lit "$f")" "$(sql_lit "$sum")"
    } | psql -v ON_ERROR_STOP=1 --single-transaction -q -f - \
      || die "$f failed and was rolled back. The database is unchanged by it and the ledger has no row for it. Fix the file and re-run; nothing needs undoing."
  fi
  log "applied   $f"
}

# ---------------------------------------------------------------------- main
[ -d "$MIGRATIONS_DIR" ] || die "no migrations directory at $MIGRATIONS_DIR"

applied=0
adopted=0
skipped=0

# Every migration must be NNN_name.sql with a prefix no other file uses.
#
# This is the bug that produced this runner's first failing test, so it is
# checked rather than trusted. The schema's first file was called init.sql,
# and the ONLY thing that knew it had to run before 002 was the rename in
# docker-compose.yml's initdb.d mount — nothing on disk said so. Read as a
# directory, it sorted LAST (digits precede letters in C), so the first run
# tried to create the payments table before the type it references existed.
#
# With a mandatory numeric prefix the order is a property of the names, not of
# the container's locale, and a duplicate number is caught here instead of
# resolving to whichever file the collation happened to prefer.
seen_prefixes=""
for path in "$MIGRATIONS_DIR"/*.sql; do
  # An unmatched glob comes through literally; the empty-run check below is
  # what turns that into a refusal.
  [ -e "$path" ] || continue
  b=$(basename "$path")
  case "$b" in
    [0-9][0-9][0-9]_*.sql) ;;
    *) die "'$b' is not named NNN_something.sql.
      Order has to live in the filename: this runner, docker-entrypoint-initdb.d
      and anyone reading the directory each sort it their own way otherwise.
      Rename it with the next free number." ;;
  esac
  pfx=${b%%_*}
  case " $seen_prefixes " in
    *" $pfx "*) die "two migrations are numbered $pfx. Which one runs first would
      depend on the rest of the name and on the locale. Renumber one of them." ;;
  esac
  seen_prefixes="$seen_prefixes $pfx"

  # A migration must not manage its own transaction, because apply() already pipes the
  # file AND its ledger INSERT into one psql --single-transaction. A bare COMMIT in the
  # file commits that wrapper early; the ledger row then goes in on its own, and the
  # advisory lock taken with pg_advisory_xact_lock is released before the file finishes.
  #
  # Checked here rather than in apply() so it fails on the whole directory up front —
  # but note apply() is only reached for files absent from the ledger, so a check there
  # would have passed silently on any database that already had such a file.
  #
  # A file that genuinely must run outside a transaction declares no-transaction (see
  # apply()) and is exempt: there is then no wrapper for its COMMIT to close.
  #
  # The pattern deliberately requires the semicolon, so PL/pgSQL block syntax is not
  # caught: `DO $$ BEGIN ... END $$;` has no `BEGIN;`, and `END IF;` / `END $$;` do not
  # match either. `END;` as a COMMIT synonym is NOT listed, precisely because a nested
  # PL/pgSQL block legitimately ends with it.
  if ! grep -q '^-- *migrate: *no-transaction' "$path"; then
    if grep -q -i -E '^[[:space:]]*(BEGIN|COMMIT|ROLLBACK|START[[:space:]]+TRANSACTION)[[:space:]]*;' "$path"; then
      die "'$b' carries its own transaction control (BEGIN/COMMIT/ROLLBACK).
      This script already wraps each migration and its ledger row in ONE transaction, so
      a COMMIT in the file closes that wrapper early and the ledger row is written
      separately. A failure after that point leaves the file applied and UNRECORDED.
      Remove the BEGIN/COMMIT — the wrapper gives you the same atomicity.
      If the file truly cannot run inside a transaction, say so on its own line at the
      top and make the file idempotent; apply() documents what that costs."
    fi
  fi
done

# Only now connect. Everything above is a property of the directory, so a badly named
# file, a duplicate number or a migration carrying its own transaction control is refused
# without opening a connection or creating the ledger table. A runner that rejects a
# directory should not have written to the database first.
wait_for_server
ensure_ledger

# The shell sorts a glob itself, under LC_ALL=C as set at the top of the file.
# Belt and braces: the prefix check above already makes the order unambiguous.
# Parsing `ls` instead would break on any filename with a space in it.
for path in "$MIGRATIONS_DIR"/*.sql; do
  [ -e "$path" ] || continue
  f=$(basename "$path")
  sum=$(sha256sum "$path" | cut -d' ' -f1)
  have=$(recorded_sha "$f")

  if [ -n "$have" ]; then
    if [ "$have" = "$sum" ]; then
      skipped=$((skipped + 1))
      continue
    fi
    die "$f was applied on $(q "SELECT applied_at FROM schema_migrations WHERE filename = $(sql_lit "$f")") but its contents have changed since.
      recorded sha256 ${have%"${have#????????}"}…
      on disk   sha256 ${sum%"${sum#????????}"}…
      An applied migration must never be edited: this database and any other
      built from the edited file are now different schemas. Add a new numbered
      migration with the change instead. If the edit is cosmetic and you are
      certain the schema is unaffected, correct the ledger deliberately:
        UPDATE schema_migrations SET sha256 = '$sum' WHERE filename = '$f';"
  fi

  # Not in the ledger. If it is one of the files that predate the ledger and
  # its object is already there, initdb.d ran it — record it, do not re-run it.
  sentinel=$(printf '%s\n' "$LEGACY" | grep "^$f:" || true)
  if [ -n "$sentinel" ]; then
    kind=$(printf '%s' "$sentinel" | cut -d: -f2)
    obj=$(printf '%s' "$sentinel" | cut -d: -f3)
    if [ "$(object_exists "$kind" "$obj")" = "t" ]; then
      adopt "$f" "$sum"
      adopted=$((adopted + 1))
      continue
    fi
    log "note      $f is a pre-ledger migration but $kind $obj is absent — running it"
  fi

  apply "$f" "$sum" "$path"
  applied=$((applied + 1))
done

total=$((applied + adopted + skipped))
[ "$total" -gt 0 ] || die "no .sql files found in $MIGRATIONS_DIR — refusing to report success on an empty run"

log "done: $applied applied, $adopted adopted, $skipped already current ($total total) on $(where_am_i)"
