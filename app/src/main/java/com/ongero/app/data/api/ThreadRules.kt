package com.ongero.app.data.api

import com.ongero.app.data.api.ConversationListRules.State

/**
 * The words a thread says when it is not a live one, and what it offers when it is.
 *
 * Here rather than inside the composable for the reason [ConversationListRules] and
 * ConversationListCopy exist: these are decisions and promises, and both can only be
 * checked by rendering them if they live in a composable.
 */
object ThreadCopy {
    /** Shown where the composer would be, on a conversation that ended. */
    const val GONE_NOTICE = "This conversation ended. You can still read it."

    /**
     * Shown while the other person has not yet chosen to keep it. The deadline is real
     * and the sweep enforces it, so this may not imply the thread will wait indefinitely.
     */
    const val PENDING_NOTICE = "Waiting for them to keep this before you can reply."

    /**
     * A state this build does not recognise. It says only what is true — that replying
     * is unavailable — and promises nothing about when, because we do not know what the
     * server meant.
     */
    const val UNKNOWN_NOTICE = "Replying is not available here."

    /** Matches the in-call composer, so the same act reads the same way in both places. */
    const val COMPOSER_PLACEHOLDER = "Type what you want to say"

    const val SEND = "Send"
    const val ATTACH = "Add a photo"

    /**
     * The call icon's label. It says what tapping it STARTS, not that a call is
     * happening: CallEscalation still requires consent before any microphone opens, and
     * a label promising a call would misdescribe a button that opens a question.
     */
    const val CALL = "Ask to switch to voice"

    const val BACK = "Back"

    /**
     * The title before the row that names the peer has arrived, and if it never does.
     *
     * Deliberately not "Listener" or an id: inventing a label for someone we have not
     * loaded yet would put a name on the screen that may turn out to be the wrong one.
     */
    const val UNNAMED = "Conversation"
}

/**
 * What a thread screen may offer, decided outside the composable.
 *
 * Pure, so every branch is testable on the JVM without rendering anything.
 */
object ThreadRules {

    /** Whether the person may type, and what to say instead when they may not. */
    sealed interface Composer {
        /** A live conversation. The composer is shown. */
        data object Enabled : Composer

        /** Not a live conversation. [notice] replaces the composer. */
        data class Disabled(val notice: String) : Composer
    }

    /**
     * Whether the person may type, and what the screen says instead when they may not.
     *
     * The liveness question is NOT re-answered here: it delegates to
     * [ConversationListRules.canSend], which already decides it for the list. Two
     * answers to "is this thread live" would be free to drift, and the one that drifted
     * would invite someone to type into a conversation the server will refuse.
     */
    fun composer(state: State): Composer {
        if (ConversationListRules.canSend(state)) return Composer.Enabled

        return Composer.Disabled(
            when (state) {
                State.GONE -> ThreadCopy.GONE_NOTICE
                State.PENDING_KEEP -> ThreadCopy.PENDING_NOTICE
                // KEPT is unreachable: canSend returned false to arrive here. Both are
                // listed so the `when` stays exhaustive WITHOUT an else branch, which
                // is what makes a state added later a compile error rather than a wrong
                // sentence shown to someone.
                State.KEPT, State.UNKNOWN -> ThreadCopy.UNKNOWN_NOTICE
            },
        )
    }

    /**
     * Whether the call icon is offered.
     *
     * Stated separately from [composer] rather than delegating, because it is a
     * different question that happens to have the same answer today: typing needs a
     * live conversation, and so does ringing someone. They are plausible to diverge —
     * a thread could accept messages while voice is unavailable — and a delegation
     * would hide that the day it happens.
     *
     * Reachability is deliberately NOT consulted. Whether the peer's device answers is
     * the signalling layer's to discover, and a call icon that disappeared whenever
     * someone closed the app would report presence this product does not publish.
     */
    fun canCall(state: State): Boolean = state == State.KEPT

    /**
     * Whether an attachment may be started.
     *
     * Deliberately delegates rather than re-deciding: "can this thread accept something
     * new" already has one answer, and a second one here would be free to drift from it.
     */
    fun canAttach(state: State): Boolean = ConversationListRules.canSend(state)

    /**
     * What a send verdict does to the bubble that was drawn optimistically.
     *
     * [SendOutcome.accepted] already decides whether the body reached the server. This
     * decides the OTHER half, which is the one the person acts on: when it did not,
     * is tapping again worth anything?
     *
     * ChatMessage forbids `delivered = true` with a refusal reason, so every branch
     * here must produce one or the other and never both.
     */
    data class SendResult(val delivered: Boolean, val refusedReason: String?)

    // Exhaustive and without an `else`, so a verdict added to SendVerdict later is a
    // compile error rather than silently inheriting a neighbour's meaning. UNKNOWN
    // already exists precisely because a server newer than the app is ordinary.
    fun afterSend(verdict: SendVerdict): SendResult = when (verdict) {
        // ALREADY_ACCEPTED counts as sent: the only way to see it for an n we sent is
        // that an earlier attempt of ours worked and its response was lost.
        SendVerdict.ACCEPTED, SendVerdict.ALREADY_ACCEPTED ->
            SendResult(delivered = true, refusedReason = null)

        // The thread is ahead of or behind us. Reseeding from serverSentN and sending
        // again is exactly what fixes it, so this is the retryable shape: no reason,
        // which the bubble renders as "Not sent - tap and try again".
        SendVerdict.OUT_OF_ORDER ->
            SendResult(delivered = false, refusedReason = null)

        // D8. The server looked at the bytes and said no.
        SendVerdict.BAD_MEDIA ->
            SendResult(delivered = false, refusedReason = "That file could not be sent.")

        SendVerdict.NOT_KEPT -> SendResult(
            delivered = false,
            refusedReason = "This conversation is not kept yet, so it holds nothing.",
        )

        SendVerdict.CLOSED -> SendResult(
            delivered = false,
            refusedReason = "This conversation has ended.",
        )

        SendVerdict.NOT_A_MEMBER -> SendResult(
            delivered = false,
            refusedReason = "This is not your conversation.",
        )

        // Never success, and not retryable either: repeating the same call against the
        // same server returns the same verdict this build still will not understand.
        SendVerdict.UNKNOWN -> SendResult(
            delivered = false,
            refusedReason = "This version of the app could not send that.",
        )
    }
}
