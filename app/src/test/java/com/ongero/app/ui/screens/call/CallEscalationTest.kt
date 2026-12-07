package com.ongero.app.ui.screens.call

import com.ongero.app.ui.screens.call.CallEscalation.Escalation
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The property every test below is defending:
 *
 *   NO PATH REACHES Accepted WITHOUT THE OWNER OF THE MICROPHONE HAVING TAPPED
 *   ACCEPT ON THEIR OWN PHONE.
 *
 * Quiet Mode exists for someone on a bus, in a shared room, or unable to speak. A
 * microphone that opens because the other person tapped something is the app
 * betraying the reason they chose it.
 */
class CallEscalationTest {

    // ------------------------------------------------- consent cannot be skipped

    @Test
    fun `silence is not consent — an unanswered invitation declines`() {
        // The person who was asked said NOTHING. They may be unable to speak; that is
        // why they are here. Timing out into Accepted would open their microphone on
        // the strength of silence, which is the worst single bug this file could have.
        var state: Escalation = Escalation.Invited(0)
        repeat(CallEscalation.REQUEST_TIMEOUT_SECONDS) { state = CallEscalation.tick(state) }
        assertTrue("an unanswered invitation did not decline: $state", state is Escalation.Declined)
        assertNotEquals(Escalation.Accepted, state)
    }

    @Test
    fun `an unanswered request declines too, rather than hanging forever`() {
        var state: Escalation = Escalation.Requested(0)
        repeat(CallEscalation.REQUEST_TIMEOUT_SECONDS) { state = CallEscalation.tick(state) }
        assertTrue(state is Escalation.Declined)
    }

    @Test
    fun `the asker cannot accept on the other person's behalf`() {
        // accept() is the button on the INVITED person's phone. Reaching Accepted from
        // Requested would mean tapping "call" on one phone opened the microphone on the
        // other.
        assertEquals(Escalation.Requested(3), CallEscalation.accept(Escalation.Requested(3)))
        assertNotEquals(Escalation.Accepted, CallEscalation.accept(Escalation.Requested(3)))
        // And from Invited it works, or the feature would not exist.
        assertEquals(Escalation.Accepted, CallEscalation.accept(Escalation.Invited(2)))
    }

    @Test
    fun `a stray peer accept cannot move a device that never asked`() {
        // A replayed or out-of-order accept on the wire. We only believe it if THIS
        // device is the one waiting on an answer.
        assertEquals(Escalation.Idle, CallEscalation.peerAccepted(Escalation.Idle))
        assertEquals(Escalation.Invited(0), CallEscalation.peerAccepted(Escalation.Invited(0)))
        assertEquals(
            Escalation.Declined(10),
            CallEscalation.peerAccepted(Escalation.Declined(10)),
        )
        assertEquals(Escalation.Accepted, CallEscalation.peerAccepted(Escalation.Requested(4)))
    }

    @Test
    fun `an invitation cannot interrupt our own request`() {
        // Both tapped at once. Ours stands; theirs is dropped rather than replacing our
        // state, because being moved from Requested to Invited would let the next
        // accept() open our microphone when we were the one asking.
        assertEquals(Escalation.Requested(2), CallEscalation.invited(Escalation.Requested(2)))
    }

    // --------------------------------------------------- when the icon may appear

    @Test
    fun `the icon is offered only on a connected text call with a live channel`() {
        fun can(text: Boolean, state: CallState, ready: Boolean, e: Escalation = Escalation.Idle) =
            CallEscalation.canRequest(text, state, ready, e)

        assertTrue(can(true, CallState.CONNECTED, true))
        // A voice call has nothing to escalate to.
        assertFalse(can(false, CallState.CONNECTED, true))
        // RECONNECTING would take the tap and silently do nothing — the request rides
        // the data channel, and there is no channel.
        assertFalse(can(true, CallState.RECONNECTING, true))
        assertFalse(can(true, CallState.CONNECTING, true))
        assertFalse(can(true, CallState.ENDING, true))
        // Connected but no data channel: same problem, no way to ask.
        assertFalse(can(true, CallState.CONNECTED, false))
    }

    @Test
    fun `the icon is not offered while anything is already in flight`() {
        assertFalse(CallEscalation.canRequest(true, CallState.CONNECTED, true, Escalation.Requested(1)))
        assertFalse(CallEscalation.canRequest(true, CallState.CONNECTED, true, Escalation.Invited(1)))
        assertFalse(CallEscalation.canRequest(true, CallState.CONNECTED, true, Escalation.Accepted))
        assertFalse(CallEscalation.canRequest(true, CallState.CONNECTED, true, Escalation.Declined(5)))
    }

    // ------------------------------------------------------------ the cooldown

    @Test
    fun `a decline cannot be re-asked immediately`() {
        // A decline here is often "I cannot speak right now". Re-asking at once turns a
        // refusal into pressure from the more vocal party.
        val declined = CallEscalation.decline(Escalation.Requested(5))
        assertEquals(Escalation.Declined(CallEscalation.DECLINE_COOLDOWN_SECONDS), declined)
        assertFalse(CallEscalation.canRequest(true, CallState.CONNECTED, true, declined))
    }

    @Test
    fun `the cooldown expires back to idle, exactly once`() {
        var state: Escalation = Escalation.Declined(CallEscalation.DECLINE_COOLDOWN_SECONDS)
        repeat(CallEscalation.DECLINE_COOLDOWN_SECONDS - 1) { state = CallEscalation.tick(state) }
        assertTrue("cooled down early: $state", state is Escalation.Declined)
        state = CallEscalation.tick(state)
        assertEquals(Escalation.Idle, state)
        // And idle stays idle rather than wrapping into a negative countdown.
        assertEquals(Escalation.Idle, CallEscalation.tick(state))
    }

    @Test
    fun `accepted is terminal and cannot be ticked back`() {
        // The transport owns what happens after both sides agree. If this file could
        // move off Accepted it could un-accept a call it does not control.
        assertEquals(Escalation.Accepted, CallEscalation.tick(Escalation.Accepted))
        assertEquals(Escalation.Accepted, CallEscalation.decline(Escalation.Accepted))
        assertEquals(Escalation.Accepted, CallEscalation.request(Escalation.Accepted))
    }

    // ----------------------------------------------------------------- the copy

    @Test
    fun `the invitation names the microphone`() {
        val body = CallEscalationCopy.INVITED_BODY.lowercase()
        val accept = CallEscalationCopy.INVITED_ACCEPT.lowercase()
        // The person is consenting to a microphone opening in a room they chose text
        // for. "Switch to voice?" alone does not say that. Both the body and the button
        // name it, because people tap buttons without reading bodies.
        assertTrue("the invitation does not mention the microphone: $body", body.contains("microphone"))
        assertTrue("the accept button does not name what it turns on: $accept", accept.contains("microphone"))
        // And declining must be offered as a real option, not an absence.
        assertTrue(CallEscalationCopy.INVITED_DECLINE.lowercase().contains("text"))
    }

    @Test
    fun `the waiting copy does not claim the other side agreed`() {
        val waiting = CallEscalationCopy.WAITING.lowercase()
        assertTrue(waiting.contains("asked"))
        assertFalse(
            "waiting copy implies the call is already voice: $waiting",
            waiting.contains("switching") || waiting.contains("connecting"),
        )
    }
}
