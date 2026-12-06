#!/bin/sh
# Tests deploy/redis-entrypoint.sh against a real redis-server.
#
# Run it from anywhere:   sh deploy/test-redis-durability.sh
# Requires redis-server and redis-cli on PATH. It does NOT skip when they are
# missing — a verification that quietly passes because it did not run is worse
# than no verification, so it exits non-zero and says so.
#
# Nothing here touches the deployed stack. Every case builds its own data
# directory under a temporary root and runs a private Redis on a high port.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
ENTRYPOINT="$SCRIPT_DIR/redis-entrypoint.sh"
[ -f "$ENTRYPOINT" ] || { echo "cannot find $ENTRYPOINT" >&2; exit 1; }

for bin in redis-server redis-cli; do
    command -v "$bin" >/dev/null || {
        echo "FAIL: $bin is not on PATH. This test needs a real Redis;" >&2
        echo "      it will not report success without running." >&2
        exit 1
    }
done

ROOT=$(mktemp -d)
trap 'rm -rf "$ROOT"' EXIT
PORT=7401
FAILURES=0
CHECKS=0

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { CHECKS=$((CHECKS + 1)); printf '  \033[32mok\033[0m   %s\n' "$*"; }
bad()  { CHECKS=$((CHECKS + 1)); FAILURES=$((FAILURES + 1)); printf '  \033[31mFAIL\033[0m %s\n' "$*"; }
is()   { # is <label> <actual> <expected>
    if [ "$2" = "$3" ]; then ok "$1: $2"; else bad "$1: got '$2', expected '$3'"; fi
}

# "not up yet" is this function's normal answer, so redis-cli's own complaint is
# noise. Nothing is hidden by it: wait_up prints the server log when it gives up,
# and running out of attempts is the failure, not a silent pass.
up()   { redis-cli -p "$PORT" PING 2>/dev/null | grep -q PONG; }

wait_up() {
    i=0
    while ! up; do
        i=$((i + 1))
        [ "$i" -lt 150 ] || { echo "  server never came up; log:" >&2; cat "$1/server.log" >&2; return 1; }
        sleep 0.1
    done
}

stop() {
    # SHUTDOWN closes the connection, so redis-cli reports an I/O error even on
    # success. Its result is therefore not the check; the loop below is.
    redis-cli -p "$PORT" SHUTDOWN NOSAVE >/dev/null 2>&1 || :
    i=0
    while up; do i=$((i + 1)); [ "$i" -lt 150 ] || return 1; sleep 0.1; done
}

# Start a server directly, with no entrypoint. Used to build fixtures and as the
# red control.
raw_redis() { # raw_redis <dir> <appendonly yes|no>
    redis-server --dir "$1" --port "$PORT" --appendonly "$2" --save '' \
        --daemonize yes --logfile "$1/server.log" --pidfile "$1/server.pid"
    wait_up "$1"
}

# Run the thing under test.
entrypoint() { # entrypoint <dir>
    REDIS_DATA_DIR="$1" REDIS_HANDOFF=redis-server \
        sh "$ENTRYPOINT" --port "$PORT" --daemonize yes \
            --logfile "$1/server.log" --pidfile "$1/server.pid" > "$1/entrypoint.log" 2>&1 \
        || { echo "  entrypoint exited non-zero; output:" >&2; cat "$1/entrypoint.log" >&2; return 1; }
    wait_up "$1"
}

# An RDB-only data directory holding the two key families that must never be lost.
rdb_fixture() { # rdb_fixture <dir>
    mkdir -p "$1"
    raw_redis "$1" no
    redis-cli -p "$PORT" SADD "blocked_users:alice" "bob" "carol" >/dev/null
    redis-cli -p "$PORT" SET "report:r1" '{"about":"bob","evidence":"kept"}' >/dev/null
    redis-cli -p "$PORT" SAVE >/dev/null
    stop
    [ -f "$1/dump.rdb" ] || { echo "fixture produced no dump.rdb" >&2; exit 1; }
}

# ---------------------------------------------------------------------------
say "RED CONTROL — the naive change, on the same fixture."
say "  If this ever stops losing data, redis-entrypoint.sh is no longer needed."
D="$ROOT/control"; rdb_fixture "$D"
raw_redis "$D" yes
is "DBSIZE after a naive restart with --appendonly yes" "$(redis-cli -p "$PORT" DBSIZE)" "0"
# SCARD, not SMEMBERS: redis-cli prints one empty line for an empty set, so a
# line count reads 1 and the assertion would be comparing the wrong thing.
is "members left in the block set" "$(redis-cli -p "$PORT" SCARD blocked_users:alice)" "0"
stop
# dump.rdb is still there: the data was ignored, not deleted. That is what makes
# the refusal path in the entrypoint recoverable.
is "dump.rdb still on disk" "$([ -f "$D/dump.rdb" ] && echo yes || echo no)" "yes"

