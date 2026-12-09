package com.ongero.app.data.api

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What the conversation list says when it could not load, and when it may offer a retry.
 *
 * Separate from ConversationListRulesTest because it is a different question: that file
 * covers how a row READS, this one covers what happens when there are no rows to read.
 */
class ConversationListFailureTest {

    @Test
    fun `a network failure may be retried`() {
        // Offline, DNS, a timeout. The request never reached a server that could judge
        // it, so repeating it is exactly the right thing to offer.
        assertTrue(ConversationListRules.failure(ApiFailure.NETWORK).canRetry)
    }

    @Test
    fun `a server failure may be retried`() {
        assertTrue(ConversationListRules.failure(ApiFailure.SERVER).canRetry)
    }

    @Test
    fun `a rejected request does not offer a retry`() {
        // 4xx and 401 both mean the request was refused on its merits. A retry button
        // here can only fail again, which is the defect D8 names for a refused photo:
        // offering an action that cannot work.
        assertFalse(
            "a 4xx cannot be fixed by repeating it",
            ConversationListRules.failure(ApiFailure.CLIENT).canRetry,
        )
        assertFalse(
            "a rejected token is not fixed by asking again with it",
            ConversationListRules.failure(ApiFailure.UNAUTHORIZED).canRetry,
        )
    }

    @Test
    fun `every failure says something, and never nothing`() {
        // The screen renders this underneath a fixed heading. An empty string would
        // leave the heading alone on the screen saying only that something went wrong,
        // which is the state this sentence exists to improve on.
        ApiFailure.entries.forEach { kind ->
            val message = ConversationListRules.failure(kind).message
            assertTrue("$kind produced no message", message.isNotBlank())
        }
    }

    @Test
    fun `being offline does not read the same as being refused`() {
        // The two have opposite remedies — wait, versus do something else — so telling
        // someone the same sentence for both leaves them with no way to tell which
        // happened.
        assertNotEquals(
            ConversationListRules.failure(ApiFailure.NETWORK).message,
            ConversationListRules.failure(ApiFailure.UNAUTHORIZED).message,
        )
    }
}
