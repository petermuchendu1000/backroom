package com.ongero.app.data.network

import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * WebSocket connection state
 */
enum class ConnectionState {
    DISCONNECTED,
    CONNECTING,
    CONNECTED,
    RECONNECTING
}

/**
 * Incoming message from signaling server
 */
sealed class SignalingMessage {
    data class Connected(val clientId: String) : SignalingMessage()
    data class Pong(val timestamp: Long) : SignalingMessage()
    data class AvailabilityConfirmed(val available: Boolean) : SignalingMessage()
    data class ShareSubmitted(val shareId: String, val status: String) : SignalingMessage()
    data class ShareExpired(val shareId: String, val reason: String) : SignalingMessage()
    data class ShareCancelled(val shareId: String) : SignalingMessage()
    data class IncomingPreview(
        val shareId: String,
        val topic: String,
        val tone: String,
        val previewText: String,
        val durationMinutes: Int,
        val countdownSeconds: Int,
        /** [CallMode.VOICE] or [CallMode.TEXT] — what the listener is agreeing to. */
        val mode: CallMode
    ) : SignalingMessage()
    data class MatchMade(
        val callId: String,
        val role: String,
        val topic: String?,
        val intent: String?,
        val durationMinutes: Int,
        /** Decides whether this phone opens a microphone or a keyboard. */
        val mode: CallMode,
        val turnServers: List<TurnServer>
    ) : SignalingMessage()
    data class WebRtcOffer(val callId: String, val sdp: String) : SignalingMessage()
    data class WebRtcAnswer(val callId: String, val sdp: String) : SignalingMessage()
    data class IceCandidate(val callId: String, val candidate: String, val sdpMid: String?, val sdpMLineIndex: Int?) : SignalingMessage()
    data class CallEnded(val callId: String, val reason: String) : SignalingMessage()
    data class RemoteMuteState(val callId: String, val muted: Boolean) : SignalingMessage()
    data class Error(val message: String) : SignalingMessage()
}

data class TurnServer(
    val urls: List<String>,
    val username: String?,
    val credential: String?
)

/**
 * How the two people in a call reach each other.
 *
 * [TEXT] is Quiet Mode: no microphone is opened at either end and the words travel
 * over a data channel directly between the phones. The wire values must match
 * models.CallMode in the signalling server exactly — they are compared as strings
 * on both sides of the socket.
 */
enum class CallMode(val wire: String) {
    VOICE("voice"),
    TEXT("text");

    /**
     * What the listener is told when this share arrives.
     *
     * One definition, because this sentence was written in four places across two
     * languages and three of them never learned about text mode: the lock-screen
     * push built by OngeroMessagingService, the one built by ListenerService, and
     * the in-app dialog. The server sends `mode` in the FCM data payload precisely
     * so the phone can get this right, and the phone was dropping it and titling a
     * chat request "Someone wants to talk".
     *
     * "wants", not "needs", in both: the app cannot know what someone needs, and
     * telling a listener that it does puts a thumb on the scale of their decision.
     */
    val incomingTitle: String
        get() = when (this) {
            VOICE -> "Someone wants to talk"
            TEXT -> "Someone wants to chat"
        }

    companion object {
        /**
         * Reads a mode off the wire, defaulting to [VOICE].
         *
         * Defaulting the UNRECOGNISED to voice is right: a server that predates
         * Quiet Mode sends no mode, and those are voice calls. The server applies
         * the matching rule in the other direction — see NormalizeCallMode — and
         * keeps a text share away from a client that cannot hold one, so a genuine
         * text call is never quietly downgraded into an open microphone.
         */
        fun fromWire(raw: String?): CallMode =
            entries.firstOrNull { it.wire == raw } ?: VOICE
    }
}

/**
 * WebSocket Signaling Client
 *
 * Connects to the signaling server and handles real-time messaging
 * for call matching and WebRTC signaling.
 */
class SignalingClient {

    private val TAG = "SignalingClient"
    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private var webSocket: WebSocket? = null
    private var clientId: String? = null

