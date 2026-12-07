package com.ongero.app.ui.screens.call

import com.ongero.app.data.api.StoredMedia
import com.ongero.app.data.api.UploadOutcome
import com.ongero.app.data.network.ChatMessage
import com.ongero.app.data.network.Delivery
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatAttachmentTest {

    private val pending = ChatMessage(
        id = 1, text = "Photo", fromMe = true, atMillis = 0, delivered = false,
    )

    private fun stored(id: String = "m-1") = UploadOutcome.Stored(
        StoredMedia(mediaId = id, contentType = "image/jpeg", byteSize = 48, purgeAt = null),
    )

    @Test
    fun `a successful upload is not yet a sent message`() {
        // The bytes are on the server; the RECIPIENT has not been told about them. The
        // message carrying the mediaId is a separate call with its own verdict, and
        // marking the bubble SENT here would claim a delivery on the strength of an
        // upload nobody has received.
        val r = ChatAttachment.resolve(pending, stored("m-9"))
        assertTrue("expected Send, got $r", r is ChatAttachment.Resolution.Send)
        r as ChatAttachment.Resolution.Send
        assertEquals("m-9", r.mediaId)
        assertEquals(Delivery.NOT_SENT, r.message.delivery)
    }

    @Test
    fun `a refusal stops, and carries the server's reason`() {
        val r = ChatAttachment.resolve(pending, UploadOutcome.Refused("The limit is 5 MB."))
        assertTrue(r is ChatAttachment.Resolution.Stop)
        val m = (r as ChatAttachment.Resolution.Stop).message
        assertEquals(Delivery.REFUSED, m.delivery)
        assertEquals("The limit is 5 MB.", m.refusedReason)
    }

    @Test
    fun `a retryable failure leaves an ordinary unsent message`() {
        // The moment failed, not the photo. This must stay NOT_SENT so the bubble
        // keeps its tap target — collapsing it into REFUSED would take away the retry
        // that WOULD have worked.
        val r = ChatAttachment.resolve(
            pending, UploadOutcome.Failed("No connection.", retryable = true),
        )
        val m = (r as ChatAttachment.Resolution.Stop).message
        assertEquals(Delivery.NOT_SENT, m.delivery)
        assertEquals(null, m.refusedReason)
    }

    @Test
    fun `a non-retryable failure is not offered a retry either`() {
        // The file went from the phone between picking and sending. Not the server's
        // judgement, same consequence: repeating ourselves cannot fix it.
        val r = ChatAttachment.resolve(
            pending,
            UploadOutcome.Failed("That file is no longer on this phone.", retryable = false),
        )
        val m = (r as ChatAttachment.Resolution.Stop).message
        assertEquals(Delivery.REFUSED, m.delivery)
        assertEquals("That file is no longer on this phone.", m.refusedReason)
    }

    @Test
    fun `the bubble keeps its identity so the transcript does not reorder`() {
        // Updated in place, not replaced. A new id would move the message under
        // someone who is watching it.
        for (outcome in listOf(
            stored(),
            UploadOutcome.Refused("no"),
            UploadOutcome.Failed("no", retryable = true),
            UploadOutcome.Failed("no", retryable = false),
        )) {
            val r = ChatAttachment.resolve(pending, outcome)
            val m = when (r) {
                is ChatAttachment.Resolution.Send -> r.message
                is ChatAttachment.Resolution.Stop -> r.message
            }
            assertEquals("outcome $outcome moved the bubble", pending.id, m.id)
            assertEquals(pending.atMillis, m.atMillis)
            assertTrue(m.fromMe)
        }
    }

    @Test
    fun `no outcome ever marks the photo delivered`() {
        // The one thing none of the four may do. A delivered bubble is the person
        // believing the thing they sent arrived.
        for (outcome in listOf(
            stored(),
            UploadOutcome.Refused("no"),
            UploadOutcome.Failed("no", retryable = true),
            UploadOutcome.Failed("no", retryable = false),
        )) {
            val r = ChatAttachment.resolve(pending, outcome)
            val m = when (r) {
                is ChatAttachment.Resolution.Send -> r.message
                is ChatAttachment.Resolution.Stop -> r.message
            }
            assertTrue("outcome $outcome reported the photo as delivered", !m.delivered)
        }
    }
}
