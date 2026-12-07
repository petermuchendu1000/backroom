package com.ongero.app.data.api

import com.google.gson.annotations.SerializedName

/**
 * What the server decided about a message we tried to send.
 *
 * SEVEN values, and the server returns all of them with HTTP 200 except
 * `not_a_member`, which is a 403. That is the whole reason this type exists: a
 * client that reads the status line and shows a SENT tick is wrong six times out
 * of seven, and wrong in the direction that tells someone their message arrived
 * when it did not.
 *
 * Deliberately NOT a Gson-deserialised enum. Gson maps an unrecognised constant to
 * NULL without complaint, so a verdict a future server adds would arrive as null,
 * and every `verdict != ACCEPTED` check would read it as... whatever the null
 * branch happens to do. [fromWire] makes that case explicit and non-accepting.
 */
enum class SendVerdict(val wire: String) {
    /** The only value that means the message is on the server. */
    ACCEPTED("accepted"),

    /**
     * This exact n was already accepted. A retry of something that worked, so the
     * bubble is SENT — but only if we actually attempted it. See the note on
     * [SendOutcome.accepted].
     */
    ALREADY_ACCEPTED("already_accepted"),

    /** n was not sent_n + 1. The thread is ahead of or behind us; reseed and resend. */
    OUT_OF_ORDER("out_of_order"),

    /** D8: the server refused the file. Retrying the same bytes will fail again. */
    BAD_MEDIA("bad_media"),

    /** Both people have not consented to keep this conversation, so it holds nothing. */
    NOT_KEPT("not_kept"),

    /** Someone left. Nothing more goes into this thread, ever. */
    CLOSED("closed"),

    /** 403. Not our conversation. */
    NOT_A_MEMBER("not_a_member"),

    /**
     * A verdict this build does not know. NEVER treated as success.
     *
     * A server newer than the app is the ordinary case for a phone that has not
     * updated, so this is a state the app will really reach, not a defensive
     * flourish.
     */
    UNKNOWN("");

    companion object {
        fun fromWire(value: String?): SendVerdict =
            entries.firstOrNull { it.wire == value && it != UNKNOWN } ?: UNKNOWN
    }
}

/** The server's answer to a send, with the verdict already resolved. */
data class SendOutcome(
    val verdict: SendVerdict,
    /**
     * The server's own sent_n AFTER the call. A client that was refused reseeds
     * from this rather than guessing, which is what stops an out_of_order from
     * wedging the thread.
     */
    val serverSentN: Long,
    val acceptedAt: String?,
) {
    /**
     * Whether the body is on the server.
     *
     * ALREADY_ACCEPTED counts, because the only way to see it for an n we sent is
     * that an earlier attempt of ours succeeded and its response was lost. It does
     * NOT count as proof the recipient has it — that is acked_n, and nothing in
     * this response speaks to it.
     */
    val accepted: Boolean
        get() = verdict == SendVerdict.ACCEPTED || verdict == SendVerdict.ALREADY_ACCEPTED

    /** Whether sending these same bytes again could ever work. */
    val worthRetrying: Boolean
        get() = when (verdict) {
            SendVerdict.OUT_OF_ORDER -> true
            SendVerdict.ACCEPTED, SendVerdict.ALREADY_ACCEPTED -> false
            SendVerdict.BAD_MEDIA, SendVerdict.NOT_KEPT, SendVerdict.CLOSED,
            SendVerdict.NOT_A_MEMBER, SendVerdict.UNKNOWN -> false
        }
}

// ----------------------------------------------------------------- wire models
// Field names are the server's, verbatim (conversations.service.ts maps every
// snake_case column to camelCase before it reaches the wire). Timestamps stay
// STRINGS: they arrive as ISO-8601 and Gson's default Date parsing is
// locale-sensitive and silently lossy on offsets. Whatever needs a clock parses
// one deliberately.

internal data class SendMessageRequest(
    val n: Long,
    val body: String?,
    val mediaId: String?,
)

internal data class WatermarkRequest(val n: Long)

internal data class CreateConversationRequest(
    val callId: String,
    val topic: String?,
)

data class SendResponse(
    val verdict: String?,
    val serverSentN: Long?,
    val acceptedAt: String?,
)

data class CreateConversationResponse(
    val conversationId: String?,
    val created: Boolean?,
)

data class AckResponse(
    val ackedN: Long?,
    val bodiesReleased: Long?,
)

/** One row of the conversation list. No message text: the list carries no plaintext. */
data class ConversationRow(
    val id: String?,
    /** "kept", "pending_keep" or "gone". */
    val state: String?,
    val keptAt: String?,
    val keepDeadline: String?,
    val closedAt: String?,
    val lastActivityAt: String?,
    val lastSenderId: String?,
    val lastHasMedia: Boolean?,
    val peerId: String?,
    val unread: Int?,
    val peerSentN: Long?,
    val myAckedN: Long?,
    val mySentN: Long?,
    /** D4, at DAY granularity. Null when either side has last seen off. */
    val peerLastActiveDay: String?,
)

