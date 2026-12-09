package com.ongero.app.data.api

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeParseException

/**
 * How a conversation row is READ, as a rule rather than as code inside a composable.
 *
 * Pure, so it can be tested on the JVM, and so the two decisions that are easy to get
 * quietly wrong are written down in one place:
 *
 *  - **A null last-active day is not "offline".** D4 made last seen reciprocal, so the
 *    server sends null when EITHER side has it switched off. "Offline", "away" or a
 *    dash all state something the server did not say, and the person it describes may
 *    be reading at that moment. Absent means absent.
 *  - **The list carries no message text.** There is no preview field on the wire at
 *    all — bodies are destroyed on delivery — so a row describes only WHETHER
 *    something arrived, never what. [lastMessageHint] exists to stop someone reaching
 *    for a preview that is not there and inventing one from the sender id.
 */
object ConversationListRules {

    /** What the row's `state` means to a reader. Unknown values are never "kept". */
    enum class State { KEPT, PENDING_KEEP, GONE, UNKNOWN }

    fun stateOf(wire: String?): State = when (wire) {
        "kept" -> State.KEPT
        "pending_keep" -> State.PENDING_KEEP
        "gone" -> State.GONE
        // A newer server, or a typo. Not KEPT: treating an unrecognised state as a
        // live conversation is the failure that puts a dead thread back in someone's
        // list and lets them type into it.
        else -> State.UNKNOWN
    }

    /**
     * The badge. Capped for display only — the real count stays on the row.
     *
     * Zero renders as no badge rather than "0", which is a different statement.
     */
    fun unreadBadge(unread: Int?): String? {
        val n = unread ?: 0
        return when {
            n <= 0 -> null
            n > 99 -> "99+"
            else -> n.toString()
        }
    }

    /** What to show where a peer's last activity would go. */
    sealed interface LastSeen {
        /** Either side has last seen off, or the server sent nothing. Show NOTHING. */
        data object Hidden : LastSeen

        /** A day, never a time: the server truncates to the day and so do we. */
        data class Day(val label: String) : LastSeen
    }

    /**
     * Render `peerLastActiveDay`.
     *
     * [today] is passed in rather than read from the clock, so the boundary cases are
     * testable without waiting for midnight.
     *
     * Day granularity is not a rounding convenience: a timestamp would say which
     * minute an anonymous person opened the app, which is exactly the resolution this
     * product should not publish about someone in distress.
     */
    fun lastSeen(
        peerLastActiveDay: String?,
        today: LocalDate,
        zone: ZoneId = ZoneId.systemDefault(),
    ): LastSeen {
        if (peerLastActiveDay.isNullOrBlank()) return LastSeen.Hidden

        val day = try {
            Instant.parse(peerLastActiveDay).atZone(zone).toLocalDate()
        } catch (_: DateTimeParseException) {
            // An unparseable timestamp is not a licence to guess. Hidden says only
            // "we are not showing this", which remains true.
            return LastSeen.Hidden
        }

        return LastSeen.Day(
            when {
                day == today -> "Active today"
                day == today.minusDays(1) -> "Active yesterday"
                // A future day means clock skew between the device and the server.
                // Reporting it as a date would read as a prediction.
                day.isAfter(today) -> "Active today"
                day.isAfter(today.minusDays(7)) -> "Active ${day.dayOfWeek.name.lowercase()
                    .replaceFirstChar { it.uppercase() }}"
                else -> "Active $day"
            },
        )
    }

    /**
     * The one line a row may say about the last message.
     *
     * NOT a preview. The wire has no body field for the list, because the bodies are
     * deleted once the recipient's device has them, and the only durable facts are
     * whether the last message carried media and who sent it.
     */
    fun lastMessageHint(lastHasMedia: Boolean?, lastSenderIsMe: Boolean): String = when {
        lastHasMedia == true && lastSenderIsMe -> "You sent an attachment"
        lastHasMedia == true -> "Sent an attachment"
        lastSenderIsMe -> "You replied"
        else -> "New message"
    }

    /**
     * Whether this row may be typed into.
     *
     * A closed conversation still appears — that is the whole point of the tombstone,
     * so leaving is visible to both people rather than a thread silently vanishing —
     * but it accepts nothing. The server would refuse with `closed` anyway; refusing
     * here means the person is not invited to type a message that cannot be sent.
     */
    fun canSend(state: State): Boolean = state == State.KEPT

    /**
     * What a failed load says, and whether it may offer a retry.
     *
     * The retry question is the point. [ApiFailure.CLIENT] and [ApiFailure.UNAUTHORIZED]
     * mean the request itself was refused, so repeating it unchanged cannot work — and a
     * "Try again" button that can only fail again is the same defect D8 names for a
     * refused photo: a lie with a button on it.
     */
    data class Failure(val message: String, val canRetry: Boolean)

    // Exhaustive and without an `else`, so a failure kind added to ApiFailure later is a
    // compile error here rather than silently inheriting someone else's sentence.
    fun failure(failure: ApiFailure): Failure = when (failure) {
        ApiFailure.NETWORK -> Failure(
            "You appear to be offline. This will load when you are connected again.",
            canRetry = true,
        )

        ApiFailure.SERVER -> Failure(
            "Ongero could not answer just now. This is not something you did.",
            canRetry = true,
        )

        ApiFailure.UNAUTHORIZED -> Failure(
            "This device needs to sign in again before your conversations can load.",
            canRetry = false,
        )

        ApiFailure.CLIENT -> Failure(
            "Ongero could not accept that request. Updating the app may help.",
            canRetry = false,
        )

        // A 2xx whose body would not parse. The server is answering and the token is
        // fine, so neither of the sentences above fits: asking again gets the same
        // reply, which is why this does not offer a retry either.
        ApiFailure.MALFORMED -> Failure(
            "This version of the app could not make sense of the reply. Updating may help.",
            canRetry = false,
        )
    }
}
