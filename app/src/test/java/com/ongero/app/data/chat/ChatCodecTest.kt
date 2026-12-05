package com.ongero.app.data.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Quiet Mode's wire format, tested on the JVM because it has no Android in it.
 *
 * What makes this worth testing rather than eyeballing: the thing travelling through
 * here is what someone said during the hardest conversation they will have this
 * month. A format bug does not produce an error — it produces a message that arrives
 * truncated, or mangled, or as the literal characters of a protocol frame, and the
 * person reading it has no way to tell that is what happened.
 */
class ChatCodecTest {

    // ── round trips ────────────────────────────────────────────────────────────

    @Test
    fun `a message survives the round trip exactly`() {
        val said = ChatWire.Said("I miss someone I'm still upset with.")
        assertEquals(said, ChatCodec.decode(ChatCodec.encode(said)))
    }

    /**
     * The reason the format is a marker byte and then the body verbatim: none of
     * these need escaping, so none of them can be escaped wrongly. Each of these
     * breaks a naive JSON or delimiter-separated format.
     */
    @Test
    fun `bodies that break other formats survive unchanged`() {
        val awkward = listOf(
            """He said "it's fine" and left.""",
            "line one\nline two\nline three",
            "a backslash \\ and a brace }",
            """{"type":"message","text":"not actually json"}""",
            "m",            // the marker character itself as a whole message
            "t1",           // a typing frame's bytes, typed by a person
            "comma,semi;colon|pipe",
            "\u0000 a null in the middle",
            "😔 emoji and ligatures ﬁ and 日本語",
            "\t  odd whitespace inside   the body",
        )

        for (body in awkward) {
            val decoded = ChatCodec.decode(ChatCodec.encode(ChatWire.Said(body)))
            assertEquals("body was corrupted: $body", ChatWire.Said(body.trim()), decoded)
        }
    }

    @Test
    fun `typing frames survive the round trip`() {
        for (active in listOf(true, false)) {
            val frame = ChatWire.Typing(active)
            assertEquals(frame, ChatCodec.decode(ChatCodec.encode(frame)))
        }
    }

    /**
     * Typing on and typing off must not encode to the same bytes. If they did, the
     * indicator would latch on and the other person would appear to be composing a
     * reply for the rest of the call.
     */
    @Test
    fun `typing on and typing off are different frames`() {
        assertTrue(ChatCodec.encode(ChatWire.Typing(true)) != ChatCodec.encode(ChatWire.Typing(false)))
    }

    /** A message must never decode as a typing frame, or it would vanish silently. */
    @Test
    fun `a message is never mistaken for a typing frame`() {
        for (body in listOf("1", "0", "t1", "typing", "")) {
            val encoded = ChatCodec.encode(ChatWire.Said("x$body"))
            assertTrue(
                "'$body' decoded as $encoded which is not a Said",
                ChatCodec.decode(encoded) is ChatWire.Said,
            )
        }
    }

    // ── what is refused ────────────────────────────────────────────────────────

    @Test
    fun `blank input is not a message`() {
        for (blank in listOf("", "   ", "\n\n", "\t")) {
            assertNull("prepare accepted a blank message: '$blank'", ChatCodec.prepare(blank))
        }
    }

    @Test
    fun `prepare trims but keeps the words`() {
        assertEquals("Can you just listen for a bit?", ChatCodec.prepare("  Can you just listen for a bit?\n"))
    }

    @Test
    fun `an over-long message is capped rather than refused`() {
        val tooLong = "a".repeat(ChatCodec.MAX_MESSAGE_CHARS + 500)
        val prepared = ChatCodec.prepare(tooLong)
        assertEquals(ChatCodec.MAX_MESSAGE_CHARS, prepared?.length)
    }

    /**
     * The far end is an anonymous stranger who may not be running this app. A frame
     * claiming a megabyte of text must not reach the UI at full length.
     */
    @Test
    fun `an over-long received message is capped on the way in`() {
        val hostile = "m" + "a".repeat(ChatCodec.MAX_MESSAGE_CHARS * 10)
        val decoded = ChatCodec.decode(hostile) as ChatWire.Said
        assertEquals(ChatCodec.MAX_MESSAGE_CHARS, decoded.text.length)
    }

    /**
     * Unknown frames are dropped, not rendered and not thrown. A future build might
     * send a read receipt or a reaction; this one must ignore it and keep the channel
     * working for the messages that follow.
     */
    @Test
    fun `an unknown frame is dropped quietly`() {
        for (unknown in listOf("", "z", "zanything", "T1", "M hello", "t", "t2", "txyz")) {
            assertNull("'$unknown' should not decode", ChatCodec.decode(unknown))
        }
    }

    @Test
    fun `an empty message body is dropped rather than shown as an empty bubble`() {
        for (empty in listOf("m", "m   ", "m\n")) {
            assertNull("'$empty' should not decode to a message", ChatCodec.decode(empty))
        }
    }
}
