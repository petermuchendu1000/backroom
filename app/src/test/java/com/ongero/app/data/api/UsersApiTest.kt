package com.ongero.app.data.api

import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * Delete Account, on the wire.
 *
 * This exists because the step it covers was UNREACHABLE. ApiClient carried `get` and
 * `post` and nothing else, so `DELETE /users/me` could not be issued at all: the server
 * route had been there the whole time, the migrations had just been repaired to let the
 * row actually go, and the app had no verb to ask with. AccountWipe reported the step as
 * retryably failed forever, which was honest — it never claimed a deletion that had not
 * happened — but it meant no account could be deleted from the app.
 *
 * MockWebServer rather than a mocked ApiClient, for the same reason PaymentsApiTest
 * gives: the things that break here are on the wire — a verb that is not DELETE, a path
 * off by a segment, a bearer that is not attached. A mocked client agrees with whatever
 * this code believes and proves none of it.
 */
class UsersApiTest {

    private lateinit var server: MockWebServer
    private lateinit var users: UsersApi
    private lateinit var store: InMemoryTokenStore

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val api = ApiClient(baseUrl = server.url("/api/v1").toString())
        // A token that is already valid, so the delete is the FIRST request on the
        // wire and `takeRequest()` returns it rather than an authentication call.
        store = InMemoryTokenStore(
            deviceId = "device-under-test",
            accessToken = "tok-live",
            expiresAtMillis = Long.MAX_VALUE,
        )
        users = UsersApi(api, SessionManager(api, store))
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun ok(body: String = """{"deleted":true}""") =
        MockResponse().setResponseCode(200).setBody(body)

    // ---------------------------------------------------------------- the wire

    @Test
    fun `it sends DELETE to users me, with the bearer and no body`() = runTest {
        server.enqueue(ok())

        val result = users.deleteAccount()
        assertTrue("expected Ok, got $result", result is ApiResult.Ok)

        val request = server.takeRequest()
        // The verb, because `get` would reach the same path and 404 — or, worse,
        // reach some future GET route and report success for a deletion that never
        // happened.
        assertEquals("DELETE", request.method)
        // The whole path. REST_API_URL already ends in /api/v1, so UsersApi must NOT
        // repeat the prefix; asserting the full string is what catches /api/v1/api/v1.
        assertEquals("/api/v1/users/me", request.path)
        assertEquals("Bearer tok-live", request.getHeader("Authorization"))
        // No body at all. The server reads the id from the bearer
        // (users.controller.ts @Delete('me') -> req.user.id), so there is no shape of
        // this request that names a victim. If a body ever appears here, someone has
        // started sending an id and the request has become spoofable.
        assertEquals(0L, request.bodySize)
    }

    // ------------------------------------------- the body is NOT the answer

    @Test
    fun `a 200 with an empty body is still a deletion`() = runTest {
        // The reason ApiClient.delete does not parse. A 200 means the row is gone. If
        // this were routed through the JSON path, an empty body would come back as
        // MALFORMED and the person would be told their account may still exist after
        // the server had already destroyed it — the single worst sentence this screen
        // could produce, because it is both false and unactionable.
        server.enqueue(MockResponse().setResponseCode(200).setBody(""))

        assertTrue(users.deleteAccount() is ApiResult.Ok)
    }

    @Test
    fun `a 200 whose body is not JSON at all is still a deletion`() = runTest {
        server.enqueue(MockResponse().setResponseCode(200).setBody("<html>proxy says hi</html>"))

        assertTrue(users.deleteAccount() is ApiResult.Ok)
    }

    @Test
    fun `a 204 with no content is a deletion`() = runTest {
        // Nest returns 200 today. A later @HttpCode(204), or a gateway normalising the
        // response, must not read as a failure.
        server.enqueue(MockResponse().setResponseCode(204))

        assertTrue(users.deleteAccount() is ApiResult.Ok)
    }

    // ------------------------------------------------- the retry decision

    @Test
    fun `a server error is retryable, so the credential is kept`() = runTest {
        server.enqueue(MockResponse().setResponseCode(500).setBody("""{"message":"boom"}"""))

        val step = users.deleteAccountStep()
        assertTrue("expected Failed, got $step", step is StepResult.Failed)
        // Retryable is load-bearing: AccountWipe stops the local wipe on a retryable
        // server failure, so the token that the retry needs survives. Flip this to
        // false and the device wipes its own credential, after which no device can
        // ever delete that row again.
        assertTrue((step as StepResult.Failed).retryable)
    }

    @Test
    fun `no connection is retryable`() = runTest {
        server.shutdown()

        val step = users.deleteAccountStep()
        assertTrue(step is StepResult.Failed)
        assertTrue((step as StepResult.Failed).retryable)
    }

    @Test
    fun `a refusal we cannot fix is NOT retryable`() = runTest {
        server.enqueue(MockResponse().setResponseCode(400).setBody("""{"message":"nope"}"""))

        val step = users.deleteAccountStep()
        assertTrue(step is StepResult.Failed)
        // Non-retryable is equally load-bearing in the other direction: mark this
        // retryable and the person is told "try again" forever against a refusal that
        // will be repeated identically, and their local data is never cleared either.
        assertFalse((step as StepResult.Failed).retryable)
    }

    @Test
    fun `a 401 is re-authenticated once and then given up on`() = runTest {
        server.enqueue(MockResponse().setResponseCode(401))
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"accessToken":"tok-2","expiresIn":"15m","user":{"id":"u-1"}}""",
            ),
        )
        server.enqueue(MockResponse().setResponseCode(401))

        val step = users.deleteAccountStep()

        // Three requests: the delete, the re-authentication, the second delete.
        // Asserting the count is what proves the retry happened — a SessionManager
        // that gave up immediately would also end in Failed and look identical here.
        assertEquals(3, server.requestCount)
        assertEquals("DELETE", server.takeRequest().method)
        assertEquals("/api/v1/auth/anonymous", server.takeRequest().path)
        val retry = server.takeRequest()
        assertEquals("DELETE", retry.method)
        assertEquals("Bearer tok-2", retry.getHeader("Authorization"))

        assertTrue(step is StepResult.Failed)
        assertFalse((step as StepResult.Failed).retryable)
    }

    // ------------------------------------------------ the message shown

    @Test
    fun `the failure carries the server's sentence, not a stack trace`() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(500)
                .setBody("""{"message":"Database unavailable"}"""),
        )

        val step = users.deleteAccountStep() as StepResult.Failed
        assertEquals("Database unavailable", step.message)
    }

    @Test
    fun `an error body that is not the shape we expect still yields a sentence`() = runTest {
        // describe() falls back rather than showing raw HTML. A gateway returning its
        // own error page is the ordinary case for a 502, and the person must not be
        // shown markup.
        server.enqueue(MockResponse().setResponseCode(502).setBody("<html>Bad Gateway</html>"))

        val step = users.deleteAccountStep() as StepResult.Failed
        assertFalse("raw markup reached the person: ${step.message}", step.message.contains("<"))
        assertTrue(step.retryable)
    }
}

// NOT TESTED, deliberately, and recorded here rather than left as a silent gap:
// whether a token could reach a user-visible message. ApiClient.describe returns the
// server's own `message` field verbatim, so a server that echoed the Authorization
// header into its error body would put the bearer on screen. Our Nest API does not do
// that — there is no handler that reads the header into a response — so writing a test
// for it would be asserting against a scenario with nothing behind it, and "fixing" it
// would mean redacting a value ApiClient does not always hold. If a proxy is ever put
// in front of this API, that assumption is the one to re-check.
