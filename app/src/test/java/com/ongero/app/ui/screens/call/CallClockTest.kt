package com.ongero.app.ui.screens.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The rules a call's clock follows, and the two the product actually turns on:
 * a voice call is limited, a chat is not.
 *
 * Every test here corresponds to a way the old in-composable timer was wrong or
 * would have become wrong once chat stopped being timed.
 */
class CallClockTest {

    private val voice = true
    private val chat = false

    @Test
    fun `a second spent reconnecting is charged to nobody`() {
        val t = CallClock.tick(connected = false, countsDown = voice, elapsedSeconds = 90, remainingSeconds = 300, outageSeconds = 0)

        assertEquals("elapsed must not advance while disconnected", 90, t.elapsedSeconds)
        assertEquals("the limit must not be spent on an outage", 300, t.remainingSeconds)
        assertFalse(t.expired)
    }

    @Test
    fun `a call cannot expire while it is disconnected`() {
        // The brink: one second left, and the network drops. Expiring here would end the
        // call during the outage, so the two would never find out it had reconnected.
        val t = CallClock.tick(connected = false, countsDown = voice, elapsedSeconds = 0, remainingSeconds = 1, outageSeconds = 0)

        assertFalse("a disconnected call must not expire", t.expired)
        assertEquals(1, t.remainingSeconds)
    }

    @Test
    fun `a connected voice second advances elapsed and spends the limit`() {
        val t = CallClock.tick(connected = true, countsDown = voice, elapsedSeconds = 90, remainingSeconds = 300, outageSeconds = 0)

        assertEquals(91, t.elapsedSeconds)
        assertEquals(299, t.remainingSeconds)
        assertFalse(t.expired)
    }

    @Test
    fun `a connected chat second advances elapsed and spends nothing`() {
        val t = CallClock.tick(connected = true, countsDown = chat, elapsedSeconds = 90, remainingSeconds = 300, outageSeconds = 0)

        assertEquals("a chat still records how long it ran", 91, t.elapsedSeconds)
        assertEquals("a chat is untimed, so nothing is spent", 300, t.remainingSeconds)
        assertFalse(t.expired)
    }

    @Test
    fun `a voice call expires on the tick that spends its last second`() {
        val t = CallClock.tick(connected = true, countsDown = voice, elapsedSeconds = 0, remainingSeconds = 1, outageSeconds = 0)

        assertTrue("the limit is reached, so the call must end", t.expired)
        assertEquals(0, t.remainingSeconds)
    }

    @Test
    fun `a chat never expires, however long it runs and whatever it started with`() {
        // This is the requirement: chat must not be time-limited. A share carries a
        // duration whatever its mode, so the number is present; it must stay inert.
        for (remaining in intArrayOf(300, 30, 1, 0)) {
            val t = CallClock.tick(connected = true, countsDown = chat, elapsedSeconds = 7200, remainingSeconds = remaining, outageSeconds = 0)
            assertFalse("a chat expired with $remaining left — chat must be untimed", t.expired)
            assertEquals("a chat consumed a second it does not have", remaining, t.remainingSeconds)
        }
    }

    @Test
    fun `the clock never shows a negative number`() {
        val t = CallClock.tick(connected = true, countsDown = voice, elapsedSeconds = 0, remainingSeconds = 0, outageSeconds = 0)

        assertEquals("a clock that overran must render as zero, not as -1", 0, t.remainingSeconds)
        assertTrue(t.expired)
    }

    @Test
    fun `elapsed keeps running across a reconnect, and the limit resumes with it`() {
        // The bug this whole file exists for. The old timer was cancelled by the state
        // change and never restarted, so from the blip onward both clocks stood still.
        // Here: two connected seconds, three seconds of outage, two more connected.
        var elapsed = 0
        var remaining = 600
        val connectivity = booleanArrayOf(true, true, false, false, false, true, true)

        for (connected in connectivity) {
            val t = CallClock.tick(connected, voice, elapsed, remaining, outageSeconds = 0)
            elapsed = t.elapsedSeconds
            remaining = t.remainingSeconds
            assertFalse(t.expired)
        }

        assertEquals("four connected seconds should have been counted", 4, elapsed)
        assertEquals("and exactly those four should have been spent", 596, remaining)
    }

    // ───────────────────────────────────────────────────────────────────────────
    // A peer that vanishes without the ICE stack ever saying FAILED.
    //
    // WebRTCState.DISCONNECTED maps to CallState.RECONNECTING, which is not a
    // terminal state and has no deadline, so the screen said "Reconnecting…" for as
    // long as the process lived. On a voice call the limit eventually ended it; a
    // chat is untimed, so nothing ended it at all.
    // ───────────────────────────────────────────────────────────────────────────

    @Test
    fun `a connected second clears the outage`() {
        val t = CallClock.tick(connected = true, countsDown = chat, elapsedSeconds = 10, remainingSeconds = 300, outageSeconds = 17)

        assertEquals("reconnecting means the outage is over, not paused", 0, t.outageSeconds)
        assertFalse(t.abandoned)
    }

    @Test
    fun `a disconnected second accumulates outage`() {
        val t = CallClock.tick(connected = false, countsDown = chat, elapsedSeconds = 10, remainingSeconds = 300, outageSeconds = 17)

        assertEquals(18, t.outageSeconds)
        assertFalse(t.abandoned)
    }

