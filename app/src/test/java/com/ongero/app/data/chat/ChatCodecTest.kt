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

    // ── photos ─────────────────────────────────────────────────────────────────

    private val anId = "7f1c2b9a-0000-4000-8000-00000000abcd"

    @Test
    fun `a photo with a caption survives the round trip`() {
        val frame = ChatWire.Photo(anId, "This is the one I meant.")
        assertEquals(frame, ChatCodec.decode(ChatCodec.encode(frame)))
    }

    @Test
    fun `a photo with no caption survives the round trip`() {
        // 007 allows a media row with no body, so a photo sent with no words has to be
        // representable here too. If it were not, the same message would be legal on
        // the REST path and impossible on the data channel.
        val frame = ChatWire.Photo(anId)
        assertEquals(frame, ChatCodec.decode(ChatCodec.encode(frame)))
    }

    @Test
    fun `a caption keeps its newlines, because the id cannot contain one`() {
        // This is why the separator is a newline and why nothing is escaped: the id is
        // a uuid, so the FIRST newline always ends it and everything after is the
        // caption exactly as typed. An escaping scheme here could corrupt what someone
        // wrote under a photo, which is the same class of bug the whole format avoids.
        val frame = ChatWire.Photo(anId, "Top line\nbottom line\n\nand another")
        assertEquals(frame, ChatCodec.decode(ChatCodec.encode(frame)))
    }

    @Test
    fun `a photo frame is never mistaken for something someone said`() {
        val decoded = ChatCodec.decode(ChatCodec.encode(ChatWire.Photo(anId, "hi")))
        assertTrue("a photo decoded as a message", decoded !is ChatWire.Said)
    }

    @Test
    fun `a photo frame with no id at all is dropped`() {
        // An empty id references nothing. Rendering it would draw a bubble pointing at
        // a photo that does not exist, which is worse than dropping the frame.
        assertNull(ChatCodec.decode("p"))
        assertNull(ChatCodec.decode("p\ncaption with no id"))
    }

    // ── escalation frames ──────────────────────────────────────────────────────

    /**
     * The three frames that move a Quiet Mode call towards voice.
     *
     * Worth testing at this level because the SAFETY property depends on them being
     * distinguishable: an accept that decoded as a request, or a decline that decoded
     * as an accept, would move a microphone decision the wrong way. CallEscalation
     * guards which transitions are legal; this guards that the right one arrives.
     */
    @Test
    fun `each escalation frame survives the round trip`() {
        listOf(ChatWire.VoiceRequested, ChatWire.VoiceAccepted, ChatWire.VoiceDeclined)
            .forEach { frame ->
                assertEquals(frame, ChatCodec.decode(ChatCodec.encode(frame)))
            }
    }

    @Test
    fun `the three escalation frames do not encode to the same bytes`() {
        // Swept rather than compared pairwise, so a fourth frame added later is
        // covered. If two of these collided, one of them would decode as the other
        // and a decline could read as consent.
        val encoded = listOf(
            ChatWire.VoiceRequested,
            ChatWire.VoiceAccepted,
            ChatWire.VoiceDeclined,
        ).map { ChatCodec.encode(it) }
        assertEquals("escalation frames must be distinguishable: $encoded", 3, encoded.toSet().size)
    }

    @Test
    fun `an escalation frame is never mistaken for something someone said`() {
        // The failure this prevents: protocol bytes rendered into the transcript as a
        // message. A frame that decoded to Said would put "voice" in a bubble.
        listOf(ChatWire.VoiceRequested, ChatWire.VoiceAccepted, ChatWire.VoiceDeclined)
            .forEach { frame ->
                val decoded = ChatCodec.decode(ChatCodec.encode(frame))
                assertTrue("$frame decoded as a message", decoded !is ChatWire.Said)
            }
    }

    @Test
    fun `an unknown escalation payload is dropped rather than guessed`() {
        // Same rule as an unknown marker: a newer build may send something this one
        // has never heard of, and guessing which escalation it meant could open a
        // microphone. Null is the only safe reading.
        assertNull(ChatCodec.decode("v"))
        assertNull(ChatCodec.decode("vq"))
        assertNull(ChatCodec.decode("vaccept"))
    }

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