/** A message body the server is still holding for this device. */
data class PendingMessage(
    val conversationId: String?,
    val senderId: String?,
    val senderN: Long?,
    val body: String?,
    val mediaId: String?,
    val createdAt: String?,
)

@Suppress("unused")
internal data class ConversationRowsEnvelope(
    @SerializedName("rows") val rows: List<ConversationRow>?,
)

/**
 * Conversations that outlive the call.
 *
 * Every call goes through [SessionManager.withToken], so a 401 refreshes and
 * retries in one place. The caller's identity is ALWAYS the bearer: no endpoint
 * here takes a user id, so there is no shape of any of these requests that acts
 * as somebody else.
 */
class ConversationsApi(
    private val api: ApiClient,
    private val session: SessionManager,
) {
    suspend fun create(callId: String, topic: String?): ApiResult<CreateConversationResponse> =
        session.withToken { token ->
            api.post(BASE, CreateConversationRequest(callId, topic),
                CreateConversationResponse::class.java, token)
        }

    suspend fun list(): ApiResult<Array<ConversationRow>> =
        session.withToken { token -> api.get(BASE, Array<ConversationRow>::class.java, token) }

    suspend fun pending(): ApiResult<Array<PendingMessage>> =
        session.withToken { token ->
            api.get("$BASE/pending", Array<PendingMessage>::class.java, token)
        }

    /**
     * Send one message.
     *
     * [n] is the sender's own sequence number and MUST be sent_n + 1. The server
     * refuses anything else with OUT_OF_ORDER rather than accepting a gap, which
     * is what makes a single scalar watermark sufficient on both sides.
     */
    suspend fun send(
        conversationId: String,
        n: Long,
        body: String?,
        mediaId: String? = null,
    ): ApiResult<SendOutcome> =
        session.withToken { token ->
            when (
                val r = api.post(
                    "$BASE/$conversationId/messages",
                    SendMessageRequest(n, body, mediaId),
                    SendResponse::class.java,
                    token,
                )
            ) {
                is ApiResult.Ok -> ApiResult.Ok(
                    SendOutcome(
                        verdict = SendVerdict.fromWire(r.value.verdict),
                        serverSentN = r.value.serverSentN ?: 0L,
                        acceptedAt = r.value.acceptedAt,
                    ),
                )

                // 403 is the server's way of saying not_a_member, and it is the one
                // verdict that does NOT arrive in a 200 body. Turning it back into a
                // verdict here keeps the caller's handling in one shape instead of
                // two.
                is ApiResult.Err ->
                    if (r.httpStatus == 403) {
                        ApiResult.Ok(SendOutcome(SendVerdict.NOT_A_MEMBER, 0L, null))
                    } else {
                        r
                    }
            }
        }

    /**
     * Tell the server this device has DURABLY STORED every peer message up to [n].
     *
     * This releases bodies. Call it after the write to local storage has returned,
     * never before, and never from a path that only displayed a message: an ack is
     * the one irreversible thing a reader can do.
     */
    suspend fun ack(conversationId: String, n: Long): ApiResult<AckResponse> =
        session.withToken { token ->
            api.post("$BASE/$conversationId/ack", WatermarkRequest(n),
                AckResponse::class.java, token)
        }

    /**
     * Mark read up to [n] — what the HUMAN has seen, for the unread badge.
     *
     * Distinct from [ack] on purpose, and the distinction is load-bearing: the
     * server clamps read_n to acked_n, so this can never acknowledge delivery of a
     * body this device has not stored. Opening a thread must call THIS, never ack.
     */
    suspend fun read(conversationId: String, n: Long): ApiResult<Unit> =
        session.withToken { token ->
            api.post("$BASE/$conversationId/read", WatermarkRequest(n),
                AckResponse::class.java, token)
        }.let { if (it is ApiResult.Ok) ApiResult.Ok(Unit) else it as ApiResult.Err }

    /** This person consents to keep the conversation. Both must, or it is swept. */
    suspend fun keep(conversationId: String): ApiResult<Unit> = unitPost("$BASE/$conversationId/keep")

    /** Leave. Closes it for both, and the other person sees it go. */
    suspend fun leave(conversationId: String): ApiResult<Unit> = unitPost("$BASE/$conversationId/leave")

    /**
     * D5: report that the session has ended, which ARMS keep_deadline.
     *
     * A phone that is force-quit or loses signal never gets here, which is why the
     * server also sweeps unarmed conversations on age. Best effort, not a promise.
     */
    suspend fun sessionEnd(conversationId: String): ApiResult<Unit> =
        unitPost("$BASE/$conversationId/session-end")

    private suspend fun unitPost(path: String): ApiResult<Unit> =
        session.withToken { token ->
            api.post(path, emptyMap<String, String>(), UnitAck::class.java, token)
        }.let { if (it is ApiResult.Ok) ApiResult.Ok(Unit) else it as ApiResult.Err }

    /** A body we do not read, but Gson needs a type and `Unit` is not one it builds. */
    internal class UnitAck

    private companion object {
        /** No leading slash: REST_API_URL already ends in /api/v1. */
        const val BASE = "conversations"
    }
}
