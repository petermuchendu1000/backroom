package com.ongero.app.screenshot

import androidx.compose.runtime.Composable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.onNodeWithText
// No `import androidx.compose.ui.test.assertExists`: assertExists is a MEMBER of
// SemanticsNodeInteraction, not an extension, so importing the name does not resolve
// and :app:compileDebugUnitTestKotlin fails — which takes down the whole Android job,
// including the 110 tests that have nothing to do with screenshots. The exclusion at
// app/build.gradle.kts filters this package out of the RUN, not out of COMPILATION.
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import com.github.takahirom.roborazzi.captureRoboImage
import com.ongero.app.data.PreferencesManager
import com.ongero.app.ui.screens.settings.SettingsCopy
import com.ongero.app.ui.screens.settings.SettingsScreen
import com.ongero.app.ui.theme.OngeroTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Renders the two settings controls that carry a promise, off-device.
 *
 * Same mechanism and the same exclusion as the other screenshot tests: an authoring
 * tool, not a regression gate, skipped by the normal run.
 *
 *     sh gradlew :app:testDebugUnitTest -Pscreenshots --tests '*SettingsScreenshotTest'
 *
 * These two exist because their WORDS are the product, not their layout. Last Seen is
 * reciprocal, so a subtitle that only mentions hiding yours describes half the switch.
 * Delete Account does not delete everything, because a report's evidence outlives it,
 * and the dialog is the last thing a person reads before choosing. Both sentences are
 * checked by tests elsewhere; this is where someone can actually look at them.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class SettingsScreenshotTest {

    @get:Rule
    val compose = createComposeRule()

    private fun prefs() = PreferencesManager(ApplicationProvider.getApplicationContext())

    private fun shot(name: String, night: Boolean = true, content: @Composable () -> Unit) {
        compose.setContent { OngeroTheme(darkTheme = night) { content() } }
        compose.onRoot().captureRoboImage("build/screenshots/settings/$name.png")
    }

    @Test
    fun settingsPrivacy() = shot("01-settings-privacy") {
        SettingsScreen(preferencesManager = prefs())
    }

    @Test
    fun settingsPrivacyLight() = shot("01b-settings-privacy-light", night = false) {
        SettingsScreen(preferencesManager = prefs())
    }

    /**
     * The dialog, opened by actually tapping the row rather than by rendering the
     * private composable directly — so the screenshot proves the row reaches it.
     */
    @Test
    fun deleteAccountDialog() {
        compose.setContent { OngeroTheme(darkTheme = true) { SettingsScreen(preferencesManager = prefs()) } }
        // performScrollTo() first: at w390dp-h844dp the Delete Account row is below the
        // fold, so performClick() alone lands outside the window, no dialog opens, and
        // the assertion below fails for a reason that has nothing to do with the dialog.
        compose.onNodeWithText("Delete Account").performScrollTo().performClick()
        compose.waitForIdle()
        // onNode(isDialog()), not onRoot(): Compose renders a Dialog into its OWN
        // window, so it is not in the main root's tree. Captured through onRoot() this
        // test still passes and still writes a PNG — of the settings list, with no
        // dialog on it. assertExists() below is what stops it going quietly wrong
        // again, since a missing dialog would otherwise just be an ordinary-looking
        // screenshot of the wrong screen.
        compose.onNode(isDialog()).assertExists()
        compose.onNode(isDialog()).captureRoboImage("build/screenshots/settings/02-delete-account.png")
    }

    /**
     * Not a rendering check: a guard on the sentence itself. The dialog is where the
     * person is told that deleting their account does not remove a report's evidence,
     * and that sentence is the one thing on the screen that must not quietly go.
     */
    @Test
    fun theDeleteDialogAdmitsWhatSurvives() {
        val body = SettingsCopy.DELETE_ACCOUNT_BODY
        assert(body.contains("90 days")) { "the dialog no longer states how long evidence is kept: $body" }
        assert(body.contains("does not remove")) {
            "the dialog no longer admits that deleting the account leaves the report behind: $body"
        }
    }

    @Test
    fun theLastSeenSubtitleDescribesBothDirections() {
        val sub = SettingsCopy.LAST_SEEN_SUBTITLE
        assert(sub.contains("stop seeing")) {
            "Last Seen is reciprocal, but the subtitle only describes hiding yours: $sub"
        }
    }
}
