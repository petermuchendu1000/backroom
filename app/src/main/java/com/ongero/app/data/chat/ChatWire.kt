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

    private const val TYPING_ON = "1"
    private const val TYPING_OFF = "0"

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

            else -> null
        }
    }
}
