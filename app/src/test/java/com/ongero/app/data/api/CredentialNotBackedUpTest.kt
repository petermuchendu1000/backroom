package com.ongero.app.data.api

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The credential must not leave this phone in a backup.
 *
 * THE DEVICE ID IS THE ENTIRE CREDENTIAL. POST /auth/anonymous takes `deviceId` and
 * nothing else (backend/rest-api/src/modules/auth/dto/auth.dto.ts:4-11) and returns a
 * bearer token for the matching row. There is no password, no second factor, no proof
 * of possession — whoever holds the string holds the account, and with it the
 * conversations, call records and subscription attached to it.
 *
 * Both rule files shipped as the Android Studio templates with EVERY RULE COMMENTED
 * OUT, so the default applied and `android:allowBackup="true"` put SharedPreferences
 * — the credential — into the user's cloud backup. For an anonymous mental-health
 * service, restoring that backup onto another handset hands over the account.
 *
 * This is a source scan because the defect is configuration, not behaviour: no test
 * of the running app could have caught it, and the app behaves identically either way.
 */
class CredentialNotBackedUpTest {

    private val backupRules = File("src/main/res/xml/backup_rules.xml")
    private val extractionRules = File("src/main/res/xml/data_extraction_rules.xml")
    private val manifest = File("src/main/AndroidManifest.xml")

    /** XML with comment blocks stripped, so a commented-out rule cannot read as a rule. */
    private fun rulesOf(f: File): String {
        assertTrue("${f.path} does not exist", f.isFile)
        return f.readText().replace(Regex("(?s)<!--.*?-->"), "")
    }

    /**
     * The two SharedPreferences files that between them hold the credential.
     *
     * `ongero_session` holds the device id, the bearer token and the server's user id
     * (SessionManager.kt:87). `ongero_prefs` holds `anonymous_user_id`, which
     * SessionManager.legacyId() (SessionManager.kt:62-63) ADOPTS as the device id when
     * the session file has none — so excluding one without the other leaves the account
     * recoverable from the one left behind.
     */
    private val credentialPrefs = listOf("ongero_session.xml", "ongero_prefs.xml")

    @Test
    fun `the prefs names here are the ones the code actually uses`() {
        // Without this the scans below are green against names nothing writes, which
        // is the vacuous green this project keeps finding. A rename in SessionManager
        // or PreferencesManager must break this test, not silently re-expose the
        // credential while the backup rules keep excluding a file that no longer exists.
        val session = File("src/main/java/com/ongero/app/data/api/SessionManager.kt").readText()
        val prefs = File("src/main/java/com/ongero/app/data/PreferencesManager.kt").readText()
        assertTrue("SessionManager no longer uses ongero_session", session.contains("\"ongero_session\""))
        assertTrue("PreferencesManager no longer uses ongero_prefs", prefs.contains("\"ongero_prefs\""))
        // legacyId() reaching into the other file is why BOTH are excluded.
        assertTrue(
            "SessionManager no longer reads ongero_prefs; re-check which files hold the credential",
            session.contains("\"ongero_prefs\""),
        )
    }

    @Test
    fun `cloud backup excludes the credential on every Android version`() {
        // Two files because each is ignored by the versions the other covers:
        // backup_rules for API 30 and below, data_extraction_rules for 31 and above.
        // Fixing one alone fixes half the installed base.
        for (f in listOf(backupRules, extractionRules)) {
            val rules = rulesOf(f)
            for (pref in credentialPrefs) {
                assertTrue(
                    "${f.name} does not exclude $pref from backup",
                    rules.contains("""<exclude domain="sharedpref" path="$pref"/>"""),
                )
            }
        }
    }

    @Test
    fun `device transfer excludes it too`() {
        val rules = rulesOf(extractionRules)
        val transfer = rules.substringAfter("<device-transfer>", "").substringBefore("</device-transfer>")
        assertTrue("there is no device-transfer section at all", transfer.isNotBlank())
        for (pref in credentialPrefs) {
            assertTrue(
                "device-transfer does not exclude $pref; a transfer would copy an unrevocable credential onto a second handset",
                transfer.contains(pref),
            )
        }
    }

    @Test
    fun `the pending transcript does not leave the phone either`() {
        // Owner decision D6 lets a pending-keep Quiet Mode transcript sit in filesDir
        // as plaintext for up to 24 hours. The threat model D6 accepted was someone
        // holding the UNLOCKED PHONE. A cloud account is a different threat and was
        // not in it.
        for (f in listOf(backupRules, extractionRules)) {
            assertTrue(
                "${f.name} does not exclude filesDir, where D6's plaintext transcript sits",
                rulesOf(f).contains("""<exclude domain="file" path="."/>"""),
            )
        }
    }

    @Test
    fun `the manifest still points at both rule files`() {
        // An exclusion in a file the manifest does not reference protects nothing.
        val m = manifest.readText()
        assertTrue("manifest does not set fullBackupContent", m.contains("android:fullBackupContent=\"@xml/backup_rules\""))
        assertTrue(
            "manifest does not set dataExtractionRules",
            m.contains("android:dataExtractionRules=\"@xml/data_extraction_rules\""),
        )
    }

    @Test
    fun `no rule file is left as an empty template`() {
        // The original defect: both files existed, both were referenced, and both
        // contained nothing but commented-out samples. Presence was never the test.
        for (f in listOf(backupRules, extractionRules)) {
            val rules = rulesOf(f)
            val excludes = Regex("<exclude ").findAll(rules).count()
            assertEquals(
                "${f.name} has no active rules once comments are stripped — it is still a template",
                true, excludes >= 3,
            )
        }
    }
}
