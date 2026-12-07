package com.ongero.app.screenshot

import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.captureRoboImage
import com.ongero.app.data.network.CallMode
import com.ongero.app.data.network.ChatMessage
import com.ongero.app.data.network.SignalingMessage
import com.ongero.app.ui.screens.call.CallInfo
import com.ongero.app.ui.screens.call.CallEscalation
import com.ongero.app.ui.screens.call.CallState
import com.ongero.app.ui.screens.call.QuietCallContent
import com.ongero.app.ui.screens.home.IncomingPreviewDialog
import com.ongero.app.ui.screens.sharer.CallRequest
import com.ongero.app.ui.screens.sharer.CallStyle
import com.ongero.app.ui.screens.sharer.Duration
import com.ongero.app.ui.screens.sharer.ReviewScreen
import com.ongero.app.ui.screens.sharer.SelectModeScreen
import com.ongero.app.ui.screens.sharer.Tone
import com.ongero.app.ui.screens.sharer.Topic
import com.ongero.app.ui.theme.OngeroTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Renders the Quiet Mode screens to PNGs, off-device.
 *
 * Same mechanism and the same exclusion as RedesignScreenshotTest — an authoring tool,
 * not a regression gate, skipped by the normal run. These use OngeroTheme rather than
 * RedesignTheme because Quiet Mode is in the live UI tree (REDESIGN_UI defaults to
 * false, app/build.gradle.kts:75), so this is what someone actually sees.
 *
 *     ./gradlew :app:testDebugUnitTest -Pscreenshots --tests '*QuietModeScreenshotTest'
 *
 * Images land in app/build/screenshots/.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [34], qualifiers = "w390dp-h844dp-xhdpi")
class QuietModeScreenshotTest {

    @get:Rule
    val compose = createComposeRule()

    private fun shot(name: String, night: Boolean = false, content: @Composable () -> Unit) {
        compose.setContent { OngeroTheme(darkTheme = night) { content() } }
        compose.onRoot().captureRoboImage("build/screenshots/quiet/$name.png")
    }

    private val transcript = listOf(
        ChatMessage(
            id = 1,
            text = "hi. i'm on a bus and i can't really talk right now",
            fromMe = true,
            atMillis = 0,
        ),
        ChatMessage(
            id = 2,
            text = "That's alright. Typing is fine. I'm here.",
            fromMe = false,
            atMillis = 0,
        ),
        ChatMessage(
            id = 3,
            text = "it's been a bad week and i didn't want to say it out loud " +
                "where someone might hear",
            fromMe = true,
            atMillis = 0,
        ),
        ChatMessage(
            id = 4,
            text = "You don't have to say it out loud. Take as long as you need.",
            fromMe = false,
            atMillis = 0,
        ),
    )

    private val callInfo = CallInfo(
        callId = "call_7f31",
        participantId = "4812",
        topic = Topic.SOMETHING_HARD,
        intent = "can't speak where i am",
        durationMinutes = 15,
        isListener = false,
    )

    // ── The sharer's choice ────────────────────────────────────────

    @Test
    fun modeDefault() = shot("01-choose-mode-voice-default") {
        SelectModeScreen(onBackClick = {}, onContinue = {})
    }

    @Test
    fun modeTypingPicked() {
        compose.setContent { OngeroTheme { SelectModeScreen(onBackClick = {}, onContinue = {}) } }
        // Selection is internal state, so it is driven the way a person drives it.
        compose.onNodeWithText("Typing — Quiet Mode").performClick()
        compose.onRoot().captureRoboImage("build/screenshots/quiet/02-choose-mode-typing.png")
    }

    @Test
    fun reviewTyping() = shot("03-review-typing") {
        ReviewScreen(
            callRequest = CallRequest(
                topic = Topic.SOMETHING_HARD,
                tone = Tone.HEAVY,
                intent = "can't speak where i am",
                duration = Duration.ENOUGH,
                style = CallStyle.TYPING,
            ),
        )
    }

    @Test
    fun reviewTalking() = shot("03b-review-talking") {
        ReviewScreen(
            callRequest = CallRequest(
                topic = Topic.SOMETHING_HARD,
                tone = Tone.HEAVY,
                intent = "can't speak where i am",
                duration = Duration.ENOUGH,
                style = CallStyle.SPEAKING,
            ),
        )
    }

    // ── What the listener is asked ─────────────────────────────────

    @Test
    fun incomingText() = shot("04-incoming-text") {
        Box {
            IncomingPreviewDialog(
                preview = SignalingMessage.IncomingPreview(
                    shareId = "share_2b90",
                    topic = "Something hard",
                    tone = "Heavy",
                    previewText = "can't speak where i am",
                    durationMinutes = 15,
                    countdownSeconds = 21,
                    mode = CallMode.TEXT,
                ),
                onAccept = {},
                onDecline = {},
            )
        }
    }

    @Test
    fun incomingVoice() = shot("04b-incoming-voice") {
        Box {
            IncomingPreviewDialog(
                preview = SignalingMessage.IncomingPreview(
                    shareId = "share_2b90",
                    topic = "Something hard",
                    tone = "Heavy",
                    previewText = "can't speak where i am",
                    durationMinutes = 15,
                    countdownSeconds = 21,
                    mode = CallMode.VOICE,
                ),
                onAccept = {},
                onDecline = {},
            )
        }
    }

