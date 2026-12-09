package com.ongero.app.data.api

import com.ongero.app.data.api.ConversationListRules.State
import com.ongero.app.data.api.ThreadRules.Composer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What a thread screen may offer, asserted as behaviour rather than as the names of the
 * states it happens to branch on.
 *
 * The list screen already promises that a closed conversation "still opens; what it
 * opens is a read-only view, which is the screen's job to honour"
 * (ConversationListScreen.kt). These are the assertions that make the thread honour it,
 * so the promise is enforced somewhere other than a comment.
 */
class ThreadRulesTest {

    // --------------------------------------------------------------- composer

    @Test
    fun `a kept conversation offers a composer`() {
        assertEquals(Composer.Enabled, ThreadRules.composer(State.KEPT))
    }

    @Test
    fun `a gone conversation offers no composer, and says it can still be read`() {
        val composer = ThreadRules.composer(State.GONE)
        assertTrue("a gone thread must not offer a composer", composer is Composer.Disabled)

        // Bound to the list screen's promise rather than to a literal: the row opens a
        // READ-ONLY view, so the notice has to say both halves. A notice that only said
        // "ended" would read as the transcript having gone with it.
        val notice = (composer as Composer.Disabled).notice
        assertTrue("should say the conversation ended: $notice", notice.contains("ended"))
        assertTrue("should say it is still readable: $notice", notice.contains("read"))
    }

    @Test
    fun `a pending conversation offers no composer, and has not ended`() {
        val composer = ThreadRules.composer(State.PENDING_KEEP)
        assertTrue("pending is not a live thread", composer is Composer.Disabled)

        // The distinction that matters to the person: nothing has ended, someone has
        // simply not decided yet. Telling them it ended would be false, and would read
        // as the other person having left.
        val notice = (composer as Composer.Disabled).notice
        assertFalse("pending has not ended: $notice", notice.contains("ended"))
    }

    @Test
    fun `an unrecognised state refuses the composer rather than assuming it is live`() {
        // Same reasoning as ConversationListRules.stateOf: treating an unknown state as
        // live is the failure that invites someone to type into a dead thread. A newer
        // server must not be able to turn this screen into one that accepts messages.
        assertTrue(ThreadRules.composer(State.UNKNOWN) is Composer.Disabled)
    }

    @Test
    fun `each unavailable state says something different`() {
        // Three distinct situations. If two of them produced the same sentence, the
        // screen would be telling two different people the same thing about two
        // different problems, and neither could act on it.
        val notices = listOf(State.GONE, State.PENDING_KEEP, State.UNKNOWN)
            .map { (ThreadRules.composer(it) as Composer.Disabled).notice }
        assertEquals("notices must be distinguishable: $notices", 3, notices.toSet().size)
    }

    // ------------------------------------------------------------- call icon

    @Test
    fun `the call icon is offered only on a live conversation`() {
        assertTrue(ThreadRules.canCall(State.KEPT))
        assertFalse("a thread that ended cannot be called", ThreadRules.canCall(State.GONE))
        assertFalse("nobody has kept this yet", ThreadRules.canCall(State.PENDING_KEEP))
        assertFalse("fail closed on an unknown state", ThreadRules.canCall(State.UNKNOWN))
    }

    // ------------------------------------------------------------ attachments

    @Test
    fun `attaching follows the same answer as sending, for every state`() {
        // Written as a sweep over every state rather than as four literals, so a state
        // added later is covered on the day it is added. Two independent answers to
        // "may this thread accept something new" would be free to drift apart, and the
        // one that drifted would let someone attach a photo to a dead conversation.
        State.entries.forEach { state ->
            assertEquals(
                "attach and send disagree for $state",
                ConversationListRules.canSend(state),
                ThreadRules.canAttach(state),
            )
        }
    }
}
