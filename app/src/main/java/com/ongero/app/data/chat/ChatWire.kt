package com.ongero.app.data.chat

/**
 * What one phone says to the other over the Quiet Mode data channel.
 *
 * The channel carries two things: what someone typed, and whether they are typing
 * right now. The second is not decoration. The consistent finding against text-based
 * support is the absence of the cues a voice call gives for free — a breath, a pause,
 * the sound of someone still being there. A typing indicator is the substitute, and
 * without it a thirty-second gap while someone composes a hard sentence is
 * indistinguishable from them having left.
 */
sealed interface ChatWire {
    /** Something the other person typed and sent. */
    data class Said(val text: String) : ChatWire

    /** The other person has started, or stopped, composing. */
    data class Typing(val active: Boolean) : ChatWire

    /**
     * The other person asked to move this conversation to voice.
     *
     * ARRIVING IS NOT CONSENTING. This frame only ever produces an invitation on this
     * device; CallEscalation.accept is the single way past it, and only a person can
     * call that. See the safety property at the top of CallEscalation.
     */
    data object VoiceRequested : ChatWire

    /** They accepted the request WE sent. Still not a connection: media must follow. */
    data object VoiceAccepted : ChatWire

    /** They said no, or their request timed out at their end. */
    data object VoiceDeclined : ChatWire

    /**
     * A photo, by reference. The bytes went up over HTTPS; this carries only the id.
     *
     * [caption] may be empty: 007_chat_threads.sql allows a message with a media id and
     * no body, so the wire has to as well, or a photo sent with no words would be
     * unrepresentable on one path and fine on the other.
     */
    data class Photo(val mediaId: String, val caption: String = "") : ChatWire
}

/**
 * The frame format: one marker byte, then the payload verbatim.
 *
 * Not JSON, for three reasons. The app's unit tests run with
 * `isReturnDefaultValues = true`, so `org.json` is a stub that returns nothing and
 * any JSON format would be untestable off-device — which is how a wire format gets
 * shipped unverified. A message body is arbitrary text that would need escaping, and
 * an escaping bug here corrupts what someone said at the worst possible moment. And
 * every byte may cross a TURN relay on mobile data, so `m` beats `{"type":"message",
 * "text":`.
 *
 * Everything after the marker is the body exactly as typed, so quotes, newlines,
 * emoji and backslashes need no handling at all.
 */
object ChatCodec {

    private const val MARKER_SAID = 'm'
    private const val MARKER_TYPING = 't'

    /**
     * One marker for all three escalation frames, discriminated by the payload, the
     * same shape [MARKER_TYPING] uses. One marker rather than three keeps the marker
     * space small and makes an unrecognised escalation fall into a single `else`
     * instead of looking like an unknown frame type.
     */
    private const val MARKER_VOICE = 'v'

    /**
     * A photo, carried as an id and an optional caption.
     *
     * The two are separated by a NEWLINE, and that choice is what keeps the format's
     * one virtue intact. A media id is a uuid and cannot contain a newline, so the
     * FIRST newline always ends it and everything after is the caption exactly as
     * typed — quotes, emoji, blank lines and all. Any other separator, or an escaping
     * scheme, could corrupt the words someone wrote under a photo, which is the same
     * class of bug the marker-byte format exists to avoid.
     */
    private const val MARKER_PHOTO = 'p'
    private const val PHOTO_SEPARATOR = '\n'

    private const val TYPING_ON = "1"
    private const val TYPING_OFF = "0"

    private const val VOICE_REQUEST = "r"
    private const val VOICE_ACCEPT = "a"
    private const val VOICE_DECLINE = "d"

    /**
     * The longest message that will be sent.
     *
     * SCTP would carry far more, but a cap belongs here rather than nowhere: the far
     * end is an anonymous stranger, and the receiving side renders whatever arrives.
     * 2000 characters is several paragraphs — long enough that nobody composing in
     * good faith will reach it.
     */
    const val MAX_MESSAGE_CHARS = 2000

    /**
     * Prepares text for sending, or returns null if there is nothing to send.
     *
     * Trailing whitespace is dropped and an empty or blank message is refused: a
     * stray send is a message bubble containing nothing, which reads to the other
     * person as something they failed to receive.
     */
    fun prepare(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        return if (trimmed.length > MAX_MESSAGE_CHARS) trimmed.take(MAX_MESSAGE_CHARS) else trimmed
    }

    fun encode(frame: ChatWire): String = when (frame) {
        is ChatWire.Said -> MARKER_SAID + frame.text
        is ChatWire.Typing -> MARKER_TYPING + if (frame.active) TYPING_ON else TYPING_OFF
        ChatWire.VoiceRequested -> MARKER_VOICE + VOICE_REQUEST
        ChatWire.VoiceAccepted -> MARKER_VOICE + VOICE_ACCEPT
        ChatWire.VoiceDeclined -> MARKER_VOICE + VOICE_DECLINE
        // No separator at all when there is no caption, so a photo sent without words
        // does not travel with a trailing newline that round-trips into an empty line.
        is ChatWire.Photo ->
            if (frame.caption.isEmpty()) {
                MARKER_PHOTO + frame.mediaId
            } else {
                MARKER_PHOTO + frame.mediaId + PHOTO_SEPARATOR + frame.caption
            }
    }

    /**
     * Reads a frame, or returns null if this build does not understand it.
     *
     * Null rather than an exception, and null rather than a guess. A frame from a
     * newer build carrying something this one has never heard of is dropped quietly;
     * rendering an unknown frame as if it were a message would put protocol bytes
     * into a conversation, and throwing would take down the channel for every
     * subsequent message too.
     */
    fun decode(raw: String): ChatWire? {
        if (raw.isEmpty()) return null

        return when (raw[0]) {
            MARKER_SAID -> {
                val body = raw.substring(1)
                // A received message is trimmed and length-capped on the way in as
                // well as on the way out. The sender is an anonymous stranger whose
                // app may not be this one.
                val text = body.trim()
                if (text.isEmpty()) null else ChatWire.Said(text.take(MAX_MESSAGE_CHARS))
            }

            MARKER_TYPING -> when (raw.substring(1)) {
                TYPING_ON -> ChatWire.Typing(true)
                TYPING_OFF -> ChatWire.Typing(false)
                else -> null
            }

            // An escalation this build does not recognise is DROPPED, not guessed.
            // Guessing which one a newer app meant could answer a question about
            // someone's microphone on their behalf.
            MARKER_PHOTO -> {
                val payload = raw.substring(1)
                val split = payload.indexOf(PHOTO_SEPARATOR)
                val id = if (split < 0) payload else payload.substring(0, split)
                val caption = if (split < 0) "" else payload.substring(split + 1)

                // An id that is blank, or that contains whitespace, is not a uuid and
                // references nothing. Drawing a bubble for it would point at a photo
                // that does not exist. The caption is capped but NOT trimmed: trimming
                // would silently edit what someone wrote.
                if (id.isBlank() || id.any { it.isWhitespace() }) {
                    null
                } else {
                    ChatWire.Photo(id, caption.take(MAX_MESSAGE_CHARS))
                }
            }

            MARKER_VOICE -> when (raw.substring(1)) {
                VOICE_REQUEST -> ChatWire.VoiceRequested
                VOICE_ACCEPT -> ChatWire.VoiceAccepted
                VOICE_DECLINE -> ChatWire.VoiceDeclined
                else -> null
            }

            else -> null
        }
    }
}
