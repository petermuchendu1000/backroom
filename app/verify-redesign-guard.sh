#!/bin/sh
# Verifies the guard in app/build.gradle.kts that keeps the unfinished redesign UI out
# of a release build.
#
# The hole this guard closes: REDESIGN_UI was a defaultConfig buildConfigField driven by
# -PredesignUi, so `assembleRelease -PredesignUi=true` built green and emitted a release
# BuildConfig with REDESIGN_UI = true. The 14 `if (BuildConfig.REDESIGN_UI)` branches in
# app/src/main/java/com/ongero/app/navigation/OngeroNavGraph.kt then served the
# unfinished flow from a shipped APK.
#
# Run from the repository root:   sh app/verify-redesign-guard.sh
# Add --offline after the script name to pass --offline through to Gradle.
#
# Exits 0 only if all four cases hold. No `|| true`, no `2>/dev/null`: a swallowed
# failure here would be worse than no script.

set -u

GRADLE_EXTRA="${1:-}"
RELEASE_BC=app/build/generated/source/buildConfig/release/com/ongero/app/BuildConfig.java
DEBUG_BC=app/build/generated/source/buildConfig/debug/com/ongero/app/BuildConfig.java

if [ ! -f gradlew ]; then
    echo "FATAL: run this from the repository root (no ./gradlew here)."
    exit 2
fi

executed=0
failed=0

# Reads REDESIGN_UI out of a generated BuildConfig.java. Fails loudly rather than
# returning an empty string, so a missing file cannot read as "false".
redesign_field() {
    if [ ! -f "$1" ]; then
        echo "MISSING-FILE"
        return
    fi
    awk '/boolean REDESIGN_UI/ { print ($0 ~ /true/) ? "true" : "false" }' "$1"
}

check() {
    # check <name> <expected-exit: 0|nonzero> <expected-field: true|false|skip> <bc-file> <gradle args...>
    name=$1; want_exit=$2; want_field=$3; bc=$4; shift 4
    executed=$((executed + 1))
    echo "--------------------------------------------------------------------"
    echo "CASE $executed: $name"
    echo "  sh gradlew $* $GRADLE_EXTRA"

    # Exit code is taken from gradlew directly, not through a pipe.
    out=$(sh gradlew "$@" $GRADLE_EXTRA --no-daemon 2>&1)
    rc=$?
    echo "  exit=$rc"

    bad=""
    if [ "$want_exit" = "0" ] && [ "$rc" -ne 0 ]; then
        bad="expected the build to SUCCEED, it exited $rc"
    fi
    if [ "$want_exit" = "nonzero" ] && [ "$rc" -eq 0 ]; then
        bad="expected the build to FAIL, it exited 0"
    fi

    if [ -z "$bad" ] && [ "$want_exit" = "nonzero" ]; then
        # A failure for some unrelated reason would not prove the guard fired.
        #
        # This used to match the bare task NAME, which Gradle prints as a plain
        # "> Task :app:assertRedesignUiOffInRelease" header on EVERY release
        # invocation, success or failure. So it was satisfied by any failing release
        # build, and the case passed against a guard whose body had been replaced by
        # `if (false)` — measured, with an unrelated compile error supplying the
        # non-zero exit. That made CASE 1, the only case covering the loud guard,
        # unable to fail for the right reason.
        #
        # Gradle's own two spellings of "this task failed" are matched instead.
        case "$out" in
            *"assertRedesignUiOffInRelease FAILED"*) : ;;
            *"Execution failed for task ':app:assertRedesignUiOffInRelease'"*) : ;;
            *) bad="the build failed, but NOT in assertRedesignUiOffInRelease (so this proves nothing about the guard)" ;;
        esac
    fi

    if [ -z "$bad" ] && [ "$want_field" != "skip" ]; then
        got=$(redesign_field "$bc")
        echo "  REDESIGN_UI in $bc = $got (want $want_field)"
        if [ "$got" != "$want_field" ]; then
            bad="REDESIGN_UI is $got, want $want_field"
        fi
    fi

    if [ -n "$bad" ]; then
        failed=$((failed + 1))
        echo "  FAIL: $bad"
        echo "  ---- gradle output ----"
        echo "$out" | sed 's/^/  | /'
    else
        echo "  PASS"
    fi
}

# 1. The guard must reject. This is the case the whole guard exists for: the forbidden
#    thing is deliberately re-introduced on the command line.
check "release build asking for the redesign is REFUSED" \
    nonzero skip "" \
    :app:compileReleaseKotlin -PredesignUi=true

# 2. No false positive: an ordinary release still builds, with the flag off.
check "ordinary release build succeeds, REDESIGN_UI=false" \
    0 false "$RELEASE_BC" \
    :app:generateReleaseBuildConfig --rerun-tasks

# 2b. The check task is in the release graph at all.
#
#     CASE 3 below isolates the pin with `-x assertRedesignUiOffInRelease`, and `-x`
#     on a name Gradle does not know is a hard error. So CASE 3 does not merely
#     exclude mechanism 2, it REQUIRES mechanism 2 to exist — which means deleting
#     the task makes CASE 3 fail with "Task 'assertRedesignUiOffInRelease' not found",
#     a message about the pin it was trying to isolate. The two mechanisms are
#     coupled in the verification even though they are independent in the build.
#
#     This case owns that coupling explicitly: if the task is ever renamed or
#     removed, THIS is the case that says so, by name, before CASE 3 fails obscurely.
executed=$((executed + 1))
echo "--------------------------------------------------------------------"
echo "CASE $executed: the guard task is registered and in the release graph"
graph=$(sh gradlew :app:compileReleaseKotlin --dry-run $GRADLE_EXTRA --no-daemon 2>&1)
graph_rc=$?
if [ "$graph_rc" -ne 0 ]; then
    failed=$((failed + 1))
    echo "  FAIL: could not read the release task graph (exit $graph_rc)"
    echo "$graph" | sed 's/^/  | /'
else
    case "$graph" in
        *":app:assertRedesignUiOffInRelease"*)
            echo "  PASS" ;;
        *)
            failed=$((failed + 1))
            echo "  FAIL: assertRedesignUiOffInRelease is NOT in the release task graph;"
            echo "        mechanism 2 is gone and CASE 3 below cannot isolate the pin" ;;
    esac
fi

# 3. The buildConfigField override, on its own. The check task is excluded from the
#    graph, so only the `release { buildConfigField(... "false") }` pin is left. A
#    release BuildConfig must still say false even with the property set — this is what
#    makes the guard structural rather than one `if` in a build script.
#    Depends on CASE 2b: `-x` requires the task to exist.
check "pin alone keeps REDESIGN_UI=false even with the flag set" \
    0 false "$RELEASE_BC" \
    :app:generateReleaseBuildConfig --rerun-tasks -PredesignUi=true \
    -x assertRedesignUiOffInRelease

# 4. The guard must not break the flag's legitimate use.
check "debug build with the flag still gets REDESIGN_UI=true" \
    0 true "$DEBUG_BC" \
    :app:generateDebugBuildConfig --rerun-tasks -PredesignUi=true

echo "===================================================================="
echo "$executed executed / $failed failed / 0 skipped"
if [ "$failed" -ne 0 ]; then
    exit 1
fi
exit 0
