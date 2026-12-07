package com.ongero.app.data.api

import com.ongero.app.ui.screens.settings.SettingsCopy
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Delete Account, as a decision rather than as a screen.
 *
 * Tested on the JVM because the rule is a decision and reads best as one. NOT because
 * Robolectric is unavailable: an earlier version of this comment said build.gradle.kts
 * filters Robolectric out of testDebugUnitTest, and that is false — the exclusion at
 * build.gradle.kts:223-225 excludes the com.ongero.app.screenshot package, not Robolectric.
 * AccountWipeStorageTest in this same package is a Robolectric test and runs in the
 * default suite. A rule that could only be exercised
 * on a device is a rule nothing checks. [AccountWipe] therefore takes the world as a
 * [DeviceState] and the doing as a function, and decides only two things: the order,
 * and what the person may be told afterwards.
 *
 * The two failures worth this much machinery:
 *
 *  - reporting success with the bearer token still on the device. The person believes
 *    the account is gone; the handset can still authenticate as them.
 *  - clearing the credential first and then discovering the server cannot be reached.
 *    The server row then outlives the only token that could have deleted it, and no
 *    retry from this device can ever reach it.
 */
class AccountWipeTest {

    // ── order ──────────────────────────────────────────────────────────────────

    @Test
    fun `the server account goes first, while there is still a token to do it with`() {
        val plan = AccountWipe.plan(DeviceState())

        assertEquals(WipeStep.DELETE_SERVER_ACCOUNT, plan.first())
    }

    @Test
    fun `the session is cleared last, after everything that needs it`() {
        val plan = AccountWipe.plan(DeviceState(hasPendingTranscriptFile = true))

        assertEquals(WipeStep.CLEAR_SESSION, plan.last())
        assertTrue(
            "the plan must cover every step: $plan",
            plan.containsAll(WipeStep.entries.toList()),
        )
    }

    @Test
    fun `nothing is planned twice`() {
        val plan = AccountWipe.plan(DeviceState(hasPendingTranscriptFile = true))

        assertEquals(WipeStep.entries.size, plan.size)
        assertEquals(plan.size, plan.toSet().size)
    }

    @Test
    fun `the legacy user id goes before the device id that would resurrect it`() {
        // ongero_prefs holds anonymous_user_id, which SharedPrefsTokenStore.legacyId()
        // adopts as the device id when ongero_session has none (SessionManager.kt:61-63).
        // Clear the session first and the next launch regenerates the same device id
        // from the preference still sitting there, and authenticates straight back into
        // the account that was just deleted.
        val plan = AccountWipe.plan(DeviceState())

        assertTrue(
            "preferences must precede the session: $plan",
            plan.indexOf(WipeStep.CLEAR_APP_PREFERENCES) < plan.indexOf(WipeStep.CLEAR_SESSION),
        )
    }

    @Test
    fun `a device that never reached the server has no server step`() {
        // A fresh install that was opened once offline has nothing to delete remotely,
        // and a DELETE with no credential would only produce a 401 to explain away.
        val plan = AccountWipe.plan(DeviceState(hasServerAccount = false, hasAuthToken = false))

        assertFalse(plan.contains(WipeStep.DELETE_SERVER_ACCOUNT))
        assertEquals(WipeStep.CLEAR_SESSION, plan.last())
    }

    @Test
    fun `a token with no known user id still gets a server call`() {
        // The id is stored after the token (SessionManager.kt:200-201). A wipe that ran
        // between those two writes would otherwise skip the server and leave the row.
        val plan = AccountWipe.plan(DeviceState(hasServerAccount = false, hasAuthToken = true))

        assertEquals(WipeStep.DELETE_SERVER_ACCOUNT, plan.first())
    }

    @Test
    fun `a device with no pending transcript does not try to delete one`() {
        val plan = AccountWipe.plan(DeviceState(hasPendingTranscriptFile = false))

        assertFalse(plan.contains(WipeStep.DELETE_PENDING_TRANSCRIPT))
        // and the rest of the plan is still there, so this cannot pass on an empty one
        assertEquals(
            listOf(WipeStep.DELETE_SERVER_ACCOUNT, WipeStep.CLEAR_APP_PREFERENCES, WipeStep.CLEAR_SESSION),
            plan,
        )
    }