    // ── The call itself ────────────────────────────────────────────

    @Test
    fun escalationIcon() = shot("10-quiet-call-icon", night = true) {
        // The call icon is present only because canRequest() is satisfied here:
        // text mode, CONNECTED, a live data channel, nothing already in flight.
        QuietCallContent(
            callInfo = callInfo,
            callState = CallState.CONNECTED,
            onEndCall = {},
            onEmergencyExit = {},
            messages = transcript,
            chatReady = true,
            escalation = CallEscalation.Escalation.Idle,
        )
    }

    @Test
    fun escalationAsked() = shot("11-quiet-asked-to-talk", night = true) {
        // Our own microphone is still CLOSED. The line says "Asked", not "Switching",
        // and the icon has gone because a second request is not a thing.
        QuietCallContent(
            callInfo = callInfo,
            callState = CallState.CONNECTED,
            onEndCall = {},
            onEmergencyExit = {},
            messages = transcript,
            chatReady = true,
            escalation = CallEscalation.Escalation.Requested(4),
        )
    }

    @Test
    fun escalationInvited() = shot("12-quiet-invited-to-talk", night = true) {
        // The screen someone sees when the other person asks to talk. NOTHING has
        // happened on this device. Both the body and the accept button name the
        // microphone, and "Stay on text" is a full button listed first rather than a
        // dismiss, because staying on text is not the lesser choice.
        QuietCallContent(
            callInfo = callInfo,
            callState = CallState.CONNECTED,
            onEndCall = {},
            onEmergencyExit = {},
            messages = transcript,
            chatReady = true,
            escalation = CallEscalation.Escalation.Invited(2),
        )
    }

    @Test
    fun quietCall() = shot("05-quiet-call", night = true) {
        QuietCallContent(
            callInfo = callInfo,
            callState = CallState.CONNECTED,
            onEndCall = {},
            onEmergencyExit = {},
            messages = transcript,
            remoteTyping = true,
            chatReady = true,
        )
    }

    @Test
    fun quietCallLight() = shot("05b-quiet-call-light") {
        QuietCallContent(
            callInfo = callInfo,
            callState = CallState.CONNECTED,
            onEndCall = {},
            onEmergencyExit = {},
            messages = transcript,
            remoteTyping = false,
            chatReady = true,
        )
    }

    // The opening silence — the state a person sees first, and the one most likely
    // to read as nothing happening.
    @Test
    fun quietCallEmptySharer() = shot("06-quiet-empty-sharer", night = true) {
        QuietCallContent(
            callInfo = callInfo,
            callState = CallState.CONNECTED,
            onEndCall = {},
            onEmergencyExit = {},
            messages = emptyList(),
            remoteTyping = false,
            chatReady = true,
        )
    }

    @Test
    fun quietCallEmptyListener() = shot("06b-quiet-empty-listener", night = true) {
        QuietCallContent(
            callInfo = callInfo.copy(isListener = true),
            callState = CallState.CONNECTED,
            onEndCall = {},
            onEmergencyExit = {},
            messages = emptyList(),
            remoteTyping = false,
            chatReady = true,
        )
    }

    // Connected, but the data channel has not opened: the composer is disabled and
    // has to say why, or it reads as the app being broken.
    @Test
    fun quietCallNotReady() = shot("07-quiet-channel-not-open", night = true) {
        QuietCallContent(
            callInfo = callInfo,
            callState = CallState.CONNECTED,
            onEndCall = {},
            onEmergencyExit = {},
            messages = emptyList(),
            remoteTyping = false,
            chatReady = false,
        )
    }

    // A line the channel refused. It must not look like it was sent.
    @Test
    fun quietCallUndelivered() = shot("08-quiet-undelivered", night = true) {
        QuietCallContent(
            callInfo = callInfo,
            callState = CallState.RECONNECTING,
            onEndCall = {},
            onEmergencyExit = {},
            messages = transcript + ChatMessage(
                id = 5,
                text = "are you still there",
                fromMe = true,
                atMillis = 0,
                delivered = false,
            ),
            remoteTyping = false,
            chatReady = false,
        )
    }

    // The same outage, one minute in. Past CallClock.OUTAGE_DOUBT_SECONDS the banner
    // has to stop claiming it is reconnecting: the peer is most likely gone, and this
    // chat is about to be ended by the outage rule rather than sit here forever.
    // Compare against 08 above, which is the same screen at outageSeconds = 0.
    @Test
    fun quietCallOutageDoubtful() = shot("09-quiet-peer-gone", night = true) {
        QuietCallContent(
            callInfo = callInfo,
            callState = CallState.RECONNECTING,
            onEndCall = {},
            onEmergencyExit = {},
            outageSeconds = 60,
            messages = transcript + ChatMessage(
                id = 5,
                text = "are you still there",
                fromMe = true,
                atMillis = 0,
                delivered = false,
            ),
            remoteTyping = false,
            chatReady = false,
        )
    }

}
