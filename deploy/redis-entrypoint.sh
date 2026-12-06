#!/bin/sh
# Ongero — Redis entrypoint. Turns on AOF without destroying the existing dataset.
#
# WHY APPENDONLY
#
# redis:7-alpine with no command runs RDB-only on Redis 7's default save points:
#
#     save 3600 1   300 100   60 10000
#
# At this product's write rate the first rule is the binding one. A single new
# write — one block, one abuse report — can sit in memory, unsaved, for up to an
# hour. Those are exactly the two key families deliberately given NO expiry in
# internal/redis/client.go, i.e. the ones meant to outlive everything else in
# there. A block is a safety decision someone made about a person they wanted to
# get away from; losing it silently puts them back in contact.
#
# `docker compose restart` is clean — Redis saves on SIGTERM. An OOM kill, a
# `docker kill`, or the host losing power is not. appendfsync everysec takes the
# exposure from up to an hour down to about a second.
#
# WHY THIS IS NOT JUST `command: redis-server --appendonly yes`
#
# Because that silently deletes the entire dataset. Verified on redis-server
# 7.0.15: starting with appendonly yes, an existing dump.rdb and no AOF makes
# Redis load the absent (therefore empty) AOF and never look at the RDB.
#
#     RDB-only data dir, restart with --appendonly yes    ->  DBSIZE 0
#     CONFIG SET appendonly yes first, then that restart  ->  DBSIZE intact
#
# It is not a bug and not version-specific. src/server.c loadDataFromDisk() is
# the same in 7.0 and in the 7.4 this image ships:
#
#     if (server.aof_state == AOF_ON) { loadAppendOnlyFiles(...) }
#     else                            { rdbLoad(...) }
#
# The RDB is simply never consulted once AOF is on. The log still says "Ready to
# accept connections" and nothing anywhere says the data went away.
#
# Redis' own documented migration is the second line above: enable AOF on a
# RUNNING server, so the first rewrite is produced from live memory. This script
# does that once, automatically, before the real server starts — so the compose
# change is safe to deploy onto a volume that already holds data, and safe to
# re-run afterwards.
#
# Nothing here ever deletes dump.rdb. If the conversion produces an AOF that
# does not match, the script refuses to start and says how to back out.
#
# Tested by deploy/test-redis-durability.sh.
set -eu

DATA_DIR="${REDIS_DATA_DIR:-/data}"

# Passed to every redis-server below, so the manifest path this script tests for
# cannot drift from the directory the server actually writes.
AOF_DIR_NAME=appendonlydir

RDB="$DATA_DIR/dump.rdb"
MANIFEST="$DATA_DIR/$AOF_DIR_NAME/appendonly.aof.manifest"
LEGACY_AOF="$DATA_DIR/appendonly.aof"

SOCK=/tmp/aof-migration.sock
TEMP_LOG=/tmp/aof-migration.log
TEMP_PID=/tmp/aof-migration.pid

# In the container this hands off to the image's own entrypoint, which chowns
# /data to the redis user and then `exec gosu redis` — so the migration above may
# run as root and still leave the real server unprivileged, with any file it
# created re-owned. Verified against docker-library/redis 7.4/alpine.
# The override exists only so deploy/test-redis-durability.sh can drive this same
# script on a host that has neither docker-entrypoint.sh nor gosu.
: "${REDIS_HANDOFF:=docker-entrypoint.sh redis-server}"

# Overriding `entrypoint` in compose does NOT clear the image's CMD, so this
# script can be handed a bare "redis-server" as its first argument. Passing that
# through would land it after the flags below, where redis-server reads it as a
# second value for --appenddirname and refuses to start. docker-compose.yml also
# sets `command: []`; this makes that belt-and-braces rather than load-bearing,
# and makes `docker compose run redis redis-server --port 1234` work.
if [ "${1:-}" = "redis-server" ]; then
    shift
fi

log()  { echo "redis-entrypoint: $*"; }
die()  { echo "redis-entrypoint: FATAL: $*" >&2; exit 1; }

dump_temp_log() {
    if [ -f "$TEMP_LOG" ]; then
        echo "--- temporary redis log ---" >&2
        cat "$TEMP_LOG" >&2
        echo "---------------------------" >&2
    fi
}

# A bounded poll. No output is discarded: the command's own stderr is captured
# into $out and shown by the caller on failure, and running out of attempts is
# itself the failure signal, so this cannot pass by swallowing an error.
temp_is_up() {
    out=$(redis-cli -s "$SOCK" PING 2>&1) && [ "$out" = "PONG" ]
}