    @Test
    fun `the pending transcript goes before the preferences that point at it`() {
        val plan = AccountWipe.plan(DeviceState(hasPendingTranscriptFile = true))

        assertTrue(
            "transcript must precede the preference wipe: $plan",
            plan.indexOf(WipeStep.DELETE_PENDING_TRANSCRIPT) < plan.indexOf(WipeStep.CLEAR_APP_PREFERENCES),
        )
    }

    // ── the happy path, and what it is allowed to claim ────────────────────────

    @Test
    fun `a wipe that does every step in order reports COMPLETE`() = runTest {
        val done = mutableListOf<WipeStep>()

        val report = AccountWipe.wipe(DeviceState(hasPendingTranscriptFile = true)) {
            done += it
            StepResult.Ok
        }

        assertEquals(Outcome.COMPLETE, report.outcome)
        assertEquals(
            listOf(
                WipeStep.DELETE_SERVER_ACCOUNT,
                WipeStep.DELETE_PENDING_TRANSCRIPT,
                WipeStep.CLEAR_APP_PREFERENCES,
                WipeStep.CLEAR_SESSION,
            ),
            done,
        )
        assertEquals(done, report.attempted)
        assertEquals(emptyMap<WipeStep, StepResult.Failed>(), report.failed)
    }

    // ── partial failure: the dangerous cases ───────────────────────────────────

    @Test
    fun `a server call that times out never gets to clear the session`() = runTest {
        val done = mutableListOf<WipeStep>()

        val report = AccountWipe.wipe(DeviceState()) { step ->
            done += step
            if (step == WipeStep.DELETE_SERVER_ACCOUNT) {
                StepResult.Failed(retryable = true, message = "No connection.")
            } else {
                StepResult.Ok
            }
        }

        // The token is the only thing that can delete that row. Destroy it here and
        // the account is unreachable forever, from this device or any other.
        assertFalse("the session was cleared after a retryable failure", done.contains(WipeStep.CLEAR_SESSION))
        assertFalse(done.contains(WipeStep.CLEAR_APP_PREFERENCES))
        assertEquals(Outcome.INCOMPLETE, report.outcome)
        assertTrue(report.failed.containsKey(WipeStep.DELETE_SERVER_ACCOUNT))
    }

    @Test
    fun `a retryable server failure still deletes the plaintext transcript`() = runTest {
        // D6: the pending-keep transcript sits in filesDir as plaintext and its 24h
        // bound is a promise. It is local, so no network failure excuses leaving it.
        val done = mutableListOf<WipeStep>()

        AccountWipe.wipe(DeviceState(hasPendingTranscriptFile = true)) { step ->
            done += step
            if (step == WipeStep.DELETE_SERVER_ACCOUNT) {
                StepResult.Failed(retryable = true, message = "No connection.")
            } else {
                StepResult.Ok
            }
        }

        assertTrue("the plaintext transcript survived a network failure: $done", done.contains(WipeStep.DELETE_PENDING_TRANSCRIPT))
    }

    @Test
    fun `an INCOMPLETE wipe is never allowed to say the data is gone`() = runTest {
        val report = AccountWipe.wipe(DeviceState()) { step ->
            if (step == WipeStep.DELETE_SERVER_ACCOUNT) {
                StepResult.Failed(retryable = true, message = "No connection.")
            } else {
                StepResult.Ok
            }
        }

        assertNotEquals(Outcome.COMPLETE, report.outcome)
        assertFalse(
            "the message claims a deletion that did not happen: ${SettingsCopy.wipeResult(report)}",
            SettingsCopy.wipeResult(report).contains("removed"),
        )
        assertTrue(SettingsCopy.wipeResult(report).contains("Try again"))
    }

