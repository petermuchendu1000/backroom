package com.ongero.app.data.network

import com.ongero.app.ui.screens.call.QuietChatCopy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * D8 gave a message a THIRD state, and the three must stay distinguishable.
 *
 *   SENT      on the wire and acknowledged.
 *   NOT_SENT  the transport did not carry it. Tapping again is worth something.
 *   REFUSED   the server looked at the bytes and said no. Tapping again is NOT.
 *
 * Collapsing the last two is the failure this file exists to prevent: it offers a
 * retry that cannot work, so the person sends the same photo twice and learns nothing
 * from either attempt.
 */
class DeliveryStateTest {

    private fun msg(delivered: Boolean = true, refused: String? = null) =
        ChatMessage(id = 1, text = "hi", fromMe = true, atMillis = 0, delivered = delivered, refusedReason = refused)

    @Test
    fun `the three states are distinct`() {
        assertEquals(Delivery.SENT, msg().delivery)
        assertEquals(Delivery.NOT_SENT, msg(delivered = false).delivery)
        assertEquals(Delivery.REFUSED, msg(delivered = false, refused = "too large").delivery)
    }

    @Test
    fun `a delivered message cannot also be refused`() {
        // The fourth state is meaningless, and two independent booleans would have
        // allowed it — leaving the UI to pick a winner silently. It throws instead.
        var threw = false
        try {
            ChatMessage(id = 1, text = "hi", fromMe = true, atMillis = 0, delivered = true, refusedReason = "too large")
        } catch (e: IllegalArgumentException) {
            threw = true
        }
        assertTrue("a delivered-and-refused message was constructed", threw)
    }

    @Test
    fun `an ordinary undelivered message is still retryable`() {
        // The existing behaviour must not regress: a transport failure IS worth
        // tapping, and that is the common case.
        assertEquals(Delivery.NOT_SENT, msg(delivered = false).delivery)
    }

    @Test
    fun `the refusal never invites the same photo back`() {
        val generic = QuietChatCopy.photoRefused(null).lowercase()
        val specific = QuietChatCopy.photoRefused("the limit is 5 MB").lowercase()

        assertTrue(generic.contains("could not be sent"))
        // D8 made the refusal VISIBLE. A visible refusal that says "try again" is
        // worse than a silent one: the person tries twice and learns nothing.
        assertFalse("the refusal invites a retry: $generic", generic.contains("try again"))
        assertFalse("the refusal invites a retry: $specific", specific.contains("try again"))
        // A specific reason is actionable; a generic one is not, so the server's words
        // are used when it gave any.
        assertTrue(specific.contains("5 mb"))
    }

    @Test
    fun `a refusal with no reason still says something`() {
        assertEquals("Photo could not be sent", QuietChatCopy.photoRefused(null))
        assertEquals("Photo could not be sent", QuietChatCopy.photoRefused("   "))
    }
}
