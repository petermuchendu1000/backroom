package com.ongero.app.ui.screens.help

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The answer someone reads to decide whether it is safe to talk.
 *
 * It has now been wrong TWICE, in opposite directions, which is why it is guarded.
 *
 *   First it OVERCLAIMED: "Your anonymous ID changes periodically", "Even we can't
 *   identify you from your calls", "The only data we keep is your preferences" —
 *   all false under the owner's own decisions.
 *
 *   Then the correction UNDERCLAIMED in a different way: it said "Your phone signs
 *   its messages", naming a mechanism that is NOT BUILT (nothing writes
 *   conversation_outbox.sender_key_id or .signature, and there is no key-registration
 *   endpoint), and "Nothing that carries between conversations", when the conversation
 *   list hands the peer's account id to the other person's app.
 *
 * Both times the words were plausible and nothing failed. So the guard is on the
 * CLAIMS, in both directions: it must concede what is true, and it must not describe
 * machinery that does not exist.
 */
class AnonymityFaqTest {

    private val answer = OngeroFaq.howAnonymousAmI.answer.lowercase()
    private val answerSw = OngeroFaq.howAnonymousAmI.answerSw.lowercase()

    @Test
    fun `it concedes that we can link an account's conversations`() {
        // The whole point of the rewrite. If this sentence goes, the answer is back to
        // implying we cannot identify anyone, which D2 and D3 made false.
        assertTrue(
            "the answer no longer admits we can connect conversations: $answer",
            answer.contains("same account") || answer.contains("connect"),
        )
    }

    @Test
    fun `it does not claim a signing mechanism that is not built`() {
        // D2 chose per-message signatures. They are a DECISION, not an implementation:
        // conversation_outbox.sender_key_id and .signature are written by nothing, and
        // the send statement names only (conversation_id, sender_id, sender_n, body,
        // media_id). If signing is ever built, change this test deliberately — do not
        // let the claim drift back in because it sounds reassuring.
        for (text in listOf(answer, answerSw)) {
            assertFalse(
                "the FAQ claims message signing, which is not implemented: $text",
                text.contains("signs its messages") || text.contains("inatia saini"),
            )
        }
    }

    @Test
    fun `it does not promise a fresh start between conversations`() {
        // The conversation list serves the peer's users.id to the other party's app,
        // so the same account is recognisable across conversations. "Nothing carries
        // between conversations" was false from the other person's side.
        for (text in listOf(answer, answerSw)) {
            assertFalse(
                "the FAQ promises nothing carries between conversations: $text",
                text.contains("nothing that carries") || text.contains("hakuna kinachoendelea"),
            )
        }
    }

    @Test
    fun `it says a report outlives the account`() {
        // D7. One person acting alone creates a record about another that neither can
        // remove. A person choosing what to disclose should be told before, not after.
        assertTrue("the answer drops the 90-day report hold: $answer", answer.contains("90 days"))
        assertTrue(
            "the answer no longer says the report survives deletion: $answer",
            answer.contains("delete your account"),
        )
    }

    @Test
    fun `it keeps the two promises that measured true`() {
        // Not everything had to go. Calls really are never recorded — the only
        // microphone-to-disk code had no callers and is now out of the release build —
        // and we really do ask for no name, email or number to use the free service.
        assertTrue("the answer drops the never-recorded promise: $answer", answer.contains("never record"))
        assertTrue(
            "the answer drops the no-name-or-number promise: $answer",
            answer.contains("name, email, or phone number"),
        )
    }

    @Test
    fun `both languages say the uncomfortable part`() {
        // A Swahili reader must not get the reassuring version. The Swahili is
        // machine-drafted and flagged for a native speaker, but it may not be WRONG
        // while it waits for review.
        assertTrue(
            "the Swahili answer drops the 90-day report hold: $answerSw",
            answerSw.contains("siku 90"),
        )
        assertTrue(
            "the Swahili answer no longer concedes linkability: $answerSw",
            answerSw.contains("akaunti moja") || answerSw.contains("kuunganisha"),
        )
    }
}