    private val _connectionState = MutableStateFlow(ConnectionState.DISCONNECTED)
    val connectionState: StateFlow<ConnectionState> = _connectionState.asStateFlow()

    private val _messages = MutableSharedFlow<SignalingMessage>()
    val messages: SharedFlow<SignalingMessage> = _messages.asSharedFlow()

    private val client = OkHttpClient.Builder()
        .connectTimeout(NetworkConfig.WS_CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .readTimeout(NetworkConfig.WS_READ_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .writeTimeout(NetworkConfig.WS_READ_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .pingInterval(30, TimeUnit.SECONDS)
        .build()

    private var reconnectAttempts = 0
    // Never give up reconnecting - essential for maintaining connection when server restarts
    private val maxReconnectAttempts = Int.MAX_VALUE
    // Max delay between reconnect attempts (30 seconds)
    private val maxReconnectDelayMs = 30_000L

    /**
     * Supplies the bearer token for the handshake.
     *
     * The signalling server refuses the upgrade with 401 before a socket exists
     * (websocket.go: no token presented), so there is nothing to retry after the
     * fact — the credential has to be in hand before the request is built.
     *
     * The Boolean asks for a token that is definitely not the one just rejected.
     * Set by CallManager.initialize(); null until then, and a connection attempted
     * without it is abandoned rather than sent to be refused.
     */
    var tokenProvider: (suspend (forceRefresh: Boolean) -> String?)? = null

    /** Set when the server rejects our credential, cleared once a new one is used. */
    private var tokenWasRejected = false

    /**
     * Connect to the signaling server
     */
    fun connect() {
        Log.d(TAG, "═══════════════════════════════════════════════════")
        Log.d(TAG, "🔌 connect() CALLED")
        Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
        Log.d(TAG, "   Current state: ${_connectionState.value}")
        Log.d(TAG, "   reconnectAttempts: $reconnectAttempts")

        if (_connectionState.value == ConnectionState.CONNECTING ||
            _connectionState.value == ConnectionState.CONNECTED) {
            Log.d(TAG, "   ⚠️ Already connecting or connected - returning early")
            Log.d(TAG, "═══════════════════════════════════════════════════")
            return
        }

        // Reset reconnect attempts when explicitly connecting
        reconnectAttempts = 0
        Log.d(TAG, "   ✓ Reset reconnectAttempts to 0")

        _connectionState.value = ConnectionState.CONNECTING
        scope.launch { openSocket() }
    }

    /**
     * Build and send the handshake, with the token on it.
     *
     * Separate from [connect] because reconnection must come through here and NOT
     * through connect(), which resets reconnectAttempts. Routing retries back through
     * connect() zeroed the counter on every attempt, so the exponential backoff never
     * grew past its first step and the app retried once a second, forever, against a
     * server that was refusing every one of them.
     */
    private suspend fun openSocket() {
        val provider = tokenProvider
        if (provider == null) {
            Log.e(TAG, "No token provider set — CallManager.initialize() must run first")
            _connectionState.value = ConnectionState.DISCONNECTED
            return
        }

        val token = provider(tokenWasRejected)
        tokenWasRejected = false
        if (token.isNullOrBlank()) {
            // Authentication failed, probably because we are offline. Sending the
            // handshake anyway would just collect a 401 and look like a server fault.
            Log.w(TAG, "No token available; not attempting the handshake")
            _connectionState.value = ConnectionState.DISCONNECTED
            attemptReconnect()
            return
        }

        val url = NetworkConfig.WS_SIGNALING_URL
        Log.d(TAG, "   🌐 URL: $url")

        // The header, not a ?token= query parameter. Both are accepted by the server
        // (websocket.go reads the query first, then this header), but a URL is the
        // thing that ends up in proxy logs and crash reports.
        val request = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $token")
            .build()

        Log.d(TAG, "   Creating WebSocket connection...")
        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                Log.d(TAG, "═══════════════════════════════════════════════════")
                Log.d(TAG, "✅ WebSocket onOpen")
                Log.d(TAG, "   Response code: ${response.code}")
                Log.d(TAG, "   Response message: ${response.message}")
                Log.d(TAG, "═══════════════════════════════════════════════════")
                _connectionState.value = ConnectionState.CONNECTED
                reconnectAttempts = 0
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                Log.d(TAG, "📨 onMessage: ${text.take(200)}${if (text.length > 200) "..." else ""}")
                handleMessage(text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                Log.d(TAG, "📤 WebSocket onClosing: code=$code, reason=$reason")
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                Log.d(TAG, "❌ WebSocket onClosed: code=$code, reason=$reason")
                _connectionState.value = ConnectionState.DISCONNECTED
                attemptReconnect()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.e(TAG, "═══════════════════════════════════════════════════")
                Log.e(TAG, "❌ WebSocket onFailure")
                Log.e(TAG, "   Error: ${t.message}")
                Log.e(TAG, "   Response: ${response?.code} ${response?.message}")
                Log.e(TAG, "═══════════════════════════════════════════════════", t)
                // 401 means the credential was refused, not that the network failed.
                // Reconnecting with the same token would be refused identically, so
                // the next attempt asks for a fresh one.
                if (response?.code == 401) {
                    Log.w(TAG, "   Token rejected — will re-authenticate before retrying")
                    tokenWasRejected = true
                }
                _connectionState.value = ConnectionState.DISCONNECTED
                attemptReconnect()
            }
        })
        Log.d(TAG, "   ✓ WebSocket connection initiated")
        Log.d(TAG, "═══════════════════════════════════════════════════")
    }

    /**
     * Disconnect from the signaling server (can reconnect later)
     */
    fun disconnect() {
        Log.d(TAG, "🔌 disconnect() called")
        Log.d(TAG, "   Closing WebSocket...")
        webSocket?.close(1000, "Client disconnect")
        webSocket = null
        _connectionState.value = ConnectionState.DISCONNECTED
        reconnectAttempts = maxReconnectAttempts // Prevent auto-reconnect
        Log.d(TAG, "   ✓ Disconnected")
    }

    /**
     * Permanently destroy the client (cancels all coroutines)
     * Call this only when the app is terminating
     */
    fun destroy() {
        disconnect()
        scope.cancel()
    }

    /**
     * Register user with the server
     */
    fun register(userId: String, role: String) {
        send("register", mapOf(
            "userId" to userId,
            "role" to role
        ))
    }

    /**
     * Set listener availability
     */
    fun setAvailability(available: Boolean, topics: List<String> = emptyList(), maxDuration: Int = 15) {
        send("availability", mapOf(
            "available" to available,
            "topics" to topics,
            "maxDuration" to maxDuration,
            // What this build can actually hold. The server keeps text shares away
            // from clients that do not say "text" here, which is how every copy of
            // the app released before Quiet Mode stays out of text matches — they
            // would otherwise accept, open a microphone, and sit in silence
            // opposite someone typing.
            "modes" to CallMode.entries.map { it.wire }
        ))
    }

    /**
     * Submit a share request (sharer looking for listener)
     */
    fun submitShareRequest(topic: String, tone: String, intent: String, duration: Int, mode: CallMode) {
        send("shareRequest", mapOf(
            "topic" to topic,
            "tone" to tone,
            "intent" to intent,
            "duration" to duration,
            "mode" to mode.wire
        ))
    }

    /**
     * Cancel pending share request
     */
    fun cancelShare() {
        send("cancelShare", emptyMap())
    }

    /**
     * Accept an incoming preview (listener accepts call)
     */
    fun acceptPreview(shareId: String) {
        send("previewAccept", mapOf("shareId" to shareId))
    }

    /**
     * Decline an incoming preview
     */
    fun declinePreview(shareId: String) {
        send("previewDecline", mapOf("shareId" to shareId))
    }

    /**
     * Send WebRTC offer
     */
    fun sendOffer(callId: String, sdp: String) {
        send("webrtc/offer", mapOf(
            "callId" to callId,
            "sdp" to sdp
        ))
    }

    /**
     * Send WebRTC answer
     */
    fun sendAnswer(callId: String, sdp: String) {
        send("webrtc/answer", mapOf(
            "callId" to callId,
            "sdp" to sdp
        ))
    }

    /**
     * Send ICE candidate
     */
    fun sendIceCandidate(callId: String, candidate: String, sdpMid: String?, sdpMLineIndex: Int?) {
        send("ice", mapOf(
            "callId" to callId,
            "candidate" to candidate,
            "sdpMid" to (sdpMid ?: ""),
            "sdpMLineIndex" to (sdpMLineIndex ?: 0)
        ))
    }

    /**
     * End call
     */
    fun endCall(callId: String) {
        send("endCall", mapOf("callId" to callId))
    }

    /**
     * Submit a report about a call/user
     */
    fun submitReport(callId: String, reason: String, details: String, blockUser: Boolean) {
        Log.d(TAG, "📝 Submitting report for call $callId: reason=$reason, blockUser=$blockUser")
        send("report", mapOf(
            "callId" to callId,
            "reason" to reason,
            "details" to details,
            "blockUser" to blockUser
        ))
    }

    /**
     * Block a user
     */
    fun blockUser(userId: String) {
        Log.d(TAG, "🚫 Blocking user: $userId")
        send("blockUser", mapOf("userId" to userId))
    }

    /**
     * Send mute state to remote party
     */
    fun sendMuteState(callId: String, isMuted: Boolean) {
        send("muteState", mapOf(
            "callId" to callId,
            "muted" to isMuted
        ))
    }

    /**
     * Update FCM token for push notifications
     */
    fun updateFcmToken(token: String) {
        Log.d(TAG, "🔑 Updating FCM token: ${token.take(20)}...")
        send("fcmToken", mapOf("token" to token))
    }

    /**
     * Send ping to keep connection alive
     */
    fun ping() {
        send("ping", emptyMap())
    }

    // ============================================
    // PRIVATE METHODS
    // ============================================

    private fun send(type: String, payload: Map<String, Any>) {
        Log.d(TAG, "═══════════════════════════════════════════════════")
        Log.d(TAG, "📤 send() CALLED")
        Log.d(TAG, "   type: $type")
        Log.d(TAG, "   payload: $payload")
        Log.d(TAG, "   connectionState: ${_connectionState.value}")

        val json = JSONObject().apply {
            put("type", type)
            put("payload", JSONObject(payload))
        }
        val message = json.toString()
        Log.d(TAG, "   message: ${message.take(200)}${if (message.length > 200) "..." else ""}")

        val ws = webSocket
        if (ws == null) {
            Log.w(TAG, "   ⚠️ Cannot send '$type' - WebSocket is null")
            Log.d(TAG, "═══════════════════════════════════════════════════")
            return
        }

        val success = ws.send(message)
        if (success) {
            Log.d(TAG, "   ✅ Message sent successfully")
        } else {
            Log.w(TAG, "   ⚠️ Failed to send - WebSocket send returned false")
        }
        Log.d(TAG, "═══════════════════════════════════════════════════")
    }

    private fun handleMessage(text: String) {
        scope.launch {
            try {
                val json = JSONObject(text)
                val type = json.getString("type")
                val payload = json.optJSONObject("payload") ?: JSONObject()

                val message = when (type) {
                    "connected" -> SignalingMessage.Connected(
                        clientId = payload.getString("clientId").also { clientId = it }
                    )
                    "pong" -> SignalingMessage.Pong(
                        timestamp = payload.getLong("timestamp")
                    )
                    "availabilityConfirmed" -> SignalingMessage.AvailabilityConfirmed(
                        available = payload.getBoolean("available")
                    )
                    "shareSubmitted", "shareQueued" -> SignalingMessage.ShareSubmitted(
                        shareId = payload.getString("shareId"),
                        status = payload.getString("status")
                    )
                    "shareExpired" -> SignalingMessage.ShareExpired(
                        shareId = payload.getString("shareId"),
                        reason = payload.optString("reason", "timeout")
                    )
                    "shareCancelled" -> SignalingMessage.ShareCancelled(
                        shareId = payload.optString("shareId", "")
                    )
                    "incomingPreview" -> SignalingMessage.IncomingPreview(
                        shareId = payload.getString("shareId"),
                        topic = payload.getString("topic"),
                        tone = payload.getString("tone"),
                        previewText = payload.getString("previewText"),
                        durationMinutes = payload.getInt("durationMinutes"),
                        countdownSeconds = payload.getInt("countdownSeconds"),
                        // optString, not getString: a server that predates Quiet
                        // Mode sends no mode, and getString would throw and drop
                        // the whole preview — the listener would simply never see
                        // that someone wanted to talk.
                        mode = CallMode.fromWire(payload.optString("mode"))
                    )
                    "matchMade" -> {
                        val turnServersJson = payload.optJSONArray("turnServers")
                        val turnServers = mutableListOf<TurnServer>()
                        if (turnServersJson != null) {
                            for (i in 0 until turnServersJson.length()) {
                                val ts = turnServersJson.getJSONObject(i)
                                val urlsArray = ts.getJSONArray("urls")
                                val urls = (0 until urlsArray.length()).map { urlsArray.getString(it) }
                                turnServers.add(TurnServer(
                                    urls = urls,
                                    username = ts.optString("username"),
                                    credential = ts.optString("credential")
                                ))
                            }
                        }
                        SignalingMessage.MatchMade(
                            callId = payload.getString("callId"),
                            role = payload.getString("role"),
                            topic = payload.optString("topic"),
                            intent = payload.optString("intent"),
                            durationMinutes = payload.optInt("durationMinutes", 10),
                            mode = CallMode.fromWire(payload.optString("mode")),
                            turnServers = turnServers
                        )
                    }
                    "webrtc/offer" -> SignalingMessage.WebRtcOffer(
                        callId = payload.getString("callId"),
                        sdp = payload.getString("sdp")
                    )
                    "webrtc/answer" -> SignalingMessage.WebRtcAnswer(
                        callId = payload.getString("callId"),
                        sdp = payload.getString("sdp")
                    )
                    "ice" -> SignalingMessage.IceCandidate(
                        callId = payload.getString("callId"),
                        candidate = payload.getString("candidate"),
                        sdpMid = payload.optString("sdpMid"),
                        sdpMLineIndex = payload.optInt("sdpMLineIndex")
                    )
                    "callEnded" -> SignalingMessage.CallEnded(
                        callId = payload.getString("callId"),
                        reason = payload.optString("reason", "ended")
                    )
                    "remoteMuteState" -> SignalingMessage.RemoteMuteState(
                        callId = payload.getString("callId"),
                        muted = payload.getBoolean("muted")
                    )
                    "error" -> SignalingMessage.Error(
                        message = payload.optString("message", "Unknown error")
                    )
                    else -> {
                        Log.w(TAG, "Unknown message type: $type")
                        null
                    }
                }

                message?.let { _messages.emit(it) }
            } catch (e: Exception) {
                Log.e(TAG, "Error parsing message: ${e.message}", e)
            }
        }
    }

    private fun attemptReconnect() {
        if (reconnectAttempts >= maxReconnectAttempts) {
            Log.w(TAG, "Max reconnect attempts reached")
            return
        }

        reconnectAttempts++
        _connectionState.value = ConnectionState.RECONNECTING

        scope.launch {
            // Exponential backoff: 1s, 2s, 4s, 8s, 16s, then cap at maxReconnectDelayMs (30s)
            val delayMs = (1000L * (1 shl (reconnectAttempts - 1).coerceAtMost(4))).coerceAtMost(maxReconnectDelayMs)
            Log.d(TAG, "Reconnecting in ${delayMs}ms (attempt $reconnectAttempts)")
            delay(delayMs)
            openSocket()
        }
    }
}

