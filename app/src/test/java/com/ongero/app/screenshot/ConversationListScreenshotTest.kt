package com.ongero.app.screenshot

import androidx.compose.runtime.Composable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import com.github.takahirom.roborazzi.captureRoboImage
import com.ongero.app.data.api.ConversationListRules.LastSeen
import com.ongero.app.data.api.ConversationListRules.State
import com.ongero.app.ui.screens.conversations.ConversationItem
import com.ongero.app.ui.screens.conversations.ConversationListScreen
import com.ongero.app.ui.screens.conversations.ConversationListState
import com.ongero.app.ui.theme.OngeroTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The conversation list, off-device.
 *
 * An authoring tool, not a regression gate: excluded from the normal run by
 * app/build.gradle.kts, same as the other screenshot tests.
 *
 *     sh gradlew :app:testDebugUnitTest -Pscreenshots -Proborazzi.test.record=true \
 *       --tests '*ConversationListScreenshotTest'
 *
 * The states worth LOOKING at are the ones whose correctness is a judgement rather than
 * a layout: a row with last seen hidden next to one that shows it, a closed thread that
 * is present but carries no badge, and an empty list that explains itself.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class ConversationListScreenshotTest {

    @get:Rule
    val compose = createComposeRule()

    private fun shot(name: String, night: Boolean = true, content: @Composable () -> Unit) {
        compose.setContent { OngeroTheme(darkTheme = night) { content() } }
        compose.onRoot().captureRoboImage("build/screenshots/conversations/$name.png")
    }

    private val rows = listOf(
        ConversationItem(
            id = "1", peerLabel = "Listener #4812", state = State.KEPT,
            // Shown: this peer has last seen on, and so does the reader.
            lastSeen = LastSeen.Day("Active today"),
            hint = "New message", badge = "3",
        ),
        ConversationItem(
            id = "2", peerLabel = "Listener #1190", state = State.KEPT,
            // Hidden: either side has last seen off. The row shows NO line here at
            // all — not "Offline", not a dash. That absence is the thing to look at.
            lastSeen = LastSeen.Hidden,
            hint = "You replied", badge = null,
        ),
        ConversationItem(
            id = "3", peerLabel = "Listener #7731", state = State.PENDING_KEEP,
            lastSeen = LastSeen.Day("Active yesterday"),
            hint = "You sent an attachment", badge = null,
        ),
        ConversationItem(
            id = "4", peerLabel = "Listener #2056", state = State.GONE,
            lastSeen = LastSeen.Hidden,
            // Present, marked Ended, and deliberately carrying no badge even though
            // messages went unread: there is nothing to go back to.
            hint = "New message", badge = null,
        ),
    )

    @Test
    fun populated() = shot("01-conversations") {
        ConversationListScreen(state = ConversationListState.Ready(rows))
    }

    @Test
    fun populatedLight() = shot("01b-conversations-light", night = false) {
        ConversationListScreen(state = ConversationListState.Ready(rows))
    }

    @Test
    fun empty() = shot("02-conversations-empty") {
        ConversationListScreen(state = ConversationListState.Ready(emptyList()))
    }

    @Test
    fun failed() = shot("03-conversations-failed") {
        ConversationListScreen(
            state = ConversationListState.Failed("No connection. Check your network and try again."),
        )
    }

    /**
     * The same failure, where retrying cannot work.
     *
     * Worth looking at NEXT TO 03: the difference is that the button is gone, not
     * greyed. A 4xx or a rejected token will refuse the identical request again, and an
     * action that can only fail is worse than no action. Capturing both is how that
     * stays visible to a reader rather than living only in a boolean.
     */
    @Test
    fun failedWithNoRetry() = shot("03b-conversations-failed-no-retry") {
        ConversationListScreen(
            state = ConversationListState.Failed(
                "This device needs to sign in again before your conversations can load.",
                canRetry = false,
            ),
        )
    }

    @Test
    fun loading() = shot("04-conversations-loading") {
        ConversationListScreen(state = ConversationListState.Loading)
    }
}
