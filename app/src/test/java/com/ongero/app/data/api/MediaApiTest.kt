package com.ongero.app.data.api

import java.io.File
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/**
 * The photo client, against a real HTTP server and a real file.
 *
 * Two things here are easy to get wrong in ways that hurt a person rather than a test:
 *
 *  - TREATING A SERVER FAULT AS A BAD PHOTO. The server's own controller refuses to
 *    report a database error as bad_media, because "that would make a client drop the
 *    photo and tell the person to take another one". The client has to honour the same
 *    distinction or the server's care is wasted.
 *  - TRUSTING OUR OWN IDEA OF THE FILE. The server returns the SNIFFED type and the
 *    size AFTER metadata was stripped. Keeping the local values would label the photo
 *    wrongly and overstate what we hold.
 */
class MediaApiTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private lateinit var server: MockWebServer
    private lateinit var media: MediaApi
    private val CONV = "11111111-1111-4111-8111-111111111111"

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val base = server.url("/api/v1").toString()
        val store = InMemoryTokenStore(
            deviceId = "device-under-test",
            accessToken = "tok-live",
            expiresAtMillis = Long.MAX_VALUE,
        )
        media = MediaApi(
            baseUrl = base,
            session = SessionManager(ApiClient(baseUrl = base), store),
        )
    }

    @After
    fun tearDown() = server.shutdown()

    /** A file with recognisable contents and a deliberately misleading extension. */
    private fun photo(bytes: Int = 64, name: String = "holiday.png"): File =
        tmp.newFile(name).apply { writeBytes(ByteArray(bytes) { 0x41 }) }

    // ------------------------------------------- the server's answer, not ours

    @Test
    fun `the stored type and size come from the server, not from the file`() = runTest {
        // The file is called .png and we sent 64 bytes. The server says it was really a
        // JPEG and that 48 bytes survived the metadata strip. Both of the server's
        // answers must win: the difference IS the GPS and the camera model being gone.
        server.enqueue(
            MockResponse().setResponseCode(201).setBody(
                """{"mediaId":"m-1","contentType":"image/jpeg","byteSize":48,
                   "purgeAt":"2027-01-06T00:00:00.000Z"}""",
            ),
        )

        val outcome = media.upload(CONV, photo(bytes = 64, name = "holiday.png"))
        assertTrue("expected Stored, got $outcome", outcome is UploadOutcome.Stored)
        val stored = (outcome as UploadOutcome.Stored).media
        assertEquals("image/jpeg", stored.contentType)
        assertEquals(48L, stored.byteSize)
        assertEquals("2027-01-06T00:00:00.000Z", stored.purgeAt)
    }

    @Test
    fun `it posts the raw bytes to the conversation's media path with the bearer`() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(201)
                .setBody("""{"mediaId":"m-1","contentType":"image/png","byteSize":64}"""),
        )

        media.upload(CONV, photo(bytes = 64))

        val request = server.takeRequest()
        assertEquals("POST", request.method)
        // The whole path: REST_API_URL already ends in /api/v1, so the thing worth
        // catching is a repeated prefix or a missing conversation segment.
        assertEquals("/api/v1/conversations/$CONV/media", request.path)
        assertEquals("Bearer tok-live", request.getHeader("Authorization"))
        assertEquals(64L, request.bodySize)
    }

    // ------------------------------- a refusal and a fault are different things

    @Test
    fun `a 415 is a refusal - the same bytes will never work`() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(415)
                .setBody("""{"verdict":"bad_media","message":"That file is not a photo we can send."}"""),
        )

        val outcome = media.upload(CONV, photo())
        assertTrue("expected Refused, got $outcome", outcome is UploadOutcome.Refused)
        assertEquals("That file is not a photo we can send.", (outcome as UploadOutcome.Refused).message)
    }

    @Test
    fun `a 413 is a refusal, not a retry`() = runTest {
        server.enqueue(MockResponse().setResponseCode(413).setBody("""{"verdict":"bad_media"}"""))
        assertTrue(media.upload(CONV, photo()) is UploadOutcome.Refused)
    }

    @Test
    fun `a 500 is NOT a bad photo`() = runTest {
        // The single most important distinction in this file. The server deliberately
        // does not call a database error bad_media; if the client collapsed the two,
        // the person would be told their photo is unusable and would take another one
        // of a moment that has passed.
        server.enqueue(MockResponse().setResponseCode(500).setBody("""{"message":"boom"}"""))

        val outcome = media.upload(CONV, photo())
        assertTrue("a server fault was reported as a bad photo: $outcome", outcome is UploadOutcome.Failed)
        assertTrue((outcome as UploadOutcome.Failed).retryable)
    }

    @Test
    fun `no connection is a retryable failure, not a refusal`() = runTest {
        server.shutdown()
        val outcome = media.upload(CONV, photo())
        assertTrue(outcome is UploadOutcome.Failed)
        assertTrue((outcome as UploadOutcome.Failed).retryable)
    }

    // --------------------------------------------------- the local size check

    @Test
    fun `an oversized file is refused without spending the person's data`() = runTest {
        val big = tmp.newFile("big.jpg").apply {
            writeBytes(ByteArray((MediaApi.MAX_UPLOAD_BYTES + 1).toInt()))
        }

        val outcome = media.upload(CONV, big)
        assertTrue(outcome is UploadOutcome.Refused)
        // And nothing went on the wire. The server's ceiling is the one that counts,
        // but uploading five megabytes over a mobile connection only to be told 413
        // costs data the person paid for.
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `an empty file is refused locally`() = runTest {
        val empty = tmp.newFile("empty.jpg")
        assertTrue(media.upload(CONV, empty) is UploadOutcome.Refused)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `a file that has vanished is a failure, not a refusal`() = runTest {
        // The gallery entry went away between picking and sending. That is not a
        // statement about the photo's acceptability, and must not be retried blindly.
        val gone = tmp.newFile("gone.jpg").apply { writeBytes(ByteArray(10)); delete() }
        val outcome = media.upload(CONV, gone)
        assertTrue(outcome is UploadOutcome.Failed)
        assertFalse((outcome as UploadOutcome.Failed).retryable)
        assertEquals(0, server.requestCount)
    }

    // --------------------------------------------------------- unreadable 201

    @Test
    fun `a 201 with no mediaId is not a success`() = runTest {
        // Without a mediaId there is nothing to attach to a message. Reporting success
        // would leave a bubble pointing at nothing.
        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"contentType":"image/png"}"""))

        val outcome = media.upload(CONV, photo())
        assertTrue("a reply with no mediaId was treated as stored: $outcome", outcome is UploadOutcome.Failed)
    }

    @Test
    fun `the fetch url names the conversation and the media`() {
        assertEquals(
            server.url("/api/v1").toString().trimEnd('/') + "/conversations/$CONV/media/m-9",
            media.urlFor(CONV, "m-9"),
        )
    }
}