    @Test
    fun `a server that refuses us for good still erases the device, and says so`() = runTest {
        // 401 or 4xx: retrying unchanged will not help (ApiClient.kt:24, :132-137). The
        // person asked for their data off this handset, so the local wipe goes ahead —
        // but the copy may not pretend the server copy went with it.
        val done = mutableListOf<WipeStep>()

        val report = AccountWipe.wipe(DeviceState(hasPendingTranscriptFile = true)) { step ->
            done += step
            if (step == WipeStep.DELETE_SERVER_ACCOUNT) {
                StepResult.Failed(retryable = false, message = "That did not work.")
            } else {
                StepResult.Ok
            }
        }

        assertEquals(Outcome.LOCAL_ONLY, report.outcome)
        assertTrue(done.contains(WipeStep.CLEAR_SESSION))
        assertTrue(done.contains(WipeStep.CLEAR_APP_PREFERENCES))
        assertTrue(done.contains(WipeStep.DELETE_PENDING_TRANSCRIPT))
        // This assertion used to search for "All data has been removed" — a string
        // that exists in NO branch of wipeResult and nowhere in the codebase (it was
        // the pre-change toast). It was the only copy assertion on LOCAL_ONLY, and it
        // could not fail: replacing the LOCAL_ONLY message with the COMPLETE one —
        // telling a person their data is gone from our servers when the server
        // refused — left the suite green.
        //
        // So it is asserted positively now: LOCAL_ONLY must say the server copy may
        // still be there, and must NOT claim the servers were cleared.
        val said = SettingsCopy.wipeResult(report)
        assertTrue("LOCAL_ONLY does not admit the server copy may remain: $said",
            said.lowercase().contains("may still exist"))
        assertFalse("LOCAL_ONLY claims the servers were wiped: $said",
            said.lowercase().contains("from our servers"))
        assertNotEquals(
            "LOCAL_ONLY and COMPLETE must not read the same",
            SettingsCopy.wipeResult(report.copy(outcome = Outcome.COMPLETE)),
            said,
        )
    }

    // The `||` in AccountWipe.plan has two sufficient sides and only one was covered:
    // narrowing it to `hasAuthToken` alone survived the whole suite. An id with no
    // token still means there is certainly a server row.
    @Test
    fun `a known server account with no token still gets a server step`() {
        val plan = AccountWipe.plan(DeviceState(hasServerAccount = true, hasAuthToken = false))
        assertEquals(
            listOf(
                WipeStep.DELETE_SERVER_ACCOUNT,
                WipeStep.CLEAR_APP_PREFERENCES,
                WipeStep.CLEAR_SESSION,
            ),
            plan,
        )
    }

    // LOCAL_ONLY is the one outcome that tells the person their PHONE is clean. It
    // must therefore require that everything local actually went. Relaxing its
    // `failed.keys == setOf(DELETE_SERVER_ACCOUNT)` to `containsKey` survived the
    // suite, and that mutant reproduces failure mode #1 from AccountWipe's own
    // docstring: "Deleted from this phone" while the bearer token is still in
    // ongero_session.
    @Test
    fun `a wipe that also failed to clear the session is never LOCAL_ONLY`() {
        val plan = AccountWipe.plan(DeviceState())
        val outcome = AccountWipe.outcomeOf(
            plan = plan,
            attempted = plan,
            failed = linkedMapOf(
                WipeStep.DELETE_SERVER_ACCOUNT to
                    StepResult.Failed(retryable = false, message = "refused"),
                WipeStep.CLEAR_SESSION to
                    StepResult.Failed(retryable = true, message = "token still here"),
            ),
        )
        assertEquals(Outcome.INCOMPLETE, outcome)
    }

    @Test
    fun `a session that will not clear is not a complete wipe`() = runTest {
        // SharedPreferences.clear is unlikely to fail, but a wipe whose last step is
        // the credential must not be the one step nobody checks.
        val report = AccountWipe.wipe(DeviceState()) { step ->
            if (step == WipeStep.CLEAR_SESSION) {
                StepResult.Failed(retryable = true, message = "Could not clear the session.")
            } else {
                StepResult.Ok
            }
        }

        assertNotEquals(
            "reported success with the auth token still on the device",
            Outcome.COMPLETE,
            report.outcome,
        )
    }

    @Test
    fun `a transcript that will not delete is not a complete wipe either`() = runTest {
        val report = AccountWipe.wipe(DeviceState(hasPendingTranscriptFile = true)) { step ->
            if (step == WipeStep.DELETE_PENDING_TRANSCRIPT) {
                StepResult.Failed(retryable = true, message = "Could not delete the file.")
            } else {
                StepResult.Ok
            }
        }

        assertEquals(Outcome.INCOMPLETE, report.outcome)
    }

