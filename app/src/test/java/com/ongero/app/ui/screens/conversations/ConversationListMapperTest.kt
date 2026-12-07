package com.ongero.app.ui.screens.conversations

import com.ongero.app.data.api.ConversationListRules.LastSeen
import com.ongero.app.data.api.ConversationListRules.State
import com.ongero.app.data.api.ConversationRow
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationListMapperTest {

    private val utc = ZoneId.of("UTC")
    private val today = LocalDate.of(2026, 12, 7)
    private val me = "aaaaaaaa-0000-0000-0000-00000000ffff"

    private fun row(
        id: String? = "11111111-1111-4111-8111-111111111111",
        state: String? = "kept",
        peerId: String? = "bbbbbbbb-0000-0000-0000-000000004812",
        unread: Int? = 0,
        lastSenderId: String? = null,
        lastHasMedia: Boolean? = false,
        peerLastActiveDay: String? = null,
    ) = ConversationRow(
        id = id, state = state, keptAt = null, keepDeadline = null, closedAt = null,
        lastActivityAt = "2026-12-07T10:00:00Z", lastSenderId = lastSenderId,
        lastHasMedia = lastHasMedia, peerId = peerId, unread = unread,
        peerSentN = 0, myAckedN = 0, mySentN = 0, peerLastActiveDay = peerLastActiveDay,
    )

    @Test
    fun `a row with no id is dropped rather than rendered`() {
        // LazyColumn keys on id. A null one cannot be opened, acked or keyed, so a
        // tappable row that leads nowhere is strictly worse than no row.
        assertNull(ConversationListMapper.toItem(row(id = null), me, today, utc))
        assertEquals(
            1,
            ConversationListMapper.toItems(listOf(row(id = null), row()), me, today, utc).size,
        )
    }

    @Test
    fun `a closed conversation gets no unread badge`() {
        // An unread count on a thread nobody can reply to is a prompt to do something
        // that is not possible. The row still appears — that is how leaving stays
        // visible to the person who was left.
        val gone = ConversationListMapper.toItem(row(state = "gone", unread = 7), me, today, utc)!!
        assertEquals(State.GONE, gone.state)
        assertNull(gone.badge)

        val kept = ConversationListMapper.toItem(row(state = "kept", unread = 7), me, today, utc)!!
        assertEquals("7", kept.badge)
    }

    @Test
    fun `an unknown state is not kept, so it cannot be typed into`() {
        val item = ConversationListMapper.toItem(row(state = "archived"), me, today, utc)!!
        assertEquals(State.UNKNOWN, item.state)
    }

    @Test
    fun `the peer is never given a name`() {
        val item = ConversationListMapper.toItem(row(), me, today, utc)!!
        // Shortened for reading, not for secrecy — the id is already an opaque uuid.
        assertEquals("Listener #4812", item.peerLabel)
        assertTrue(item.peerLabel.length < 20)
    }

    @Test
    fun `a peer we have no id for is still labelled, not blank`() {
        val item = ConversationListMapper.toItem(row(peerId = null), me, today, utc)!!
        assertEquals("Listener", item.peerLabel)
    }

    @Test
    fun `the hint says who sent, and never what they said`() {
        val mine = ConversationListMapper.toItem(row(lastSenderId = me), me, today, utc)!!
        assertEquals("You replied", mine.hint)

        val theirs = ConversationListMapper.toItem(row(lastSenderId = "someone-else"), me, today, utc)!!
        assertEquals("New message", theirs.hint)

        val attachment =
            ConversationListMapper.toItem(row(lastHasMedia = true, lastSenderId = me), me, today, utc)!!
        assertEquals("You sent an attachment", attachment.hint)
    }

    @Test
    fun `before this device knows its own id, the hint does not guess`() {
        // myUserId is null until the device has authenticated. "New message" is true
        // either way; claiming "You replied" from a null comparison would not be.
        val item = ConversationListMapper.toItem(row(lastSenderId = me), myUserId = null, today, utc)!!
        assertEquals("New message", item.hint)
    }

    @Test
    fun `a hidden last seen stays hidden all the way to the row`() {
        // D4 is reciprocal. The whole chain — server null, rules Hidden, row Hidden —
        // preserves "we were not told", because the screen renders NOTHING for Hidden
        // and would have to invent a string for anything else.
        val item = ConversationListMapper.toItem(row(peerLastActiveDay = null), me, today, utc)!!
        assertEquals(LastSeen.Hidden, item.lastSeen)

        val shown = ConversationListMapper.toItem(
            row(peerLastActiveDay = "2026-12-06T00:00:00Z"), me, today, utc,
        )!!
        assertEquals(LastSeen.Day("Active yesterday"), shown.lastSeen)
    }
}

class ConversationListCopyTest {

    @Test
    fun `the empty state explains why it is empty`() {
        val body = ConversationListCopy.EMPTY_BODY.lowercase()
        // "No conversations" alone reads as a failure on a screen someone has just been
        // sent to. The rule that produced the emptiness is the thing worth saying.
        assertTrue("the empty state does not mention keeping: $body", body.contains("keep"))
        assertTrue("the empty state does not say it takes both: $body", body.contains("both"))
    }

    @Test
    fun `the pending label does not promise the conversation will wait`() {
        val label = ConversationListCopy.PENDING_LABEL.lowercase()
        // An unkept conversation is swept. "Saved" or "kept" would be false while the
        // deadline is running.
        assertTrue(label.contains("waiting"))
        assertTrue(
            "pending copy implies it is already kept: $label",
            !label.contains("saved") && !label.startsWith("kept"),
        )
    }
}
