package com.ongero.app.data.api

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.ongero.app.data.PreferencesManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The two SharedPreferences writes AccountWipe orders, against real SharedPreferences.
 *
 * These were previously filed as "[UNKNOWN] by execution, verified only by reading",
 * on the stated grounds that this project's test suite cannot reach a SharedPreferences
 * call. That was wrong. app/build.gradle.kts:223-225 excludes the `com.ongero.app.screenshot`
 * PACKAGE from `testDebugUnitTest`; it does not exclude Robolectric, which is an
 * ordinary testImplementation (:297). This class lives outside that package, so it runs
 * in the DEFAULT suite with no -Pscreenshots.
 *
 * It matters which way round that is, because `isReturnDefaultValues = true` (:188)
 * means a NON-Robolectric test over these calls would pass for the wrong reason: every
 * getter would answer null whether or not clear() did anything. Robolectric gives real
 * SharedPreferences, so an assertion that a key is gone is an assertion about a write.
 *
 * The key under test is `anonymous_user_id`. It is the resurrection vector the whole
 * CLEAR_APP_PREFERENCES-before-CLEAR_SESSION ordering exists to destroy:
 * SharedPrefsTokenStore.legacyId() (SessionManager.kt:61-63) reads it out of
 * `ongero_prefs` and adopts it as the device id when `ongero_session` has none, so a
 * copy left behind re-authenticates into the account that was just deleted.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class AccountWipeStorageTest {

    private fun context(): Context = ApplicationProvider.getApplicationContext()

    @Test
    fun `clear empties ongero_prefs, including the key that would resurrect the account`() {
        val prefs = PreferencesManager(context())
        prefs.anonymousUserId = "resurrect-me"
        prefs.lastSeenEnabled = false
        assertEquals("precondition: the id was not stored", "resurrect-me", prefs.anonymousUserId)

        assertTrue("clear() reported a failed commit", prefs.clear())

        assertNull("anonymous_user_id survived the wipe", prefs.anonymousUserId)
        // Read through a second, independent handle on the same file, so this is a
        // fact about the file and not about one object's cache.
        assertNull(
            "anonymous_user_id is still in ongero_prefs on disk",
            context().getSharedPreferences("ongero_prefs", Context.MODE_PRIVATE)
                .getString("anonymous_user_id", null),
        )
        assertTrue(
            "ongero_prefs is not empty after clear(): " +
                context().getSharedPreferences("ongero_prefs", Context.MODE_PRIVATE).all.keys,
            context().getSharedPreferences("ongero_prefs", Context.MODE_PRIVATE).all.isEmpty(),
        )
    }

    @Test
    fun `clear empties ongero_session, so the bearer cannot be replayed`() {
        val store = SharedPrefsTokenStore(context())
        store.accessToken = "a-token-value"
        store.serverUserId = "server-id"
        store.expiresAtMillis = 1_900_000_000_000L
        // Presence only — the value is never asserted on or printed.
        assertTrue("precondition: no token was stored", store.accessToken != null)

        assertTrue("clear() reported a failed commit", store.clear())

        assertNull("the bearer token survived the wipe", store.accessToken)
        assertNull("the server user id survived the wipe", store.serverUserId)
        assertTrue(
            "ongero_session is not empty after clear(): " +
                context().getSharedPreferences("ongero_session", Context.MODE_PRIVATE).all.keys,
            context().getSharedPreferences("ongero_session", Context.MODE_PRIVATE).all.isEmpty(),
        )
    }

    /**
     * The ordering itself, end to end on real storage: the two files are cleared in
     * AccountWipe.plan's order and the device id does NOT come back afterwards.
     *
     * Clearing the session first is what this guards against — legacyId() would find
     * `anonymous_user_id` still sitting in `ongero_prefs` and adopt it, so the next
     * launch would hold the same device id as the deleted account.
     */
    @Test
    fun `clearing in the planned order leaves no device id to adopt`() {
        val prefs = PreferencesManager(context())
        val store = SharedPrefsTokenStore(context())
        prefs.anonymousUserId = "legacy-id"
        store.accessToken = "a-token-value"

        val plan = AccountWipe.plan(DeviceState())
        assertTrue(
            "the plan does not clear preferences before the session: $plan",
            plan.indexOf(WipeStep.CLEAR_APP_PREFERENCES) < plan.indexOf(WipeStep.CLEAR_SESSION),
        )

        for (step in plan) {
            when (step) {
                WipeStep.CLEAR_APP_PREFERENCES -> assertTrue(prefs.clear())
                WipeStep.CLEAR_SESSION -> assertTrue(store.clear())
                else -> Unit
            }
        }

        // A fresh store, as the next launch would build: its device id must be newly
        // generated, not the legacy one adopted out of ongero_prefs.
        val afterRestart = SharedPrefsTokenStore(context())
        assertFalse(
            "the deleted account's id was adopted as the device id on the next launch",
            afterRestart.deviceId == "legacy-id",
        )
    }
}
