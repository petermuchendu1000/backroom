package com.ongero.app.screenshot

import android.graphics.drawable.ColorDrawable
import androidx.compose.runtime.Composable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import com.github.takahirom.roborazzi.captureRoboImage
import com.ongero.app.data.api.ConversationListRules.State
import com.ongero.app.data.network.ChatMessage
import com.ongero.app.ui.screens.conversations.ThreadScreen
import com.ongero.app.ui.theme.OngeroTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * One conversation, off-device.
 *
 * An authoring tool, not a regression gate: excluded from the normal run by
 * app/build.gradle.kts, same as the other screenshot tests.
 *
 *     sh gradlew :app:testDebugUnitTest -Pscreenshots --tests '*ThreadScreenshotTest'
 *
 * The states worth LOOKING at are the ones where correctness is a judgement rather than
 * a layout: a thread that ended still renders its transcript but offers no composer and
 * no call icon, the three delivery states sit next to each other so NOT_SENT and REFUSED
 * can be told apart at a glance, and a kept thread with nothing in it is what someone
 * actually sees today, because no transcript survives the call that produced it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class ThreadScreenshotTest {

    @get:Rule
    val compose = createComposeRule()

    private fun shot(name: String, night: Boolean = true, content: @Composable () -> Unit) {
        compose.setContent { OngeroTheme(darkTheme = night) { content() } }
        compose.onRoot().captureRoboImage("build/screenshots/thread/$name.png")
    }

    /**
     * All three delivery states in one transcript, on purpose.
     *
     * D8's whole point is that "Not sent" and a refusal are different things: one is
     * worth tapping and one is not. Rendering them apart would let them drift into
     * looking alike without anyone noticing.
     */
    private val messages = listOf(
        ChatMessage(id = 1, text = "Thank you for listening earlier.", fromMe = true, atMillis = 0),
        ChatMessage(id = 2, text = "Any time. How are you doing today?", fromMe = false, atMillis = 1),
        ChatMessage(id = 3, text = "A bit better, I think.", fromMe = true, atMillis = 2),
        // Transport failed. Tapping again is worth something.
        ChatMessage(id = 4, text = "Sorry, patchy signal here.", fromMe = true, atMillis = 3, delivered = false),
        // The server judged the bytes. Tapping again is NOT worth anything, so this
        // bubble must not offer a tap target.
        ChatMessage(
            id = 5,
            text = "Photo",
            fromMe = true,
            atMillis = 4,
            delivered = false,
            refusedReason = "That file is too large to send.",
        ),
    )

    @Test
    fun live() = shot("01-thread-kept") {
        ThreadScreen(
            peerLabel = "Listener #4812",
            state = State.KEPT,
            messages = messages,
            draft = "",
            onDraftChange = {},
            onSend = {},
        )
    }

    @Test
    fun liveLight() = shot("01b-thread-kept-light", night = false) {
        ThreadScreen(
            peerLabel = "Listener #4812",
            state = State.KEPT,
            messages = messages,
            draft = "",
            onDraftChange = {},
            onSend = {},
        )
    }

    /** With something typed, so the send control is in its enabled state. */
    @Test
    fun drafting() = shot("02-thread-drafting") {
        ThreadScreen(
            peerLabel = "Listener #4812",
            state = State.KEPT,
            messages = messages,
            draft = "I wanted to say",
            onDraftChange = {},
            onSend = {},
        )
    }

    /**
     * The one the list screen promises: "the row still opens; what it opens is a
     * read-only view". No composer, and no call icon either.
     */
    @Test
    fun ended() = shot("03-thread-gone") {
        ThreadScreen(
            peerLabel = "Listener #2056",
            state = State.GONE,
            messages = messages.take(3),
            draft = "",
            onDraftChange = {},
            onSend = {},
        )
    }

    /** Nobody has kept it yet. Nothing has ended, and the notice must not say so. */
    @Test
    fun pending() = shot("04-thread-pending") {
        ThreadScreen(
            peerLabel = "Listener #7731",
            state = State.PENDING_KEEP,
            messages = messages.take(2),
            draft = "",
            onDraftChange = {},
            onSend = {},
        )
    }

    /**
     * A photo bubble in both of its honest states, side by side.
     *
     * The loaded one is a local Drawable rather than a url: Robolectric has no network,
     * and the thing being checked is that the image LAYS OUT inside the bubble — capped
     * height, clipped corners, words underneath when there are any. The placeholder one
     * is what a screen that cannot build an authenticated url actually renders, which is
     * a real state and not a test fixture.
     */
    @Test
    fun photos() = shot("06-thread-photos") {
        ThreadScreen(
            peerLabel = "Listener #4812",
            state = State.KEPT,
            messages = listOf(
                ChatMessage(id = 1, text = "Here's the view I told you about.", fromMe = true, atMillis = 0),
                // Words and a photo together: 007 allows either half to be absent, so
                // both arrangements have to render.
                ChatMessage(
                    id = 2, text = "This one.", fromMe = true, atMillis = 1,
                    mediaId = "aaaa-loaded",
                ),
                // A photo with no words at all.
                ChatMessage(id = 3, text = "", fromMe = false, atMillis = 2, mediaId = "bbbb-loaded"),
                // D8 under an image: refused, and carrying no tap target.
                ChatMessage(
                    id = 4, text = "", fromMe = true, atMillis = 3,
                    delivered = false,
                    refusedReason = "That photo is too large. The limit is 5 MB.",
                    mediaId = "cccc-refused",
                ),
            ),
            draft = "",
            onDraftChange = {},
            onSend = {},
            imageModelFor = { id ->
                // A refused photo has no bytes on the server, so the host has nothing
                // to resolve for it. That asymmetry is the point of the shot.
                if (id.endsWith("loaded")) ColorDrawable(0xFF4A3F8C.toInt()) else null
            },
        )
    }

    /**
     * What opening a kept conversation actually shows today.
     *
     * CallManager.clearChat() drops the transcript when the call ends and nothing writes
     * it anywhere, so there is no history to render. Captured deliberately rather than
     * hidden behind a fixture: this is the gap, and it should be looked at.
     */
    @Test
    fun keptButEmpty() = shot("05-thread-kept-empty") {
        ThreadScreen(
            peerLabel = "Listener #1190",
            state = State.KEPT,
            messages = emptyList(),
            draft = "",
            onDraftChange = {},
            onSend = {},
        )
    }
}
