package com.ongero.app.data.network

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Test

/**
 * The two states a message is not allowed to be in.
 *
 * Both are enforced in `init` rather than checked at the bubble, because by the time a
 * composable is deciding what to draw, the wrong thing has already been constructed and
 * something has to pick a winner silently.
 */
class ChatMessageTest {

    @Test
    fun `words alone are a message`() {
        val message = ChatMessage(id = 1, text = "Hello.", fromMe = true, atMillis = 0)
        assertEquals(Delivery.SENT, message.delivery)
    }

    @Test
    fun `a photo alone is a message, with no words at all`() {
        // 007_chat_threads.sql allows body IS NULL when media_id is present, so the
        // client must too. A rule requiring text would make a photo-only message
        // unconstructable here while the server accepted it, and the two would disagree
        // about what the person had just sent.
        val message = ChatMessage(
            id = 2,
            text = "",
            fromMe = true,
            atMillis = 0,
            mediaId = "11111111-1111-4111-8111-111111111111",
        )
        assertNotNull(message.mediaId)
    }

    @Test
    fun `neither words nor a photo is not a message`() {
        // Mirrors the server's CHECK. An empty bubble renders as something the other
        // person failed to receive, and nobody can delete it.
        val thrown = assertThrows(IllegalArgumentException::class.java) {
            ChatMessage(id = 3, text = "   ", fromMe = true, atMillis = 0)
        }
        assertNotNull(thrown.message)
    }

    @Test
    fun `a message cannot have both arrived and been refused`() {
        // The fourth state is meaningless: delivered says the body reached the server,
        // a refusal says it did not. Two independent booleans would have allowed it.
        assertThrows(IllegalArgumentException::class.java) {
            ChatMessage(
                id = 4,
                text = "Photo",
                fromMe = true,
                atMillis = 0,
                delivered = true,
                refusedReason = "too large",
            )
        }
    }

    @Test
    fun `the three delivery states are derived, not stored twice`() {
        // Read through `delivery` rather than the pair, so a caller cannot invent a
        // fourth reading by combining the flags itself.
        val sent = ChatMessage(id = 5, text = "a", fromMe = true, atMillis = 0)
        val notSent = ChatMessage(id = 6, text = "a", fromMe = true, atMillis = 0, delivered = false)
        val refused = ChatMessage(
            id = 7, text = "a", fromMe = true, atMillis = 0,
            delivered = false, refusedReason = "no",
        )
        assertEquals(Delivery.SENT, sent.delivery)
        assertEquals(Delivery.NOT_SENT, notSent.delivery)
        assertEquals(Delivery.REFUSED, refused.delivery)
    }
}
