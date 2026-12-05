package com.ongero.app.data.network

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * [CallManager.canRetry] — which lines the transcript may offer to send again.
 *
 * The transcript labels a refused line "Not sent — tap and try again" and now has a
 * tap behind it. The danger in that is the opposite of the original bug: a retry
 * offered on the wrong line, or one that reports success without sending anything,
 * would relabel the line as delivered, and the person would believe the hardest
 * sentence they wrote had arrived when it had not.
 *
 * The first version of this file tested retryChatMessage directly and was worthless:
 * with no WebRTCManager in a JVM test that method returns false for every input, so
 * deleting both of its guards left all three tests green. The decision lives in
 * canRetry, which is pure, and these tests die when it changes.
 */
class ChatRetryTest {

    private fun line(
        id: Long = 1,
        fromMe: Boolean = true,
        delivered: Boolean = false,
    ) = ChatMessage(
        id = id,
        text = "are you still there",
        fromMe = fromMe,
        atMillis = 0,
        delivered = delivered,
    )

    @Test
    fun `our own undelivered line can be sent again`() {
        assertTrue(CallManager.canRetry(line(fromMe = true, delivered = false)))
    }

    @Test
    fun `a delivered line is not offered a retry`() {
        assertFalse(CallManager.canRetry(line(fromMe = true, delivered = true)))
    }

    @Test
    fun `the other person's line is never resent from here`() {
        assertFalse(CallManager.canRetry(line(fromMe = false, delivered = false)))
    }

    // Their line marked undelivered cannot arise today — nothing sets delivered
    // false on a received message — but the retry must stay off it if that changes,
    // because resending someone else's words as our own is the worst outcome here.
    @Test
    fun `the other person's delivered line is not retryable either`() {
        assertFalse(CallManager.canRetry(line(fromMe = false, delivered = true)))
    }

    // The wiring, as far as a JVM test can see it: with no channel the retry must
    // fail rather than relabel anything as delivered. This one does NOT prove the
    // guards — it proves the method does not claim success out of thin air.
    @Test
    fun `with no channel the retry fails rather than claiming delivery`() {
        val before = CallManager.chatMessages.value
        assertFalse(CallManager.retryChatMessage(line()))
        assertTrue(
            "retry with no channel changed the transcript: ${CallManager.chatMessages.value}",
            CallManager.chatMessages.value == before,
        )
    }
}