    @Test
    fun `COMPLETE requires that every planned step actually ran`() = runTest {
        // The guard against the whole class of bug where a step is quietly skipped:
        // no outcome of COMPLETE unless attempted == the plan and nothing failed.
        val state = DeviceState(hasPendingTranscriptFile = true)
        assertEquals(WipeStep.entries.size, AccountWipe.plan(state).size)
        for (skipped in AccountWipe.plan(state)) {
            val report = AccountWipe.wipe(state) { step ->
                if (step == skipped) StepResult.Failed(retryable = true, message = "x") else StepResult.Ok
            }
            assertNotEquals("skipping $skipped still read as COMPLETE", Outcome.COMPLETE, report.outcome)
        }
    }

    // ── the outcome rule on its own ────────────────────────────────────────────
    //
    // These two reach past `wipe` because `wipe` cannot currently produce the states
    // they describe. Both were mutation survivors: removing either guard below left
    // all seventeen other tests passing, which made each of them decoration.

    @Test
    fun `a step that was never reached is not COMPLETE, even with nothing failed`() {
        val plan = AccountWipe.plan(DeviceState(hasPendingTranscriptFile = true))

        val outcome = AccountWipe.outcomeOf(
            plan = plan,
            attempted = plan.dropLast(1), // the session was never cleared
            failed = emptyMap(),          // and nothing reported a failure
        )

        // The quiet version of the bug this whole file exists for: the credential is
        // still on the device and no step said so.
        assertNotEquals(Outcome.COMPLETE, outcome)
        assertEquals(Outcome.INCOMPLETE, outcome)
    }

    @Test
    fun `a server failure that could still succeed is never LOCAL_ONLY`() {
        val plan = AccountWipe.plan(DeviceState())

        val outcome = AccountWipe.outcomeOf(
            plan = plan,
            attempted = plan,
            failed = mapOf(
                WipeStep.DELETE_SERVER_ACCOUNT to StepResult.Failed(retryable = true, message = "No connection."),
            ),
        )

        // LOCAL_ONLY tells the person to contact us because the server refused. A
        // timeout is not a refusal, and that message would send them to support for
        // something a second tap would have fixed.
        assertEquals(Outcome.INCOMPLETE, outcome)
    }

    @Test
    fun `a wipe with nothing to delete remotely can still be COMPLETE`() = runTest {
        val state = DeviceState(hasServerAccount = false, hasAuthToken = false)
        val report = AccountWipe.wipe(state) { StepResult.Ok }

        assertEquals(Outcome.COMPLETE, report.outcome)
        assertEquals(listOf(WipeStep.CLEAR_APP_PREFERENCES, WipeStep.CLEAR_SESSION), report.attempted)
    }
}

/**
 * The words on the screen, asserted here because the composable cannot be rendered in
 * this suite. SettingsScreen.kt is a shell over these strings for exactly that reason.
 */
class SettingsCopyTest {

    @Test
    fun `the last-seen copy says out loud that it cuts both ways`() {
        val copy = (SettingsCopy.LAST_SEEN_TITLE + " " + SettingsCopy.LAST_SEEN_SUBTITLE).lowercase()

        // Owner decision D4: users.last_seen_enabled gates BOTH directions. Copy that
        // reads as "hide mine" is a lie about what the switch does — the person loses
        // everyone else's last seen too, and finds out by noticing it is missing.
        assertTrue("copy does not mention the other person at all: $copy", copy.contains("other") || copy.contains("everyone") || copy.contains("theirs"))
        assertTrue(
            "copy does not say the person stops seeing: $copy",
            copy.contains("stop seeing") || copy.contains("won't see") || copy.contains("cannot see"),
        )
    }

    @Test
    fun `the delete dialog admits that a report about you can outlive the account`() {
        val text = SettingsCopy.DELETE_ACCOUNT_BODY.lowercase()

        // Owner decision D7: report_evidence holds a 90-day pairing envelope that
        // survives both accounts. "Permanently delete all your data" is false while
        // that is true, and this dialog is the last thing the person reads first.
        assertTrue("the dialog does not mention a report at all: $text", text.contains("report"))
        assertTrue("the dialog does not say it is kept: $text", text.contains("90 days"))
    }

