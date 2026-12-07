package com.ongero.app.data.api

import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * The conversations client, against a real HTTP server.
 *
 * The dangerous thing about this endpoint is not an error path — it is that a
 * REFUSAL ARRIVES AS HTTP 200. Six of the seven send verdicts come back with a
 * success status and the real answer in the body, so a client that trusts the
 * status line shows a SENT tick for a message the server threw away. Most of what
 * is below is about that one fact.
 *
 * Response bodies are copied from what conversations.service.ts actually returns:
 * camelCase, timestamps as ISO-8601 strings.
 */
class ConversationsApiTest {

    private lateinit var server: MockWebServer
    private lateinit var conversations: ConversationsApi

    private val CONV = "11111111-1111-4111-8111-111111111111"

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val api = ApiClient(baseUrl = server.url("/api/v1").toString())
        val store = InMemoryTokenStore(
            deviceId = "device-under-test",
            accessToken = "tok-live",
            expiresAtMillis = Long.MAX_VALUE,
        )
        conversations = ConversationsApi(api, SessionManager(api, store))
    }

    @After
    fun tearDown() = server.shutdown()

    private fun json(body: String, code: Int = 200) =
        MockResponse().setResponseCode(code).setBody(body)

    // ------------------------------------------- a 200 is not an acceptance

    @Test
    fun `out_of_order arrives as HTTP 200 and is NOT accepted`() = runTest {
        server.enqueue(json("""{"verdict":"out_of_order","serverSentN":7,"acceptedAt":null}"""))

        val outcome = (conversations.send(CONV, 12, "hello") as ApiResult.Ok).value

        // The single most important assertion in this file. 200 + refused.
        assertEquals(SendVerdict.OUT_OF_ORDER, outcome.verdict)
        assertFalse("a refused message was reported as accepted", outcome.accepted)
        // And the client is handed the number it needs to recover, rather than
        // guessing: a thread that reseeds from serverSentN cannot stay wedged.
        assertEquals(7L, outcome.serverSentN)
        assertTrue(outcome.worthRetrying)
    }

    @Test
    fun `closed and not_kept also arrive as 200, and neither is accepted`() = runTest {
        server.enqueue(json("""{"verdict":"closed","serverSentN":3,"acceptedAt":null}"""))
        server.enqueue(json("""{"verdict":"not_kept","serverSentN":0,"acceptedAt":null}"""))

        val closed = (conversations.send(CONV, 4, "hi") as ApiResult.Ok).value
        val notKept = (conversations.send(CONV, 1, "hi") as ApiResult.Ok).value

        assertEquals(SendVerdict.CLOSED, closed.verdict)
        assertEquals(SendVerdict.NOT_KEPT, notKept.verdict)
        assertFalse(closed.accepted)
        assertFalse(notKept.accepted)
        // Neither is worth resending: the thread is shut and consent is absent.
        // Telling someone to "tap and try again" here would be a lie with a button.
        assertFalse(closed.worthRetrying)
        assertFalse(notKept.worthRetrying)
    }

    @Test
    fun `bad_media is its own state, distinct from a transport failure`() = runTest {
        // D8: the refusal is VISIBLE — "Photo could not be sent". It is not "Not
        // sent": the server looked at the bytes and said no, so a blind retry of
        // the same file fails identically, and the copy must not promise otherwise.
        server.enqueue(json("""{"verdict":"bad_media","serverSentN":2,"acceptedAt":null}"""))

        val outcome = (conversations.send(CONV, 3, null, mediaId = "m-1") as ApiResult.Ok).value

        assertEquals(SendVerdict.BAD_MEDIA, outcome.verdict)
        assertFalse(outcome.accepted)
        assertFalse("a refused file must not invite the same bytes again", outcome.worthRetrying)
    }

    @Test
    fun `an unknown verdict from a newer server is never treated as success`() = runTest {
        // A phone older than the server is the ordinary case, not an exotic one.
        // Gson maps an unrecognised enum constant to null without complaining,
        // which is why the verdict is parsed from a string rather than declared as
        // a Gson enum: null here would flow into every `!= ACCEPTED` branch.
        server.enqueue(json("""{"verdict":"rate_limited","serverSentN":5,"acceptedAt":null}"""))

        val outcome = (conversations.send(CONV, 6, "hi") as ApiResult.Ok).value

        assertEquals(SendVerdict.UNKNOWN, outcome.verdict)
        assertFalse("an unrecognised verdict was treated as accepted", outcome.accepted)
        assertFalse(outcome.worthRetrying)
    }

    @Test
    fun `a missing verdict field is not an acceptance either`() = runTest {
        server.enqueue(json("""{"serverSentN":1}"""))

        val outcome = (conversations.send(CONV, 2, "hi") as ApiResult.Ok).value
        assertEquals(SendVerdict.UNKNOWN, outcome.verdict)
        assertFalse(outcome.accepted)
    }

    @Test
    fun `accepted is accepted, and already_accepted counts too`() = runTest {
        server.enqueue(json("""{"verdict":"accepted","serverSentN":4,"acceptedAt":"2026-12-07T14:00:00.000Z"}"""))
        server.enqueue(json("""{"verdict":"already_accepted","serverSentN":4,"acceptedAt":null}"""))

        val first = (conversations.send(CONV, 4, "hi") as ApiResult.Ok).value
        val retry = (conversations.send(CONV, 4, "hi") as ApiResult.Ok).value

        assertTrue(first.accepted)
        assertEquals("2026-12-07T14:00:00.000Z", first.acceptedAt)
        // A retry whose first attempt succeeded but whose response was lost. The
        // body IS on the server, so the bubble is SENT — but neither verdict says
        // anything about the RECIPIENT having it. That is acked_n, and it is not
        // in this response at all.
        assertTrue(retry.accepted)
        assertFalse(retry.worthRetrying)
    }

    @Test
    fun `a 403 becomes the not_a_member verdict, not a transport error`() = runTest {
        // The one verdict the server does not put in a 200 body. Mapping it back
        // keeps the caller's handling one shape instead of two.
        server.enqueue(json("""{"message":"Not a member of that conversation"}""", code = 403))

        val outcome = (conversations.send(CONV, 1, "hi") as ApiResult.Ok).value
        assertEquals(SendVerdict.NOT_A_MEMBER, outcome.verdict)
        assertFalse(outcome.accepted)
    }

    @Test
    fun `a real transport failure stays an error and is not a verdict`() = runTest {
        server.enqueue(MockResponse().setResponseCode(500).setBody("""{"message":"boom"}"""))

        val result = conversations.send(CONV, 1, "hi")
        // A 5xx is NOT a verdict. Turning it into one would mean the thread had
        // been judged when it had not, and the message must stay resendable.
        assertTrue("a 500 was turned into a verdict", result is ApiResult.Err)
        assertEquals(ApiFailure.SERVER, (result as ApiResult.Err).failure)
    }

    // ---------------------------------------------------------- the wire

    @Test
    fun `send posts to the right path with the bearer and the sequence number`() = runTest {
        server.enqueue(json("""{"verdict":"accepted","serverSentN":1,"acceptedAt":null}"""))

        conversations.send(CONV, 1, "hello", mediaId = null)

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/conversations/$CONV/messages", request.path)
        assertEquals("Bearer tok-live", request.getHeader("Authorization"))
        val body = request.body.readUtf8()
        assertTrue("n is missing from the body: $body", body.contains("\"n\":1"))
        assertTrue(body.contains("\"body\":\"hello\""))
        // No sender id anywhere: the server reads it from the bearer, so no shape
        // of this request can post as somebody else.
        assertFalse("the client sent a user id: $body", body.contains("userId"))
        assertFalse(body.contains("senderId"))
    }

    @Test
    fun `read and ack are different endpoints, because conflating them loses messages`() = runTest {
        server.enqueue(json("""{"ackedN":3,"bodiesReleased":3}"""))
        server.enqueue(json("""{"readN":3,"ackedN":3}"""))

        conversations.ack(CONV, 3)
        conversations.read(CONV, 3)

        assertEquals("/api/v1/conversations/$CONV/ack", server.takeRequest().path)
        // If opening a thread ever posts to /ack instead of /read, the server
        // releases bodies this device never stored and they are gone. That is the
        // F2 defect, and this is the client-side half of not reintroducing it.
        assertEquals("/api/v1/conversations/$CONV/read", server.takeRequest().path)
    }

    @Test
    fun `the list carries counters and a peer day, and no message text at all`() = runTest {
        server.enqueue(
            json(
                """[{"id":"$CONV","state":"kept","keptAt":"2026-12-01T00:00:00.000Z",
                   "keepDeadline":null,"closedAt":null,
                   "lastActivityAt":"2026-12-07T10:00:00.000Z","lastSenderId":"peer-1",
                   "lastHasMedia":true,"peerId":"peer-1","unread":4,"peerSentN":9,
                   "myAckedN":5,"mySentN":2,"peerLastActiveDay":"2026-12-07T00:00:00.000Z"}]""",
            ),
        )

        val rows = (conversations.list() as ApiResult.Ok).value
        assertEquals(1, rows.size)
        val row = rows[0]
        assertEquals("kept", row.state)
        assertEquals(4, row.unread)
        assertEquals(9L, row.peerSentN)
        assertEquals(true, row.lastHasMedia)
        // D4 at DAY granularity, never a timestamp.
        assertEquals("2026-12-07T00:00:00.000Z", row.peerLastActiveDay)
        // lastHasMedia is a boolean and there is no preview field, because the list
        // deliberately carries no plaintext: the bodies are destroyed on delivery
        // and the preview is rendered from the receiving phone's own archive.
        assertEquals("/api/v1/conversations", server.takeRequest().path)
    }

    @Test
    fun `a last-active day of null means someone has last seen off`() = runTest {
        // D4 is reciprocal: turning yours off hides theirs from you. A client that
        // rendered "last seen unknown" as "offline" would be inventing a fact.
        server.enqueue(
            json(
                """[{"id":"$CONV","state":"kept","keptAt":null,"keepDeadline":null,
                   "closedAt":null,"lastActivityAt":"2026-12-07T10:00:00.000Z",
                   "lastSenderId":null,"lastHasMedia":false,"peerId":"peer-1",
                   "unread":0,"peerSentN":0,"myAckedN":0,"mySentN":0,
                   "peerLastActiveDay":null}]""",
            ),
        )

        val row = (conversations.list() as ApiResult.Ok).value[0]
        assertNull(row.peerLastActiveDay)
    }

    @Test
    fun `pending returns the bodies the server is still holding`() = runTest {
        server.enqueue(
            json(
                """[{"conversationId":"$CONV","senderId":"peer-1","senderN":1,
                    "body":"are you there","mediaId":null,
                    "createdAt":"2026-12-07T10:00:00.000Z"}]""",
            ),
        )

        val pending = (conversations.pending() as ApiResult.Ok).value
        assertEquals(1, pending.size)
        assertEquals("are you there", pending[0].body)
        assertEquals(1L, pending[0].senderN)
        assertEquals("/api/v1/conversations/pending", server.takeRequest().path)
    }

    @Test
    fun `session-end is posted to the arming endpoint`() = runTest {
        server.enqueue(json("""{"keepDeadline":"2026-12-08T10:00:00.000Z"}"""))

        assertTrue(conversations.sessionEnd(CONV) is ApiResult.Ok)
        assertEquals("/api/v1/conversations/$CONV/session-end", server.takeRequest().path)
    }

    @Test
    fun `create does not repeat the api prefix`() = runTest {
        server.enqueue(json("""{"conversationId":"$CONV","created":true}"""))

        val made = (conversations.create("call-1", "loss") as ApiResult.Ok).value
        assertEquals(CONV, made.conversationId)
        // REST_API_URL already ends in /api/v1, so the thing worth catching is
        // /api/v1/api/v1 — which is why the whole path is asserted.
        assertEquals("/api/v1/conversations", server.takeRequest().path)
    }
}
