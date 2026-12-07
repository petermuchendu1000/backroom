package com.ongero.app.data.api

import com.ongero.app.data.api.ConversationListRules.LastSeen
import com.ongero.app.data.api.ConversationListRules.State
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationListRulesTest {

    private val utc = ZoneId.of("UTC")
    private val today = LocalDate.of(2026, 12, 7)

    // ------------------------------------------------------------- last seen

    @Test
    fun `a null last-active day is hidden, never offline`() {
        // D4 is reciprocal: the server sends null when EITHER side has last seen
        // off. The person it describes may be reading at this exact moment, so
        // "Offline", "Away" or a dash would all state something the server did not
        // say. This is the assertion that stops a UI inventing a status.
        assertEquals(LastSeen.Hidden, ConversationListRules.lastSeen(null, today, utc))
        assertEquals(LastSeen.Hidden, ConversationListRules.lastSeen("", today, utc))
        assertEquals(LastSeen.Hidden, ConversationListRules.lastSeen("   ", today, utc))
    }

    @Test
    fun `an unparseable day is hidden rather than guessed`() {
        assertEquals(LastSeen.Hidden, ConversationListRules.lastSeen("not a date", today, utc))
        assertEquals(LastSeen.Hidden, ConversationListRules.lastSeen("2026-12-07", today, utc))
    }

    @Test
    fun `today and yesterday are named, not dated`() {
        assertEquals(
            LastSeen.Day("Active today"),
            ConversationListRules.lastSeen("2026-12-07T00:00:00Z", today, utc),
        )
        assertEquals(
            LastSeen.Day("Active yesterday"),
            ConversationListRules.lastSeen("2026-12-06T00:00:00Z", today, utc),
        )
    }

    @Test
    fun `within the week is a weekday, and older is a date`() {
        assertEquals(
            LastSeen.Day("Active Wednesday"),
            ConversationListRules.lastSeen("2026-12-02T00:00:00Z", today, utc),
        )
        assertEquals(
            LastSeen.Day("Active 2026-11-01"),
            ConversationListRules.lastSeen("2026-11-01T00:00:00Z", today, utc),
        )
    }

    @Test
    fun `a future day is clock skew, not a prediction`() {
        // The device's clock can be behind the server's. "Active 2026-12-09" would
        // read as a claim about the future.
        assertEquals(
            LastSeen.Day("Active today"),
            ConversationListRules.lastSeen("2026-12-09T00:00:00Z", today, utc),
        )
    }

    @Test
    fun `it never renders a time of day`() {
        // Day granularity is the product decision, not a formatting preference: a
        // timestamp says which MINUTE an anonymous person in distress opened the
        // app. Three different times on one day must all read identically.
        val labels = listOf("2026-12-06T00:00:00Z", "2026-12-06T13:45:12Z", "2026-12-06T23:59:59Z")
            .map { ConversationListRules.lastSeen(it, today, utc) }
            .toSet()
        assertEquals(1, labels.size)
        assertEquals(LastSeen.Day("Active yesterday"), labels.first())
    }

    // ----------------------------------------------------------------- state

    @Test
    fun `an unrecognised state is never treated as live`() {
        assertEquals(State.KEPT, ConversationListRules.stateOf("kept"))
        assertEquals(State.PENDING_KEEP, ConversationListRules.stateOf("pending_keep"))
        assertEquals(State.GONE, ConversationListRules.stateOf("gone"))
        assertEquals(State.UNKNOWN, ConversationListRules.stateOf("archived"))
        assertEquals(State.UNKNOWN, ConversationListRules.stateOf(null))
    }

    @Test
    fun `only a kept conversation can be typed into`() {
        assertTrue(ConversationListRules.canSend(State.KEPT))
        // A closed thread still SHOWS — the tombstone is how leaving becomes visible
        // to both people instead of a thread silently vanishing — but inviting
        // someone to type into it would stage a message the server answers `closed`.
        assertFalse(ConversationListRules.canSend(State.GONE))
        assertFalse(ConversationListRules.canSend(State.PENDING_KEEP))
        assertFalse(ConversationListRules.canSend(State.UNKNOWN))
    }

    // ----------------------------------------------------------------- badge

    @Test
    fun `zero unread is no badge, not a zero`() {
        assertNull(ConversationListRules.unreadBadge(0))
        assertNull(ConversationListRules.unreadBadge(null))
        // A negative can only come from a server that changed its formula; it is
        // still not something to render.
        assertNull(ConversationListRules.unreadBadge(-3))
    }

    @Test
    fun `the badge caps at 99+`() {
        assertEquals("1", ConversationListRules.unreadBadge(1))
        assertEquals("99", ConversationListRules.unreadBadge(99))
        assertEquals("99+", ConversationListRules.unreadBadge(100))
        assertEquals("99+", ConversationListRules.unreadBadge(5000))
    }

    // ------------------------------------------------------------------ hint

    @Test
    fun `the hint describes whether, never what`() {
        // There is no body field on a list row at all: the bodies are destroyed on
        // delivery. Anything resembling a preview here would have to be invented.
        assertEquals("Sent an attachment", ConversationListRules.lastMessageHint(true, false))
        assertEquals("You sent an attachment", ConversationListRules.lastMessageHint(true, true))
        assertEquals("You replied", ConversationListRules.lastMessageHint(false, true))
        assertEquals("New message", ConversationListRules.lastMessageHint(false, false))
        assertEquals("New message", ConversationListRules.lastMessageHint(null, false))
    }
}