# ---------------------------------------------------------------------------
say "CASE 1 — empty data directory. Nothing to convert, AOF from the first write."
D="$ROOT/fresh"; mkdir -p "$D"
entrypoint "$D"
redis-cli -p "$PORT" SET "report:new" "written-after-conversion" >/dev/null
is "appendonly" "$(redis-cli -p "$PORT" CONFIG GET appendonly | tail -1)" "yes"
is "appendfsync" "$(redis-cli -p "$PORT" CONFIG GET appendfsync | tail -1)" "everysec"
stop
is "an AOF manifest was created" "$([ -f "$D/appendonlydir/appendonly.aof.manifest" ] && echo yes || echo no)" "yes"
entrypoint "$D"
is "the new key survived a restart" "$(redis-cli -p "$PORT" GET report:new)" "written-after-conversion"
stop

# ---------------------------------------------------------------------------
say "CASE 2 — RDB-only directory with data. The case the red control destroys."
D="$ROOT/convert"; rdb_fixture "$D"
entrypoint "$D"
is "DBSIZE" "$(redis-cli -p "$PORT" DBSIZE)" "2"
is "the block survived" "$(redis-cli -p "$PORT" SMEMBERS blocked_users:alice | sort | tr '\n' ',')" "bob,carol,"
is "the report survived" "$(redis-cli -p "$PORT" GET report:r1)" '{"about":"bob","evidence":"kept"}'
is "appendonly is on" "$(redis-cli -p "$PORT" CONFIG GET appendonly | tail -1)" "yes"
stop
is "dump.rdb was not deleted" "$([ -f "$D/dump.rdb" ] && echo yes || echo no)" "yes"

# ---------------------------------------------------------------------------
say "CASE 3 — the same directory again. The conversion must not re-run or lose anything."
grep -q "converting in place" "$D/entrypoint.log" && ok "case 2 did convert (log says so)" || bad "case 2 did not take the conversion branch"
entrypoint "$D"
is "DBSIZE unchanged" "$(redis-cli -p "$PORT" DBSIZE)" "2"
grep -q "AOF already present" "$D/entrypoint.log" && ok "took the already-converted branch" || bad "re-ran the conversion on an AOF directory"
stop

# ---------------------------------------------------------------------------
say "CASE 4 — appendonlydir exists but holds no manifest (interrupted conversion)."
say "  Testing for the DIRECTORY instead of the manifest would skip the conversion here"
say "  and lose everything, exactly as the red control does."
D="$ROOT/halfdone"; rdb_fixture "$D"; mkdir -p "$D/appendonlydir"
entrypoint "$D"
is "DBSIZE" "$(redis-cli -p "$PORT" DBSIZE)" "2"
is "the block survived" "$(redis-cli -p "$PORT" SMEMBERS blocked_users:alice | sort | tr '\n' ',')" "bob,carol,"
stop

# ---------------------------------------------------------------------------
say "CASE 5 — pre-7 single-file appendonly.aof. Already authoritative; must not be"
say "  overwritten from an older RDB."
D="$ROOT/legacy"; rdb_fixture "$D"
printf '*2\r\n$6\r\nSELECT\r\n$1\r\n0\r\n*3\r\n$3\r\nSET\r\n$11\r\nreport:aof1\r\n$6\r\nnewest\r\n' > "$D/appendonly.aof"
entrypoint "$D"
is "the AOF's own key loaded" "$(redis-cli -p "$PORT" GET report:aof1)" "newest"
stop
grep -q "single-file AOF present" "$D/entrypoint.log" && ok "took the legacy branch" || bad "did not take the legacy branch"

# ---------------------------------------------------------------------------
say "CASE 6 — a leading \"redis-server\" argument, which is what the image's CMD becomes"
say "  when compose overrides the entrypoint. It must be absorbed, not passed through."
D="$ROOT/cmdarg"; mkdir -p "$D"
REDIS_DATA_DIR="$D" REDIS_HANDOFF=redis-server \
    sh "$ENTRYPOINT" redis-server --port "$PORT" --daemonize yes \
        --logfile "$D/server.log" --pidfile "$D/server.pid" > "$D/entrypoint.log" 2>&1 \
    && ok "started with a stray redis-server argument" \
    || { bad "refused to start with a stray redis-server argument"; cat "$D/entrypoint.log" >&2; }
if wait_up "$D"; then
    is "appendonly is still on" "$(redis-cli -p "$PORT" CONFIG GET appendonly | tail -1)" "yes"
    stop
else
    bad "never came up with a stray redis-server argument"
fi

# ---------------------------------------------------------------------------
printf '\n'
if [ "$FAILURES" -eq 0 ]; then
    printf '\033[32m%s checks passed, 0 failed.\033[0m\n' "$CHECKS"
else
    printf '\033[31m%s checks run, %s FAILED.\033[0m\n' "$CHECKS" "$FAILURES"
fi
exit "$([ "$FAILURES" -eq 0 ] && echo 0 || echo 1)"
