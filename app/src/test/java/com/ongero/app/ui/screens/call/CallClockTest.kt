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
        val t = CallClock.tick(connected = false, countsDown = voice, elapsedSeconds = 90, remainingSeconds = 300)

        assertEquals("elapsed must not advance while disconnected", 90, t.elapsedSeconds)
        assertEquals("the limit must not be spent on an outage", 300, t.remainingSeconds)
        assertFalse(t.expired)
    }

    @Test
    fun `a call cannot expire while it is disconnected`() {
        // The brink: one second left, and the network drops. Expiring here would end the
        // call during the outage, so the two would never find out it had reconnected.
        val t = CallClock.tick(connected = false, countsDown = voice, elapsedSeconds = 0, remainingSeconds = 1)

        assertFalse("a disconnected call must not expire", t.expired)
        assertEquals(1, t.remainingSeconds)
    }

    @Test
    fun `a connected voice second advances elapsed and spends the limit`() {
        val t = CallClock.tick(connected = true, countsDown = voice, elapsedSeconds = 90, remainingSeconds = 300)

        assertEquals(91, t.elapsedSeconds)
        assertEquals(299, t.remainingSeconds)
        assertFalse(t.expired)
    }

    @Test
    fun `a connected chat second advances elapsed and spends nothing`() {
        val t = CallClock.tick(connected = true, countsDown = chat, elapsedSeconds = 90, remainingSeconds = 300)

        assertEquals("a chat still records how long it ran", 91, t.elapsedSeconds)
        assertEquals("a chat is untimed, so nothing is spent", 300, t.remainingSeconds)
        assertFalse(t.expired)
    }

    @Test
    fun `a voice call expires on the tick that spends its last second`() {
        val t = CallClock.tick(connected = true, countsDown = voice, elapsedSeconds = 0, remainingSeconds = 1)

        assertTrue("the limit is reached, so the call must end", t.expired)
        assertEquals(0, t.remainingSeconds)
    }

    @Test
    fun `a chat never expires, however long it runs and whatever it started with`() {
        // This is the requirement: chat must not be time-limited. A share carries a
        // duration whatever its mode, so the number is present; it must stay inert.
        for (remaining in intArrayOf(300, 30, 1, 0)) {
            val t = CallClock.tick(connected = true, countsDown = chat, elapsedSeconds = 7200, remainingSeconds = remaining)
            assertFalse("a chat expired with $remaining left — chat must be untimed", t.expired)
            assertEquals("a chat consumed a second it does not have", remaining, t.remainingSeconds)
        }
    }

    @Test
    fun `the clock never shows a negative number`() {
        val t = CallClock.tick(connected = true, countsDown = voice, elapsedSeconds = 0, remainingSeconds = 0)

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
            val t = CallClock.tick(connected, voice, elapsed, remaining)
            elapsed = t.elapsedSeconds
            remaining = t.remainingSeconds
            assertFalse(t.expired)
        }

        assertEquals("four connected seconds should have been counted", 4, elapsed)
        assertEquals("and exactly those four should have been spent", 596, remaining)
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
