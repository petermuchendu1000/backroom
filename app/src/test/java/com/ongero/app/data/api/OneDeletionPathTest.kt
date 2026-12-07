package com.ongero.app.data.api

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * There is ONE deletion path, and only it may say a deletion happened.
 *
 * The redesign flow had a second one. It cleared `ongero_prefs` and toasted
 * "Account deleted" — no server DELETE, and no clear of `ongero_session`, so the
 * bearer token, the server's user id and the device id all survived and the next
 * launch authenticated straight back into the account the person had just been told
 * was gone. It was gated off in release (app/build.gradle.kts:168 pins REDESIGN_UI to
 * false), so it was never a published claim; it was one build flag away from being one.
 *
 * Both screens now run AccountWipe and report through SettingsCopy.wipeResult, which
 * says "removed" only for Outcome.COMPLETE. These scans keep it that way.
 */
class OneDeletionPathTest {

    private val mainSources: List<File> =
        File("src/main/java").walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()

    private fun codeOf(f: File): String =
        // Comments are not claims. The redesign file documents the old behaviour in a
        // comment that quotes the very string this test forbids, and a scan that could
        // not tell the two apart would have to choose between a false positive and
        // deleting the explanation.
        f.readLines()
            .filterNot { it.trimStart().startsWith("//") || it.trimStart().startsWith("*") }
            .joinToString("\n")

    @Test
    fun `the scan is looking at the real source set`() {
        assertTrue(
            "found ${mainSources.size} Kotlin files under src/main/java; wrong directory",
            mainSources.size > 50,
        )
    }

    @Test
    fun `only wipeResult may tell someone their account was deleted`() {
        val offenders = mainSources
            .filter { f ->
                val code = codeOf(f)
                code.contains("\"Account deleted") && !code.contains("fun wipeResult")
            }
            .map { it.name }
        assertEquals(
            "a screen hardcodes a deletion claim instead of reporting AccountWipe's outcome: $offenders",
            emptyList<String>(), offenders,
        )
    }

    @Test
    fun `nothing clears the session or preferences outside the wipe`() {
        // PreferencesManager.clear() and TokenStore.clear() are the two destructive
        // calls. Either one on its own is the defect: prefs alone leaves the token,
        // and session alone leaves anonymous_user_id, which SessionManager.legacyId()
        // adopts to regenerate the SAME device id.
        val allowed = setOf(
            "AccountWipe.kt",               // the rule itself
            "SettingsScreen.kt",            // runs the plan
            "RedesignSettingsAndHelp.kt",   // runs the same plan
            "PreferencesManager.kt",        // defines clear()
            "SessionManager.kt",            // defines clear()
        )
        val offenders = mainSources
            .filter { f -> codeOf(f).contains("preferencesManager.clear()") || codeOf(f).contains("store.clear()") }
            .map { it.name }
            .filterNot { it in allowed }
        assertEquals(
            "a file clears account storage outside the one deletion path: $offenders",
            emptyList<String>(), offenders,
        )
    }

    @Test
    fun `no shipped screen asks for location`() {
        // LocationPermissionScreen had zero callers, asked for ACCESS_COARSE_LOCATION,
        // and told the person "This helps us avoid matching you with people nearby" —
        // in an app whose manifest declares no location permission at all, so the
        // request could only ever have been denied. Deleted; this stops it returning.
        val offenders = mainSources
            .filter { codeOf(it).contains("ACCESS_COARSE_LOCATION") || codeOf(it).contains("ACCESS_FINE_LOCATION") }
            .map { it.name }
        assertEquals("a shipped screen requests location: $offenders", emptyList<String>(), offenders)
    }
}
