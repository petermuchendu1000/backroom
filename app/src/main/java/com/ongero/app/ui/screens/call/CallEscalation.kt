package com.ongero.app.ui.screens.call

/**
 * Moving a Quiet Mode conversation to voice, as a rule rather than as a button.
 *
 * THE SAFETY PROPERTY THIS EXISTS FOR: escalating OPENS A MICROPHONE. Someone chose
 * Quiet Mode because they are on a bus, in a shared room, or too overwhelmed to speak.
 * A microphone that opens because the OTHER person tapped something is, for that
 * person, the app betraying the reason they picked this mode. So:
 *
 *     NO STATE IN THIS FILE OPENS A MICROPHONE WITHOUT THE OWNER OF THAT MICROPHONE
 *     HAVING TAPPED ACCEPT ON THEIR OWN PHONE.
 *
 * Requesting is not accepting, an invitation is not consent, and a timeout is not a
 * yes. Each of those has a test, because each of them is one careless edit away from
 * being false.
 *
 * Pure, so the rule can be checked on the JVM. What it does NOT do is renegotiate
 * media — see [Escalation.Accepted] and the note in QuietCallContent.
 */
object CallEscalation {

    /** How long an unanswered request waits before it gives up. */
    const val REQUEST_TIMEOUT_SECONDS = 30

    /**
     * How long after a decline before asking is possible again.
     *
     * A decline in this product is often "I cannot speak right now", not "no thank
     * you". Letting the other person re-ask immediately turns a refusal into pressure,
     * from someone who is already the more vocal party. Five minutes is long enough
     * that the second ask is a new thought rather than a nudge.
     */
    const val DECLINE_COOLDOWN_SECONDS = 300

    sealed interface Escalation {
        /** Nothing is happening. The icon is tappable if [canRequest] says so. */
        data object Idle : Escalation

        /** We asked. Our own microphone is still CLOSED; we are waiting on them. */
        data class Requested(val secondsWaiting: Int) : Escalation

        /**
         * They asked us. Nothing has changed on this device: no microphone, no audio.
         * Only [accept] moves from here, and only a person can call it.
         */
        data class Invited(val secondsWaiting: Int) : Escalation

        /**
         * Both sides said yes. THIS IS A DECISION, NOT A CONNECTION — the media
         * renegotiation is a separate step that this file does not perform and cannot
         * promise. The UI must not describe the call as voice until the transport says
         * so.
         */
        data object Accepted : Escalation

        /** Refused, or nobody answered. [secondsUntilCanAskAgain] gates the next ask. */
        data class Declined(val secondsUntilCanAskAgain: Int) : Escalation
    }

    /**
     * Whether the call icon may be offered at all.
     *
     * Every clause is a refusal to put a button somewhere it would fail:
     *  - voice calls have nothing to escalate to;
     *  - a call that is not CONNECTED cannot carry a request, and offering during
     *    RECONNECTING invites a tap that silently does nothing;
     *  - without the data channel there is no way to ASK, since the request rides the
     *    same channel the messages do;
     *  - and a cooldown is still running after a decline.
     */
    fun canRequest(
        isTextMode: Boolean,
        callState: CallState,
        chatReady: Boolean,
        escalation: Escalation,
    ): Boolean =
        isTextMode &&
            callState == CallState.CONNECTED &&
            chatReady &&
            escalation is Escalation.Idle

    /**
     * One second of waiting.
     *
     * A request or an invitation that is never answered expires. An expired INVITATION
     * is a decline, not an accept — the person who was asked said nothing, and silence
     * from someone who may be unable to speak must never be read as consent. That
     * sentence is the whole reason this function exists rather than a timer in a
     * composable.
     */
    fun tick(escalation: Escalation): Escalation = when (escalation) {
        is Escalation.Requested ->
            if (escalation.secondsWaiting + 1 >= REQUEST_TIMEOUT_SECONDS) {
                Escalation.Declined(DECLINE_COOLDOWN_SECONDS)
            } else {
                Escalation.Requested(escalation.secondsWaiting + 1)
            }

        is Escalation.Invited ->
            if (escalation.secondsWaiting + 1 >= REQUEST_TIMEOUT_SECONDS) {
                Escalation.Declined(DECLINE_COOLDOWN_SECONDS)
            } else {
                Escalation.Invited(escalation.secondsWaiting + 1)
            }

        is Escalation.Declined ->
            if (escalation.secondsUntilCanAskAgain <= 1) Escalation.Idle
            else Escalation.Declined(escalation.secondsUntilCanAskAgain - 1)

        // Accepted is terminal here: the transport owns what happens next, and ticking
        // it back to anything would mean this file could un-accept a call it does not
        // control. Idle has nothing to count.
        Escalation.Accepted, Escalation.Idle -> escalation
    }

    /** This person tapped the call icon. */
    fun request(current: Escalation): Escalation =
        if (current is Escalation.Idle) Escalation.Requested(0) else current

    /** The peer asked us. Ignored unless we are idle, so it cannot interrupt our own ask. */
    fun invited(current: Escalation): Escalation =
        if (current is Escalation.Idle) Escalation.Invited(0) else current

    /**
     * This person tapped Accept on their OWN phone.
     *
     * Only reachable from [Escalation.Invited]. Accepting from [Escalation.Requested]
     * would mean the asker could accept on the other person's behalf, which is the
     * exact failure this whole file is written to prevent.
     */
    fun accept(current: Escalation): Escalation =
        if (current is Escalation.Invited) Escalation.Accepted else current

    /** Either side said no, at either end. */
    fun decline(current: Escalation): Escalation = when (current) {
        is Escalation.Requested, is Escalation.Invited ->
            Escalation.Declined(DECLINE_COOLDOWN_SECONDS)
        else -> current
    }

    /**
     * The peer accepted OUR request.
     *
     * Reachable only from [Escalation.Requested]: a peer cannot move us from Idle or
     * from Invited, so a stray or replayed accept on the wire cannot open this
     * device's microphone.
     */
    fun peerAccepted(current: Escalation): Escalation =
        if (current is Escalation.Requested) Escalation.Accepted else current
}

/** The words. Here so they can be asserted without rendering a call. */
object CallEscalationCopy {
    const val ICON_DESCRIPTION = "Switch to voice"

    /** Shown to the person who asked. It must not imply the other side has agreed. */
    const val WAITING = "Asked to switch to voice"

    /**
     * Shown to the person who was asked. It names the consequence — the microphone —
     * because that is the thing they are consenting to, and they chose this mode
     * precisely to avoid it.
     */
    const val INVITED_TITLE = "They would like to talk"
    const val INVITED_BODY =
        "Switching to voice turns on your microphone. You can stay on text instead."
    const val INVITED_ACCEPT = "Turn on my microphone"
    const val INVITED_DECLINE = "Stay on text"

    /** After a decline. Neutral: a refusal here is usually "I can't", not "I won't". */
    const val DECLINED = "Staying on text"
}
