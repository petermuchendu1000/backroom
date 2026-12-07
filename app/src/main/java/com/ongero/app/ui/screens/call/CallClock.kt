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
     * When an outage stops being describable as "Reconnecting…".
     *
     * RFC 7675 revokes ICE consent after 30 seconds without a valid response, and the
     * W3C spec has the connection transition to "failed" once consent checks fail on
     * every working candidate pair. So by 30 seconds a stack that is going to give up
     * has given up. Still sitting in DISCONNECTED past that point means either the
     * peer is answering STUN while carrying no media, or this stack is not going to
     * escalate — and in both cases "Reconnecting…" has stopped being a true statement.
     */
    const val OUTAGE_DOUBT_SECONDS = 30

    /**
     * When the call is given up on.
     *
     * Three consent ceilings. One is the point by which the stack should have decided;
     * three leaves room for a handover that takes longer than the standard allows for
     * before the call is taken away from someone who might still be talking to it.
     *
     * Both numbers are deliberately tunable: they trade someone staring at a dead
     * screen against someone having a live call closed under them.
     */
    const val OUTAGE_ABANDON_SECONDS = 90

    /**
     * @param elapsedSeconds how long the two have actually been connected — what the
     *   feedback screen is told, and the only clock a chat keeps.
     * @param remainingSeconds what a voice call has left. Never negative.
     * @param expired true on the single tick that spends a voice call's last second.
     * @param outageSeconds how long the call has been disconnected without recovering.
     *   Zero whenever it is connected.
     * @param abandoned true from the tick the outage reaches [OUTAGE_ABANDON_SECONDS].
     *   The only thing that ends a chat whose peer vanished: a chat cannot expire, and
     *   an ICE stack that never reports FAILED never ends it either.
     */
    data class Tick(
        val elapsedSeconds: Int,
        val remainingSeconds: Int,
        val expired: Boolean,
        val outageSeconds: Int,
        val abandoned: Boolean,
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
        outageSeconds: Int,
    ): Tick {
        if (!connected) {
            // An outage is only an outage once there was something to lose. Before the
            // first connected second, WebRTCManager.startConnectionTimeout owns the
            // failure; counting the wait here would run a second, different deadline
            // against the same call and whichever fired first would decide its fate.
            // elapsedSeconds only advances while connected, so elapsedSeconds == 0 is
            // exactly "no connected second has happened yet" — derived rather than
            // passed in, so there is no second copy of the fact to disagree with it.
            val everConnected = elapsedSeconds > 0
            val outage = if (everConnected) outageSeconds + 1 else 0

            return Tick(
                elapsedSeconds = elapsedSeconds,
                remainingSeconds = remainingSeconds,
                expired = false,
                outageSeconds = outage,
                abandoned = outage >= OUTAGE_ABANDON_SECONDS,
            )
        }

        val elapsed = elapsedSeconds + 1

        if (!countsDown) {
            // Reconnected: the outage is over, not paused. Carrying it would add up a
            // flaky journey's blips and end a call that is working.
            return Tick(elapsed, remainingSeconds, expired = false, outageSeconds = 0, abandoned = false)
        }

        val remaining = remainingSeconds - 1
        return Tick(
            elapsedSeconds = elapsed,
            // Clamped so a clock that overruns by a tick never renders "-0:01".
            remainingSeconds = remaining.coerceAtLeast(0),
            expired = remaining <= 0,
            outageSeconds = 0,
            abandoned = false,
        )
    }

    /**
     * Whether the screen should stop claiming it is reconnecting. Separate from
     * [Tick.abandoned] so the person is told the truth well before the call is taken
     * away from them — a minute of "Reconnecting…" followed by a sudden end reads as
     * the app breaking rather than as the other person having left.
     */
    fun isOutageDoubtful(outageSeconds: Int): Boolean = outageSeconds >= OUTAGE_DOUBT_SECONDS

    /**
     * Whether to show the wrap-up warning. Takes [countsDown] rather than reading the
     * number alone, because a chat's remaining-seconds is inert: left to compare the
     * number by itself, a chat whose share carried a short duration would open already
     * telling both people to say goodbye.
     */
    fun isWrappingUp(countsDown: Boolean, remainingSeconds: Int): Boolean =
        countsDown && remainingSeconds <= WRAP_UP_SECONDS
}