    @Test
    fun `the delete dialog admits that calls and feedback outlive the account too`() {
        val text = SettingsCopy.DELETE_ACCOUNT_BODY.lowercase()

        // The report was not the only survivor, and for a whole commit this dialog
        // said it was: "One thing stays: if someone has reported you...".
        //
        // MEASURED on PostgreSQL 15.20, deleting a user who had a call, a feedback
        // and an audit entry — all three rows are still there afterwards, with the
        // leaver anonymised. 005_delete_account_fks.sql gives calls.sharer_id and
        // calls.listener_id ON DELETE SET DEFAULT onto a tombstone user, and
        // feedbacks.by_user_id ON DELETE SET NULL; 006 nulls calls.share_id so the
        // call survives the share cascading away with its owner. Not one of those
        // foreign keys cascades the row itself. deploy/test-migrations.sh case 9b
        // asserts each survival by name, so the schema side is already guarded —
        // this is the sentence that has to agree with it.
        //
        // Asserted as "the dialog names both survivors", not as an exact phrase: the
        // wording is allowed to change, the admission is not.
        assertTrue(
            "the dialog does not admit that call records survive: $text",
            text.contains("call"),
        )
        assertTrue(
            "the dialog does not admit that feedback survives: $text",
            text.contains("feedback"),
        )

        // And the count has to be right. "One thing stays" in front of three
        // survivors is the exact defect this test exists for, so a dialog that
        // reverts to the singular fails here even if it still names the report.
        assertTrue(
            "the dialog still says only one thing survives: $text",
            !text.contains("one thing stays"),
        )
    }

    @Test
    fun `the delete dialog does not promise that everything goes`() {
        val text = SettingsCopy.DELETE_ACCOUNT_BODY.lowercase()

        // A denylist of three exact phrases is brittle, and provably so: setting the
        // body's first sentence to "This permanently deletes everything you have."
        // left this test green, so the dialog could promise total deletion and admit
        // something survives in the same breath.
        //
        // So the shape is asserted instead of three spellings: the words that make a
        // totality claim ("everything", "all") must not appear anywhere near the
        // words for removal, in either order.
        val totality = listOf("everything", "all your", "all of your", "all data")
        val removal = listOf("delete", "deletes", "deleted", "erase", "erases", "erased", "removed")
        for (t in totality) {
            var from = text.indexOf(t)
            while (from >= 0) {
                val window = text.substring(
                    maxOf(0, from - 40),
                    minOf(text.length, from + t.length + 40),
                )
                // "does not remove it" is the D7 disclosure and legitimately pairs a
                // removal word with nearby text; it is a NEGATED removal, so skip it.
                val negated = window.contains("does not remove") || window.contains("not remove")
                val hit = removal.firstOrNull { window.contains(it) }
                assertTrue(
                    "the dialog pairs a totality claim (\"$t\") with a removal word " +
                        "(\"$hit\") — it promises a total deletion that D7 makes false: $window",
                    hit == null || negated,
                )
                from = text.indexOf(t, from + 1)
            }
        }
    }

    // The INCOMPLETE sentence is the one the shipped app actually reaches, because the
    // server step runs first and always fails retryably until ApiClient can issue a
    // DELETE. It said "some of your data is still here" in a state where NOTHING had
    // been deleted, which implies the rest went.
    @Test
    fun `an incomplete wipe that deleted nothing says nothing was deleted`() = runTest {
        val report = AccountWipe.wipe(DeviceState()) {
            StepResult.Failed(retryable = true, message = "no connection")
        }
        assertEquals(Outcome.INCOMPLETE, report.outcome)
        assertTrue("something succeeded after all: ${report.succeeded}", report.succeeded.isEmpty())

        val said = SettingsCopy.wipeResult(report).lowercase()
        assertTrue("does not say nothing was deleted: $said", said.contains("nothing was deleted"))
        assertFalse("claims some data went when none did: $said", said.contains("some of your data"))
    }

    @Test
    fun `an incomplete wipe that did delete something says some is still here`() = runTest {
        // The transcript goes even when the server call fails retryably, so this is
        // the other shape and the two must not read the same.
        val report = AccountWipe.wipe(DeviceState(hasPendingTranscriptFile = true)) { step ->
            if (step == WipeStep.DELETE_SERVER_ACCOUNT) {
                StepResult.Failed(retryable = true, message = "no connection")
            } else {
                StepResult.Ok
            }
        }
        assertEquals(Outcome.INCOMPLETE, report.outcome)
        assertEquals(listOf(WipeStep.DELETE_PENDING_TRANSCRIPT), report.succeeded)

        val said = SettingsCopy.wipeResult(report).lowercase()
        assertTrue("does not say some is still here: $said", said.contains("some of your data"))
        assertFalse("claims nothing went when the transcript did: $said", said.contains("nothing was deleted"))
    }
}
