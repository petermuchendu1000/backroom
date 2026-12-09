package com.ongero.app.ui.screens.conversations

import com.ongero.app.data.api.ApiFailure
import com.ongero.app.data.api.ApiResult
import com.ongero.app.data.api.ConversationListRules
import com.ongero.app.data.api.ConversationRow
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What the conversation list renders for a given answer from the server.
 *
 * The navigation graph has no business deciding this. A `when` over ApiResult written
 * inside a composable is a judgement that can only be checked by rendering it, which is
 * exactly what ConversationListMapper and ConversationListRules exist to prevent.
 */
class ConversationListStateTest {

    private val utc = ZoneId.of("UTC")
    private val today = LocalDate.of(2026, 12, 7)
    private val me = "aaaaaaaa-0000-0000-0000-00000000ffff"

    private fun row(id: String? = "11111111-1111-4111-8111-111111111111") = ConversationRow(
        id = id, state = "kept", keptAt = null, keepDeadline = null, closedAt = null,
        lastActivityAt = "2026-12-07T10:00:00Z", lastSenderId = null,
        lastHasMedia = false, peerId = "bbbbbbbb-0000-0000-0000-000000004812", unread = 0,
        peerSentN = 0, myAckedN = 0, mySentN = 0, peerLastActiveDay = null,
    )

    @Test
    fun `rows that arrived are ready to render`() {
        val state = ConversationListMapper.toState(
            ApiResult.Ok(arrayOf(row())), me, today, utc,
        )
        assertTrue(state is ConversationListState.Ready)
        assertEquals(1, (state as ConversationListState.Ready).rows.size)
    }

    @Test
    fun `no conversations is a successful empty list, not a failure`() {
        // The screen has an empty state that explains itself ("Nothing kept yet"), and
        // it is reached through Ready. Routing an empty result to Failed would tell
        // someone something went wrong when the server answered perfectly.
        val state = ConversationListMapper.toState(
            ApiResult.Ok(emptyArray()), me, today, utc,
        )
        assertTrue(state is ConversationListState.Ready)
        assertTrue((state as ConversationListState.Ready).rows.isEmpty())
    }

    @Test
    fun `a rejected request fails without offering a retry`() {
        val state = ConversationListMapper.toState(
            ApiResult.Err(ApiFailure.UNAUTHORIZED, "401", 401), me, today, utc,
        )
        assertTrue(state is ConversationListState.Failed)
        val failed = state as ConversationListState.Failed
        assertFalse("retrying a rejected token gets the same answer", failed.canRetry)

        // The sentence comes from the rule, not from the raw server string: "401" is
        // not something to show a person.
        assertEquals(
            ConversationListRules.failure(ApiFailure.UNAUTHORIZED).message,
            failed.message,
        )
    }

    @Test
    fun `being offline fails WITH a retry`() {
        val state = ConversationListMapper.toState(
            ApiResult.Err(ApiFailure.NETWORK, "no route to host", null), me, today, utc,
        )
        assertTrue(state is ConversationListState.Failed)
        assertTrue((state as ConversationListState.Failed).canRetry)
    }

    @Test
    fun `a row with no id is dropped rather than rendered`() {
        // Delegates to toItem, which drops it: a tappable row that leads nowhere is
        // worse than one fewer row, and LazyColumn's key would throw on a second null.
        val state = ConversationListMapper.toState(
            ApiResult.Ok(arrayOf(row(id = null), row())), me, today, utc,
        )
        assertEquals(1, (state as ConversationListState.Ready).rows.size)
    }
}