    @Test
    fun `a call that has never connected accumulates no outage`() {
        // Before the first connected second, WebRTCManager's startConnectionTimeout
        // owns the failure. Counting that wait here would run a second, different
        // deadline against the same call, and whichever fired first would decide.
        // elapsedSeconds == 0 is exactly "no connected second has happened yet".
        for (second in 1..200) {
            val t = CallClock.tick(connected = false, countsDown = chat, elapsedSeconds = 0, remainingSeconds = 300, outageSeconds = 0)
            assertEquals("second $second of connecting was counted as an outage", 0, t.outageSeconds)
            assertFalse("a call that never connected was abandoned", t.abandoned)
        }
    }

    @Test
    fun `an outage is not doubtful before the consent ceiling`() {
        assertFalse(CallClock.isOutageDoubtful(0))
        assertFalse(CallClock.isOutageDoubtful(CallClock.OUTAGE_DOUBT_SECONDS - 1))
    }

    @Test
    fun `an outage is doubtful from the consent ceiling onward`() {
        assertTrue(CallClock.isOutageDoubtful(CallClock.OUTAGE_DOUBT_SECONDS))
        assertTrue(CallClock.isOutageDoubtful(CallClock.OUTAGE_DOUBT_SECONDS + 1))
    }

    @Test
    fun `a call is abandoned on the tick that reaches the limit and not before`() {
        val justUnder = CallClock.tick(
            connected = false, countsDown = chat, elapsedSeconds = 10, remainingSeconds = 300,
            outageSeconds = CallClock.OUTAGE_ABANDON_SECONDS - 2,
        )
        assertFalse("abandoned one second early", justUnder.abandoned)

        val onTheTick = CallClock.tick(
            connected = false, countsDown = chat, elapsedSeconds = 10, remainingSeconds = 300,
            outageSeconds = CallClock.OUTAGE_ABANDON_SECONDS - 1,
        )
        assertEquals(CallClock.OUTAGE_ABANDON_SECONDS, onTheTick.outageSeconds)
        assertTrue("the limit was reached and the call was not abandoned", onTheTick.abandoned)
    }

    @Test
    fun `a blip leaves no trace`() {
        // Three seconds of outage, then it comes back. This must not accumulate
        // across the call: a flaky train journey is a sequence of short blips, and
        // summing them would end a working call.
        var outage = 0
        for (connected in booleanArrayOf(true, false, false, false, true, false, false, true)) {
            val t = CallClock.tick(connected, chat, elapsedSeconds = 10, remainingSeconds = 300, outageSeconds = outage)
            outage = t.outageSeconds
            assertFalse("a series of short blips was treated as abandonment", t.abandoned)
        }
        assertEquals("the outage must be zero after reconnecting", 0, outage)
    }

    @Test
    fun `a chat whose peer vanishes is abandoned, though it can never expire`() {
        // The requirement. A chat is untimed, so `expired` is never going to fire for
        // it — if `abandoned` does not, nothing does, and the screen says
        // "Reconnecting…" about a person who is gone until the process dies.
        var outage = 0
        var abandonedAt = -1
        for (second in 1..(CallClock.OUTAGE_ABANDON_SECONDS + 30)) {
            val t = CallClock.tick(connected = false, countsDown = chat, elapsedSeconds = 10, remainingSeconds = 300, outageSeconds = outage)
            outage = t.outageSeconds
            assertFalse("a chat must never expire on its limit", t.expired)
            if (t.abandoned && abandonedAt < 0) abandonedAt = second
        }
        assertEquals(
            "a vanished peer must end the chat at the outage limit",
            CallClock.OUTAGE_ABANDON_SECONDS,
            abandonedAt,
        )
    }

    @Test
    fun `a connected call is never abandoned, however long it runs`() {
        // Red control for the rule above: if `abandoned` were computed from anything
        // other than the outage — elapsed, say — this is the test that catches it.
        var elapsed = 0
        for (second in 1..(CallClock.OUTAGE_ABANDON_SECONDS * 3)) {
            val t = CallClock.tick(connected = true, countsDown = chat, elapsedSeconds = elapsed, remainingSeconds = 300, outageSeconds = 0)
            elapsed = t.elapsedSeconds
            assertFalse("a connected call was abandoned at second $second", t.abandoned)
        }
    }

    @Test
    fun `doubt comes before abandonment`() {
        // If these two were ever ordered the other way round the call would end
        // without the screen having admitted anything was wrong.
        assertTrue(
            "doubt must be reached before the call is given up on",
            CallClock.OUTAGE_DOUBT_SECONDS < CallClock.OUTAGE_ABANDON_SECONDS,
        )
    }

    @Test
    fun `a chat is never told to wrap up, however little its share nominally had left`() {
        assertFalse(CallClock.isWrappingUp(countsDown = chat, remainingSeconds = 0))
        assertFalse(CallClock.isWrappingUp(countsDown = chat, remainingSeconds = 5))
        assertFalse(CallClock.isWrappingUp(countsDown = chat, remainingSeconds = 300))
    }

    @Test
    fun `a voice call is told to wrap up for its last thirty seconds and not before`() {
        assertTrue(CallClock.isWrappingUp(countsDown = voice, remainingSeconds = CallClock.WRAP_UP_SECONDS))
        assertTrue(CallClock.isWrappingUp(countsDown = voice, remainingSeconds = 1))
        assertFalse(CallClock.isWrappingUp(countsDown = voice, remainingSeconds = CallClock.WRAP_UP_SECONDS + 1))
    }
}
