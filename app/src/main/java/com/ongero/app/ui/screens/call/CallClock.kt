package com.ongero.app.ui.screens.call

/**
 * One second of a call, expressed as a decision instead of a side effect.
 *
 * This exists because the thing it replaces could not be tested. The countdown used to
 * live inside InCallScreen as a `LaunchedEffect(callState)` guarded by a `timerStarted`
 * latch. Compose cancels a keyed effect when its key changes, so a single ICE blip
 * (CONNECTED -> RECONNECTING) killed the coroutine, and the latch then stopped it ever
 * starting again. After the first reconnect the voice limit silently stopped applying,
 * and `elapsedSeconds` froze with it, so the feedback screen was told the call had been
 * shorter than it was. Nothing could catch that: a composable is not reachable from
 * `testDebugUnitTest`, because app/build.gradle.kts excludes Robolectric from it.
 *
 * So the rules live here, as a pure function over four values, and CallClockTest can
 * run a reconnect past them.
 */
internal object CallClock {

    /** How long is left when a voice call starts telling people to wrap up. */
    const val WRAP_UP_SECONDS = 30

    /**
     * @param elapsedSeconds how long the two have actually been connected — what the
     *   feedback screen is told, and the only clock a chat keeps.
     * @param remainingSeconds what a voice call has left. Never negative.
     * @param expired true on the single tick that spends a voice call's last second.
     */
    data class Tick(
        val elapsedSeconds: Int,
        val remainingSeconds: Int,
        val expired: Boolean,
    )

    /**
     * @param connected whether the two are connected right now. A second spent
     *   reconnecting is not charged to anyone: it is not time they got to use, and on a
     *   voice call it would otherwise come out of the volunteer's limit.
     * @param countsDown true for a voice call, false for a chat. A chat is untimed, so
     *   its remaining-seconds value is inert and it can never expire.
     */
    fun tick(
        connected: Boolean,
        countsDown: Boolean,
        elapsedSeconds: Int,
        remainingSeconds: Int,
    ): Tick {
        if (!connected) {
            return Tick(elapsedSeconds, remainingSeconds, expired = false)
        }

        val elapsed = elapsedSeconds + 1

        if (!countsDown) {
            return Tick(elapsed, remainingSeconds, expired = false)
        }

        val remaining = remainingSeconds - 1
        return Tick(
            elapsedSeconds = elapsed,
            // Clamped so a clock that overruns by a tick never renders "-0:01".
            remainingSeconds = remaining.coerceAtLeast(0),
            expired = remaining <= 0,
        )
    }

    /**
     * Whether to show the wrap-up warning. Takes [countsDown] rather than reading the
     * number alone, because a chat's remaining-seconds is inert: left to compare the
     * number by itself, a chat whose share carried a short duration would open already
     * telling both people to say goodbye.
     */
    fun isWrappingUp(countsDown: Boolean, remainingSeconds: Int): Boolean =
        countsDown && remainingSeconds <= WRAP_UP_SECONDS
}