# start_temp <yes|no> — a private Redis on a unix socket only (port 0 disables
# TCP), so it cannot be reached by anything and cannot clash with a port.
# --save '' because this instance must not touch dump.rdb.
start_temp() {
    rm -f "$SOCK" "$TEMP_LOG"
    redis-server \
        --dir "$DATA_DIR" \
        --port 0 \
        --unixsocket "$SOCK" \
        --appenddirname "$AOF_DIR_NAME" \
        --appendonly "$1" \
        --save '' \
        --daemonize yes \
        --logfile "$TEMP_LOG" \
        --pidfile "$TEMP_PID"

    i=0
    while ! temp_is_up; do
        i=$((i + 1))
        if [ "$i" -ge 150 ]; then
            echo "redis-entrypoint: last redis-cli output: $out" >&2
            dump_temp_log
            die "the temporary redis (appendonly $1) never became ready"
        fi
        sleep 0.1
    done
}

stop_temp() {
    # SHUTDOWN closes the connection, so redis-cli reports an I/O error even when
    # it worked. That is why its result is not the check — the loop below is, and
    # it fails loudly if the server is still answering.
    redis-cli -s "$SOCK" SHUTDOWN NOSAVE >/dev/null 2>&1 || :
    i=0
    while temp_is_up; do
        i=$((i + 1))
        [ "$i" -lt 150 ] || die "the temporary redis would not shut down"
        sleep 0.1
    done
    rm -f "$SOCK"
}

temp_info() {
    redis-cli -s "$SOCK" INFO persistence | tr -d '\r' |
        awk -F: -v k="$1" '$1 == k { print $2 }'
}

convert_rdb_to_aof() {
    log "RDB present with no AOF — converting in place, from memory, before AOF is enabled."
    start_temp no

    before=$(redis-cli -s "$SOCK" DBSIZE)
    log "  the RDB holds $before key(s)"

    res=$(redis-cli -s "$SOCK" CONFIG SET appendonly yes)
    [ "$res" = "OK" ] || die "CONFIG SET appendonly yes answered '$res'"

    i=0
    while [ "$(temp_info aof_rewrite_in_progress)" != "0" ]; do
        i=$((i + 1))
        [ "$i" -lt 600 ] || die "the first AOF rewrite did not finish within 60s"
        sleep 0.1
    done

    status=$(temp_info aof_last_bgrewrite_status)
    [ "$status" = "ok" ] || { dump_temp_log; die "the first AOF rewrite reported '$status'"; }
    enabled=$(temp_info aof_enabled)
    [ "$enabled" = "1" ] || die "AOF still reads as disabled (aof_enabled:$enabled) after the rewrite"

    stop_temp
    [ -f "$MANIFEST" ] || die "the rewrite reported ok but wrote no manifest at $MANIFEST"

    # Load the AOF the way the real server is about to, and refuse to start on any
    # discrepancy. dump.rdb has not been touched, so backing out is one rm.
    start_temp yes
    after=$(redis-cli -s "$SOCK" DBSIZE)
    stop_temp

    if [ "$after" != "$before" ]; then
        die "$(printf '%s\n' \
            "the converted AOF loads $after key(s) but the RDB held $before." \
            "  REFUSING TO START rather than serve a dataset that lost keys." \
            "  dump.rdb is untouched. To go back to RDB-only:" \
            "    rm -rf $DATA_DIR/$AOF_DIR_NAME" \
            "  then start without this entrypoint.")"
    fi

    log "  verified: the AOF loads $after key(s), matching the RDB. Conversion complete."
}

if [ -f "$MANIFEST" ]; then
    log "AOF already present — nothing to convert."
elif [ -f "$LEGACY_AOF" ]; then
    # Redis 7 upgrades a pre-7 single-file AOF into the manifest layout itself, and
    # that file is already the authoritative copy, so converting from the RDB here
    # would overwrite newer data with older.
    log "pre-7 single-file AOF present — Redis upgrades it in place; nothing to convert."
elif [ ! -f "$RDB" ]; then
    log "no existing dataset — starting with AOF from the first write."
else
    convert_rdb_to_aof
fi

# cd because the image's entrypoint runs `find .` to re-own the data directory.
cd "$DATA_DIR"

log "starting redis with appendonly yes, appendfsync everysec"
# Word splitting on $REDIS_HANDOFF is deliberate: it is a command, not a filename.
# RDB save points are left at Redis' defaults — AOF is the durability guarantee,
# the snapshot stays as the fast-restart and backup format.
# shellcheck disable=SC2086
exec $REDIS_HANDOFF \
    --dir "$DATA_DIR" \
    --appendonly yes \
    --appendfsync everysec \
    --appenddirname "$AOF_DIR_NAME" \
    "$@"
