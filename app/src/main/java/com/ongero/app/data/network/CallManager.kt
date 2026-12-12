package com.ongero.app.data.network

import android.content.Context
import android.util.Log
import com.ongero.app.data.api.ApiClient
import com.ongero.app.data.api.ApiResult
import com.ongero.app.data.api.SessionManager
import com.ongero.app.data.api.SharedPrefsTokenStore
import com.ongero.app.data.chat.ChatCodec
import com.ongero.app.data.chat.ChatWire
import com.ongero.app.data.webrtc.WebRTCManager
import com.ongero.app.data.webrtc.WebRTCState
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.webrtc.IceCandidate
import org.webrtc.SessionDescription
import java.util.UUID

/**
 * One line of a Quiet Mode conversation.
 *
 * [delivered] is false when the data channel refused the frame. The UI shows that
 * line as unsent rather than as sent, because a message rendered in the transcript
 * that never left the phone is worse than no message: the person believes they have
 * said something they have not.
 */
data class ChatMessage(
    val id: Long,
    val text: String,
    val fromMe: Boolean,
    val atMillis: Long,
    val delivered: Boolean = true,
    /**
     * D8: this attachment CANNOT BE SENT AS IT IS, and sending it again unchanged will
     * not help.
     *
     * The main case is a server refusal — too large, not an image, malformed — and it
     * is the one D8 was written about. It also covers a file that has gone from the
     * phone between picking and sending, which is not the server's judgement but has
     * the same consequence for the person: there is nothing to retry.
     *
     * Deliberately NOT "the server said no", because the field is read by the UI to
     * decide whether to offer a tap target, and that decision turns on RETRYABILITY,
     * not on who refused. Distinct from `delivered = false`, which means the transport
     * did not carry it and tapping again is worth something.
     */
    val refusedReason: String? = null,
    /**
     * The server's id for a photo attached to this message, or null for words alone.
     *
     * NOT a url and NOT a file path. MediaApi.urlFor turns it into an authenticated
     * url, and that needs a conversation id and a bearer token which a message does not
     * carry and should not: a bubble that held a url would hold a credential-shaped
     * thing in a list that gets logged, copied and passed to previews.
     */
    val mediaId: String? = null,
) {
    init {
        // The fourth state is meaningless and this is where it stops being
        // representable: a message cannot both have arrived and have been refused.
        // Two independent booleans would have allowed it, and the UI would have had
        // to pick a winner silently.
        require(!(delivered && refusedReason != null)) {
            "a delivered message cannot also carry a refusal: $refusedReason"
        }

        // Mirrors the CHECK in 007_chat_threads.sql: a row must carry a non-empty body
        // or a media id. An empty message is not a message — it renders as a blank
        // bubble nobody can delete — and the server would refuse it anyway, so refusing
        // here turns a round trip into a crash at the point the mistake was made.
        require(text.isNotBlank() || mediaId != null) {
            "a message must carry words or a photo, and this carries neither"
        }
    }

    /** The three states the UI actually draws. */
    val delivery: Delivery
        get() = when {
            refusedReason != null -> Delivery.REFUSED
            delivered -> Delivery.SENT
            else -> Delivery.NOT_SENT
        }
}

/** What happened to a message, as one value rather than a pair of flags. */
enum class Delivery {
    /** On the wire and acknowledged. */
    SENT,

    /** The transport did not carry it. Tapping again is worth something. */
    NOT_SENT,

    /**
     * D8. The server looked at the bytes and said no. Tapping again is NOT worth
     * anything, and offering a retry here would be a lie with a button on it.
     */
    REFUSED,
}

/**
 * Call Manager - Singleton that manages the signaling client and call state
 * across the entire app lifecycle.
 */
object CallManager {

    private const val TAG = "CallManager"

    // Exception handler to catch and log any uncaught exceptions in coroutines
    private val exceptionHandler = CoroutineExceptionHandler { _, throwable ->
        Log.e(TAG, "❌ Uncaught exception in CallManager coroutine: ${throwable.message}", throwable)
    }

    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob() + exceptionHandler)

    private var _signalingClient: SignalingClient? = null
    private val signalingClientLock = Any()
    val signalingClient: SignalingClient
        get() {
            synchronized(signalingClientLock) {
                if (_signalingClient == null) {
                    _signalingClient = SignalingClient()
                }
                return _signalingClient!!
            }
        }

    // WebRTC Manager
    private var _webRTCManager: WebRTCManager? = null
    val webRTCManager: WebRTCManager?
        get() = _webRTCManager

    // Track if WebRTC initialization is in progress to prevent duplicates
    private var isWebRTCInitializing = false
    private var lastInitializedCallId: String? = null

    // Job to track WebRTC-related coroutines so they can be cancelled when call ends
    private var webRTCJob: kotlinx.coroutines.Job? = null

    // Track if auto-registration has happened to prevent duplicates
    private var hasAutoRegistered = false

    // Track if FCM token has been registered to prevent duplicates
    private var hasFcmTokenRegistered = false

    // Track if CallManager has been initialized to prevent duplicate coroutine launches
    private var isInitialized = false

    // Application context
    private var appContext: Context? = null

    // User ID - set by initialize().
    //
    // This is the SERVER's users.id once we have authenticated, not a value the app
    // invents. The signalling server takes identity from the JWT subject and ignores
    // the userId in our register payload entirely (hub.go: handleRegister reads only
    // `role`), so a locally generated UUID was never the identity anyone else used.
    // A device-local UUID is kept only as a placeholder before the first successful
    // authentication, so nothing throws while that is in flight.
    private var _userId: String? = null
    val userId: String
        get() = _userId ?: throw IllegalStateException("CallManager.userId accessed before initialize() was called")

    /** Obtains and refreshes the bearer token the WebSocket handshake needs. */
    private var session: SessionManager? = null

    /**
     * Replace the placeholder id with the one the server uses for us.
     *
     * Called from two places that can disagree about timing but not about the value:
     * the token provider, as soon as authentication succeeds, and the `connected`
     * frame, which is the server stating it outright. Idempotent, and it persists the
     * id so a later launch starts from the right one.
     */
    private fun adoptServerUserId(serverId: String) {
        if (serverId.isBlank() || serverId == _userId) return
        Log.i(TAG, "   Identity: $_userId -> $serverId (from the server)")
        _userId = serverId
        appContext
            ?.getSharedPreferences("ongero_prefs", Context.MODE_PRIVATE)
            ?.edit()
            ?.putString("anonymous_user_id", serverId)
            ?.apply()
    }

    // Current role
    private val _currentRole = MutableStateFlow<String?>(null)
    val currentRole: StateFlow<String?> = _currentRole.asStateFlow()

    // Listener availability - default TRUE (everyone can be a listener)
    private val _isListenerAvailable = MutableStateFlow(true)
    val isListenerAvailable: StateFlow<Boolean> = _isListenerAvailable.asStateFlow()

    // Current call state
    private val _currentCallId = MutableStateFlow<String?>(null)
    val currentCallId: StateFlow<String?> = _currentCallId.asStateFlow()

    // Pending share ID (for sharer waiting for match)
    private val _pendingShareId = MutableStateFlow<String?>(null)
    val pendingShareId: StateFlow<String?> = _pendingShareId.asStateFlow()

    // Share expired reason (set when shareExpired is received, cleared on new share)
    private val _shareExpiredReason = MutableStateFlow<String?>(null)
    val shareExpiredReason: StateFlow<String?> = _shareExpiredReason.asStateFlow()

    // Current call duration (minutes) - set when share is submitted or preview accepted
    private val _currentCallDuration = MutableStateFlow(10)
    val currentCallDuration: StateFlow<Int> = _currentCallDuration.asStateFlow()

    // Current call topic
    private val _currentCallTopic = MutableStateFlow<String?>(null)
    val currentCallTopic: StateFlow<String?> = _currentCallTopic.asStateFlow()

    // Current call intent
    private val _currentCallIntent = MutableStateFlow<String?>(null)
    val currentCallIntent: StateFlow<String?> = _currentCallIntent.asStateFlow()

    // ── Quiet Mode ─────────────────────────────────────────────────────────────

    /**
     * Whether this call is spoken or typed.
     *
     * The in-call screen reads this to decide what to show, and initializeWebRTC
     * reads it to decide whether to open a microphone at all. Set from matchMade —
     * the server's word, which both phones get identically — and reset to VOICE when
     * a call ends so a later voice call never inherits it.
     */
    private val _currentCallMode = MutableStateFlow(CallMode.VOICE)
    val currentCallMode: StateFlow<CallMode> = _currentCallMode.asStateFlow()

    /**
     * The conversation so far, oldest first.
     *
     * Held here and nowhere else: not persisted, not sent to the server, and dropped
     * when the call ends, which is the same promise the product makes about voice.
     */
    private val _chatMessages = MutableStateFlow<List<ChatMessage>>(emptyList())
    val chatMessages: StateFlow<List<ChatMessage>> = _chatMessages.asStateFlow()

    /** True while the channel can actually carry a message. */
    private val _chatReady = MutableStateFlow(false)
    val chatReady: StateFlow<Boolean> = _chatReady.asStateFlow()

    /** True while the other person is composing. */
    private val _remoteTyping = MutableStateFlow(false)
    val remoteTyping: StateFlow<Boolean> = _remoteTyping.asStateFlow()

    /** What we last told the other side, so we only send on a change. */
    private var lastSentTyping = false

    private var nextChatId = 0L

    // Incoming preview (for listener)
    private val _incomingPreview = MutableStateFlow<SignalingMessage.IncomingPreview?>(null)
    val incomingPreview: StateFlow<SignalingMessage.IncomingPreview?> = _incomingPreview.asStateFlow()

    // Match info
    private val _matchInfo = MutableStateFlow<SignalingMessage.MatchMade?>(null)
    val matchInfo: StateFlow<SignalingMessage.MatchMade?> = _matchInfo.asStateFlow()

    // Flag to track if match has been consumed (to prevent duplicate navigation)
    private val _matchConsumed = MutableStateFlow(false)
    val matchConsumed: StateFlow<Boolean> = _matchConsumed.asStateFlow()

    // Lock object for atomic consume operation
    private val consumeLock = Any()

    /**
     * Atomically consume the match to prevent duplicate navigation.
     * @return true if this call was the first to consume (and should navigate), false if already consumed
     */
    fun tryConsumeMatch(): Boolean {
        Log.d(TAG, "═══════════════════════════════════════════════════")
        Log.d(TAG, "🔒 tryConsumeMatch() CALLED")
        Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
        Log.d(TAG, "   Current _matchConsumed.value: ${_matchConsumed.value}")
        Log.d(TAG, "   Current matchInfo: ${_matchInfo.value?.callId ?: "null"}")

        synchronized(consumeLock) {
            Log.d(TAG, "   [INSIDE LOCK] Checking consumed state...")
            if (_matchConsumed.value) {
                Log.d(TAG, "   ⚠️ Match already consumed - returning false")
                Log.d(TAG, "═══════════════════════════════════════════════════")
                return false
            }
            _matchConsumed.value = true
            Log.d(TAG, "   ✓ Match consumed successfully - returning true")
            Log.d(TAG, "═══════════════════════════════════════════════════")
            return true
        }
    }

    /**
     * Mark match as consumed (legacy method, prefer tryConsumeMatch for race-safe consumption)
     */
    fun consumeMatch() {
        Log.d(TAG, "consumeMatch() called - setting _matchConsumed to true")
        _matchConsumed.value = true
    }

    // WebRTC state
    private val _webRTCState = MutableStateFlow(WebRTCState.IDLE)
    val webRTCState: StateFlow<WebRTCState> = _webRTCState.asStateFlow()

    // Queue for ICE candidates and offers that arrive before WebRTC is ready
    private val pendingIceCandidates = mutableListOf<SignalingMessage.IceCandidate>()
    private var pendingOffer: SignalingMessage.WebRtcOffer? = null

    // Mute state
    private val _isMuted = MutableStateFlow(false)
    val isMuted: StateFlow<Boolean> = _isMuted.asStateFlow()

    // Remote mute state (other party's mute status)
    private val _isRemoteMuted = MutableStateFlow(false)
    val isRemoteMuted: StateFlow<Boolean> = _isRemoteMuted.asStateFlow()

    // Voice anonymization state (default 50%)
    private val _anonymizationLevel = MutableStateFlow(30f)  // Reduced from 50 to minimize echo
    val anonymizationLevel: StateFlow<Float> = _anonymizationLevel.asStateFlow()

    private val _isAnonymizationEnabled = MutableStateFlow(true)
    val isAnonymizationEnabled: StateFlow<Boolean> = _isAnonymizationEnabled.asStateFlow()

    /**
     * Initialize and connect to signaling server
     * This method is idempotent - calling it multiple times is safe
     */
    fun initialize(context: Context) {
        Log.d(TAG, "═══════════════════════════════════════════════════")
        Log.d(TAG, "🚀 initialize() CALLED")
        Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
        Log.d(TAG, "   isInitialized: $isInitialized")

        // Guard: Prevent duplicate initialization which would launch duplicate coroutines
        if (isInitialized) {
            Log.d(TAG, "   ⚠️ Already initialized - returning early")
            Log.d(TAG, "═══════════════════════════════════════════════════")
            return
        }
        isInitialized = true
        Log.d(TAG, "   ✓ Set isInitialized = true")

        appContext = context.applicationContext
        Log.d(TAG, "   ✓ appContext set")

        // Load or generate user ID
        val prefs = context.getSharedPreferences("ongero_prefs", Context.MODE_PRIVATE)
        val existingUserId = prefs.getString("anonymous_user_id", null)
        Log.d(TAG, "   Existing userId from prefs: $existingUserId")

        _userId = existingUserId ?: run {
            val newId = UUID.randomUUID().toString()
            prefs.edit().putString("anonymous_user_id", newId).apply()
            Log.d(TAG, "   Generated new userId: $newId")
            newId
        }
        Log.d(TAG, "   📱 Final User ID: $_userId")

        // The signalling server rejects an unauthenticated upgrade with 401 before a
        // socket exists, so the connection cannot be opened until there is a token to
        // put on it. SessionManager owns getting and refreshing one.
        val sessionManager = SessionManager(ApiClient(), SharedPrefsTokenStore(appContext!!))
        session = sessionManager
        signalingClient.tokenProvider = { forceRefresh ->
            when (val result = sessionManager.accessToken(forceRefresh)) {
                is ApiResult.Ok -> {
                    // The server's id for us, which is what it will address us by.
                    // Adopted here rather than left as the local placeholder.
                    sessionManager.serverUserId?.let { adoptServerUserId(it) }
                    result.value
                }

                is ApiResult.Err -> {
                    Log.w(TAG, "   Could not authenticate for signalling: ${result.failure}")
                    null
                }
            }
        }

        // Connect to signaling server
        Log.d(TAG, "   🔌 Connecting to signaling server...")
        signalingClient.connect()
        Log.d(TAG, "   ✓ signalingClient.connect() called")

        // Listen for messages
        Log.d(TAG, "   📨 Starting message collector coroutine...")
        scope.launch {
            Log.d(TAG, "   [MessageCollector] Coroutine started")
            signalingClient.messages.collect { message ->
                Log.d(TAG, "📨 [MessageCollector] Received: ${message::class.simpleName}")
                handleMessage(message)
            }
        }

        // Register when connected - auto-register as listener with availability ON
        // BUT DON'T re-register if we're already in a call!
        Log.d(TAG, "   🔌 Starting connection state collector coroutine...")
        scope.launch {
            Log.d(TAG, "   [ConnectionStateCollector] Coroutine started")
            signalingClient.connectionState.collect { state ->
                Log.d(TAG, "🔌 [ConnectionStateCollector] State: $state")
                Log.d(TAG, "   currentCallId: ${_currentCallId.value}")
                Log.d(TAG, "   currentRole: ${_currentRole.value}")
                Log.d(TAG, "   hasAutoRegistered: $hasAutoRegistered")

                if (state == ConnectionState.CONNECTED) {
                    // Check if we're in an active call - don't re-register as listener if so
                    val activeCallId = _currentCallId.value
                    if (activeCallId != null) {
                        Log.d(TAG, "   ⚠️ Already in call $activeCallId - skipping auto-registration")
                        return@collect
                    }

                    // Skip if already registered in this session (prevents duplicates on reconnect)
                    if (hasAutoRegistered && _currentRole.value == "listener") {
                        Log.d(TAG, "   ⚠️ Already auto-registered as listener - skipping duplicate")
                        return@collect
                    }

                    // Register as listener first (so we can receive calls)
                    Log.d(TAG, "   📝 Registering as listener...")
                    signalingClient.register(userId, "listener")
                    Log.d(TAG, "   ✓ register() called")

                    // Set availability to true (default: everyone can receive calls)
                    Log.d(TAG, "   📡 Setting availability to true...")
                    signalingClient.setAvailability(true, emptyList())
                    _isListenerAvailable.value = true
                    _currentRole.value = "listener"
                    hasAutoRegistered = true
                    Log.d(TAG, "   ✅ Auto-registered as listener with availability ON")

                    // Register FCM token for push notifications
                    Log.d(TAG, "   🔑 Registering FCM token...")
                    registerFcmToken()
                }
            }
        }

        Log.d(TAG, "   ✅ All collector coroutines launched")
        Log.d(TAG, "═══════════════════════════════════════════════════")
    }

    /**
     * Initialize WebRTC for a call
     * IMPORTANT: WebRTC must be initialized on the main thread
     */
    private fun initializeWebRTC(turnServers: List<TurnServer>, isInitiator: Boolean, textOnly: Boolean) {
        val callId = _currentCallId.value
        Log.d(TAG, "═══════════════════════════════════════════════════")
        Log.d(TAG, "🎬 initializeWebRTC CALLED")
        Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
        Log.d(TAG, "   isInitiator: $isInitiator")
        Log.d(TAG, "   turnServers: ${turnServers.size}")
        Log.d(TAG, "   callId: $callId")
        Log.d(TAG, "   isWebRTCInitializing: $isWebRTCInitializing")
        Log.d(TAG, "   lastInitializedCallId: $lastInitializedCallId")
        Log.d(TAG, "═══════════════════════════════════════════════════")

        // Guard: Prevent duplicate initialization for the same call
        if (isWebRTCInitializing) {
            Log.w(TAG, "⚠️ WebRTC initialization already in progress - skipping duplicate call")
            return
        }
        if (callId != null && callId == lastInitializedCallId && _webRTCManager != null) {
            Log.w(TAG, "⚠️ WebRTC already initialized for call $callId - skipping duplicate")
            return
        }

        val context = appContext
        if (context == null) {
            Log.e(TAG, "❌ initializeWebRTC FAILED - appContext is null!")
            return
        }

        isWebRTCInitializing = true
        Log.d(TAG, "   Set isWebRTCInitializing = true")

        // Cancel any previous WebRTC-related coroutines
        webRTCJob?.cancel()
        Log.d(TAG, "   Cancelled previous WebRTC job")

        // Launch on Main thread - WebRTC requires main thread initialization
        Log.d(TAG, "   Launching coroutine on Main thread...")
        webRTCJob = scope.launch(Dispatchers.Main) {
            Log.d(TAG, "🔧 initializeWebRTC - NOW ON MAIN THREAD")
            Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
            try {
                // Clean up any existing WebRTC manager
                _webRTCManager?.let {
                    Log.d(TAG, "🧹 Disposing existing WebRTC manager")
                    it.dispose()
                }

                // Create new WebRTC manager on main thread
                Log.d(TAG, "🆕 Creating new WebRTCManager...")
                _webRTCManager = WebRTCManager(context)

                // Observe WebRTC state
                launch {
                    _webRTCManager?.state?.collect { state ->
                        Log.d(TAG, "🔊 WebRTC state changed: $state")
                        _webRTCState.value = state

                        // When connected, verify audio setup. verifyAudioSetup knows
                        // about Quiet Mode and checks the chat channel instead; it
                        // must not run the audio checks on a call with no audio,
                        // because one of them seizes the device's audio mode.
                        if (state == WebRTCState.CONNECTED) {
                            Log.d(TAG, "🔊 WebRTC CONNECTED - verifying setup...")
                            kotlinx.coroutines.delay(500) // Wait a bit for audio to initialize
                            _webRTCManager?.verifyAudioSetup()
                            _webRTCManager?.logStats()
                        }
                    }
                }

                // Forward local ICE candidates to signaling server
                launch(Dispatchers.IO) {
                    _webRTCManager?.localIceCandidates?.collect { candidate ->
                        val callId = _currentCallId.value
                        if (callId == null) {
                            Log.w(TAG, "⚠️ ICE candidate but no callId!")
                            return@collect
                        }
                        Log.d(TAG, "📤 Sending ICE candidate for call $callId")
                        signalingClient.sendIceCandidate(
                            callId = callId,
                            candidate = candidate.sdp,
                            sdpMid = candidate.sdpMid,
                            sdpMLineIndex = candidate.sdpMLineIndex
                        )
                    }
                }

                // Forward local SDP to signaling server
                launch(Dispatchers.IO) {
                    _webRTCManager?.localSdp?.collect { sdp ->
                        val callId = _currentCallId.value
                        if (callId == null) {
                            Log.w(TAG, "⚠️ SDP but no callId!")
                            return@collect
                        }
                        if (sdp.type == SessionDescription.Type.OFFER) {
                            Log.d(TAG, "📤 Sending OFFER for call $callId")
                            signalingClient.sendOffer(callId, sdp.description)
                        } else {
                            Log.d(TAG, "📤 Sending ANSWER for call $callId")
                            signalingClient.sendAnswer(callId, sdp.description)
                        }
                    }
                }

                // Quiet Mode: collect what arrives on the data channel, and track
                // whether it can carry anything. Launched before createPeerConnection
                // so no frame can arrive before there is a collector — the flow has
                // no replay, so anything emitted into an empty collector set is gone.
                if (textOnly) {
                    launch {
                        _webRTCManager?.incomingChat?.collect { frame -> receiveChatFrame(frame) }
                    }
                    launch {
                        _webRTCManager?.chatReady?.collect { ready -> _chatReady.value = ready }
                    }
                }

                // Create peer connection on main thread
                Log.d(TAG, "🔌 Creating peer connection...")
                _webRTCManager?.createPeerConnection(turnServers, isInitiator, textOnly)

                // Mark initialization complete
                lastInitializedCallId = _currentCallId.value
                isWebRTCInitializing = false

                // Process any queued signaling messages
                processPendingSignalingMessages()

                Log.d(TAG, "✅ WebRTC initialized successfully, isInitiator: $isInitiator")
            } catch (e: Exception) {
                Log.e(TAG, "❌ FAILED to initialize WebRTC: ${e.message}", e)
                isWebRTCInitializing = false
                _webRTCState.value = WebRTCState.FAILED
            }
        }
    }

    /**
     * Process any signaling messages that arrived before WebRTC was ready
     */
    private fun processPendingSignalingMessages() {
        // Process pending offer
        pendingOffer?.let { offer ->
            Log.d(TAG, "📥 Processing queued offer for call ${offer.callId}")
            if (offer.callId == _currentCallId.value) {
                val sdp = SessionDescription(SessionDescription.Type.OFFER, offer.sdp)
                _webRTCManager?.setRemoteDescription(sdp, isAnswer = false)
            }
            pendingOffer = null
        }

        // Process pending ICE candidates
        val candidates = synchronized(pendingIceCandidates) {
            val copy = pendingIceCandidates.toList()
            pendingIceCandidates.clear()
            copy
        }

        if (candidates.isNotEmpty()) {
            Log.d(TAG, "📥 Processing ${candidates.size} queued ICE candidates")
            candidates.forEach { message ->
                if (message.callId == _currentCallId.value) {
                    val candidate = IceCandidate(
                        message.sdpMid ?: "",
                        message.sdpMLineIndex ?: 0,
                        message.candidate
                    )
                    _webRTCManager?.addIceCandidate(candidate)
                }
            }
        }
    }

    /**
     * Set role to sharer
     */
    fun setRoleSharer() {
        Log.d(TAG, "═══════════════════════════════════════════════════")
        Log.d(TAG, "📢 setRoleSharer() CALLED")
        Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
        Log.d(TAG, "   Current role: ${_currentRole.value}")
        Log.d(TAG, "   Connection state: ${signalingClient.connectionState.value}")

        // Skip if already sharer
        if (_currentRole.value == "sharer") {
            Log.d(TAG, "   ⚠️ Already sharer - returning early")
            Log.d(TAG, "═══════════════════════════════════════════════════")
            return
        }

        _currentRole.value = "sharer"
        Log.d(TAG, "   ✓ Set _currentRole = 'sharer'")

        _isListenerAvailable.value = false
        Log.d(TAG, "   ✓ Set _isListenerAvailable = false")

        if (signalingClient.connectionState.value == ConnectionState.CONNECTED) {
            Log.d(TAG, "   📝 Registering as sharer...")
            signalingClient.register(userId, "sharer")
            Log.d(TAG, "   ✓ register() called")
        } else {
            Log.d(TAG, "   ⚠️ Not connected - skipping registration")
        }
        Log.d(TAG, "═══════════════════════════════════════════════════")
    }

    /**
     * Set role to listener and toggle availability
     */
    fun setRoleListener(available: Boolean, topics: List<String> = emptyList()) {
        Log.d(TAG, "═══════════════════════════════════════════════════")
        Log.d(TAG, "👂 setRoleListener() CALLED")
        Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
        Log.d(TAG, "   available: $available")
        Log.d(TAG, "   topics: $topics")
        Log.d(TAG, "   Current role: ${_currentRole.value}")
        Log.d(TAG, "   Current availability: ${_isListenerAvailable.value}")
        Log.d(TAG, "   Connection state: ${signalingClient.connectionState.value}")

        // Skip if no change
        val roleChanged = _currentRole.value != "listener"
        val availabilityChanged = _isListenerAvailable.value != available

        Log.d(TAG, "   roleChanged: $roleChanged")
        Log.d(TAG, "   availabilityChanged: $availabilityChanged")

        if (!roleChanged && !availabilityChanged) {
            Log.d(TAG, "   ⚠️ No change needed - returning early")
            Log.d(TAG, "═══════════════════════════════════════════════════")
            return
        }

        _currentRole.value = "listener"
        Log.d(TAG, "   ✓ Set _currentRole = 'listener'")

        _isListenerAvailable.value = available
        Log.d(TAG, "   ✓ Set _isListenerAvailable = $available")

        if (signalingClient.connectionState.value == ConnectionState.CONNECTED) {
            if (roleChanged) {
                Log.d(TAG, "   📝 Registering as listener...")
                signalingClient.register(userId, "listener")
                Log.d(TAG, "   ✓ register() called")
            }
            if (availabilityChanged || roleChanged) {
                Log.d(TAG, "   📡 Setting availability to $available...")
                signalingClient.setAvailability(available, topics)
                Log.d(TAG, "   ✓ setAvailability() called")
            }
        } else {
            Log.d(TAG, "   ⚠️ Not connected - skipping server calls")
        }
        Log.d(TAG, "═══════════════════════════════════════════════════")
    }

    /**
     * Submit a share request (sharer looking for listener)
     */
    fun submitShare(
        topic: String,
        tone: String,
        intent: String,
        duration: Int,
        mode: CallMode = CallMode.VOICE,
    ) {
        Log.d(TAG, "Submitting share: $topic, $tone, $duration min, ${mode.wire}")

        // Clear any previous expiration reason
        _shareExpiredReason.value = null

        // IMPORTANT: Set role to sharer when submitting a share
        // This ensures HomeScreen doesn't try to navigate (it only handles listener matches)
        _currentRole.value = "sharer"

        // Store the call parameters for when the call starts
        _currentCallDuration.value = duration
        _currentCallTopic.value = topic
        _currentCallIntent.value = intent
        // Provisional. matchMade carries the server's word on the mode, and that is
        // what both phones act on — this only keeps the waiting screen honest about
        // what was asked for.
        _currentCallMode.value = mode

        signalingClient.submitShareRequest(topic, tone, intent, duration, mode)
    }

    /**
     * Cancel pending share request
     */
    fun cancelShare() {
        Log.d(TAG, "Cancelling share")
        signalingClient.cancelShare()
        _pendingShareId.value = null
        _shareExpiredReason.value = null  // Clear any previous expiration
    }

    /**
     * Accept incoming preview (listener accepts call)
     */
    fun acceptPreview() {
        val preview = _incomingPreview.value
        if (preview != null) {
            Log.d(TAG, "👆 acceptPreview() called - shareId: ${preview.shareId}")
            Log.d(TAG, "   Current thread: ${Thread.currentThread().name}")

            // Store the call parameters from the preview
            _currentCallDuration.value = preview.durationMinutes
            _currentCallTopic.value = preview.topic
            _currentCallIntent.value = preview.previewText
            _currentCallMode.value = preview.mode
            Log.d(TAG, "   Stored call params: duration=${preview.durationMinutes}, topic=${preview.topic}, mode=${preview.mode.wire}")

            signalingClient.acceptPreview(preview.shareId)
            Log.d(TAG, "   Sent preview_accept to server")

            _incomingPreview.value = null
            Log.d(TAG, "   Cleared incomingPreview")
        } else {
            Log.w(TAG, "⚠️ acceptPreview() called but no preview available!")
        }
    }

    /**
     * Decline incoming preview
     */
    fun declinePreview() {
        val preview = _incomingPreview.value
        if (preview != null) {
            Log.d(TAG, "Declining preview: ${preview.shareId}")
            signalingClient.declinePreview(preview.shareId)
            _incomingPreview.value = null
        }
    }


    /**
     * Handle incoming messages
     */
    private fun handleMessage(message: SignalingMessage) {
        Log.d(TAG, "📩 Processing message: ${message::class.simpleName}")

        when (message) {
            is SignalingMessage.Connected -> {
                Log.d(TAG, "🔗 Connected with client ID: ${message.clientId}")
                // The server states who it thinks we are. That is the id every other
                // client and every routed message will use, so it wins over anything
                // held locally.
                adoptServerUserId(message.clientId)
            }

            is SignalingMessage.ShareSubmitted -> {
                _pendingShareId.value = message.shareId
                _shareExpiredReason.value = null  // Clear any previous expiration
                Log.d(TAG, "📝 Share submitted: ${message.shareId}, status: ${message.status}")
            }

            is SignalingMessage.ShareExpired -> {
                _pendingShareId.value = null
                _shareExpiredReason.value = message.reason
                Log.d(TAG, "⏰ Share expired: ${message.shareId}, reason: ${message.reason}")
            }

            is SignalingMessage.IncomingPreview -> {
                _incomingPreview.value = message
                Log.d(TAG, "📬 Incoming preview: topic=${message.topic}, text=${message.previewText}")
            }

            is SignalingMessage.MatchMade -> {
                Log.d(TAG, "═══════════════════════════════════════════════════")
                Log.d(TAG, "🎯 MATCH MADE RECEIVED!")
                Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
                Log.d(TAG, "   Call ID: ${message.callId}")
                Log.d(TAG, "   Role: ${message.role}")
                Log.d(TAG, "   Duration: ${message.durationMinutes} min")
                Log.d(TAG, "   Mode: ${message.mode.wire}")
                Log.d(TAG, "   Topic: ${message.topic}")
                Log.d(TAG, "   Intent: ${message.intent}")
                Log.d(TAG, "   TURN servers: ${message.turnServers.size}")
                Log.d(TAG, "═══════════════════════════════════════════════════")

                // CRITICAL: Update role from server's match_made message FIRST
                // This must happen before setting matchInfo to avoid race condition
                // in HomeScreen's LaunchedEffect which checks currentRole
                Log.d(TAG, "   Step 1: Setting currentRole to '${message.role}'")
                _currentRole.value = message.role
                Log.d(TAG, "   ✓ currentRole is now: ${_currentRole.value}")

                // Now set the match-related state
                Log.d(TAG, "   Step 2: Setting matchConsumed to false")
                _matchConsumed.value = false

                Log.d(TAG, "   Step 3: Setting currentCallId to '${message.callId}'")
                _currentCallId.value = message.callId

                Log.d(TAG, "   Step 4: Clearing pendingShareId and incomingPreview")
                _pendingShareId.value = null
                _incomingPreview.value = null

                // Update call parameters from match - these override any previously set values
                Log.d(TAG, "   Step 5: Updating call parameters")
                _currentCallDuration.value = message.durationMinutes
                // The server's word, and both phones were sent the same value. A
                // sharer's provisional choice does not override it: if the two
                // disagreed, one side would talk into a call the other was typing
                // into, with nothing to tell either of them why.
                _currentCallMode.value = message.mode
                // A fresh conversation. Clearing here rather than only on end means
                // a second call never opens showing the last one's messages.
                _chatMessages.value = emptyList()
                _remoteTyping.value = false
                _chatReady.value = false
                lastSentTyping = false
                if (!message.topic.isNullOrEmpty()) {
                    _currentCallTopic.value = message.topic
                }
                if (!message.intent.isNullOrEmpty()) {
                    _currentCallIntent.value = message.intent
                }

                // Set matchInfo LAST - this triggers the navigation in HomeScreen/WaitingScreen
                Log.d(TAG, "   Step 6: Setting matchInfo (THIS TRIGGERS NAVIGATION)")
                _matchInfo.value = message
                Log.d(TAG, "   ✓ matchInfo is now set")

                Log.d(TAG, "📞 All state updated, now initializing WebRTC...")

                // Convert TurnServer types
                val turnServers = message.turnServers.map { ts ->
                    Log.d(TAG, "   TURN: ${ts.urls}")
                    TurnServer(
                        urls = ts.urls,
                        username = ts.username,
                        credential = ts.credential
                    )
                }

                // Initialize WebRTC - sharer initiates, listener waits
                val isInitiator = message.role == "sharer"
                val textOnly = message.mode == CallMode.TEXT
                Log.d(TAG, "🎬 Step 7: Calling initializeWebRTC(isInitiator=$isInitiator, textOnly=$textOnly)")
                initializeWebRTC(turnServers, isInitiator, textOnly)
                Log.d(TAG, "   ✓ initializeWebRTC launched")
            }

            is SignalingMessage.WebRtcOffer -> {
                Log.d(TAG, "📥 Received WebRTC OFFER, sdp length: ${message.sdp.length}")
                // Validate call ID to prevent stale/malicious messages
                if (message.callId != _currentCallId.value) {
                    Log.w(TAG, "⚠️ Ignoring offer for wrong call: ${message.callId} vs ${_currentCallId.value}")
                    return
                }
                // Queue if WebRTC not ready yet (either manager is null OR peerConnection not created)
                if (_webRTCManager == null || _webRTCManager?.isPeerConnectionReady() != true) {
                    Log.w(TAG, "⏳ Queuing offer - WebRTC not ready yet (manager=${_webRTCManager != null}, peerConnection=${_webRTCManager?.isPeerConnectionReady()})")
                    pendingOffer = message
                    return
                }
                val sdp = SessionDescription(SessionDescription.Type.OFFER, message.sdp)
                _webRTCManager?.setRemoteDescription(sdp, isAnswer = false)
            }

            is SignalingMessage.WebRtcAnswer -> {
                Log.d(TAG, "📥 Received WebRTC ANSWER, sdp length: ${message.sdp.length}")
                // Validate call ID
                if (message.callId != _currentCallId.value) {
                    Log.w(TAG, "⚠️ Ignoring answer for wrong call: ${message.callId} vs ${_currentCallId.value}")
                    return
                }
                if (_webRTCManager == null) {
                    Log.e(TAG, "❌ WebRTCManager is NULL when receiving answer! This shouldn't happen for sharer.")
                    return
                }
                val sdp = SessionDescription(SessionDescription.Type.ANSWER, message.sdp)
                _webRTCManager?.setRemoteDescription(sdp, isAnswer = true)
            }

            is SignalingMessage.IceCandidate -> {
                Log.d(TAG, "📥 Received ICE candidate: ${message.candidate.take(50)}...")
                // Validate call ID
                if (message.callId != _currentCallId.value) {
                    Log.w(TAG, "⚠️ Ignoring ICE for wrong call: ${message.callId} vs ${_currentCallId.value}")
                    return
                }
                // Queue if WebRTC not ready yet (either manager is null OR peerConnection not created)
                if (_webRTCManager == null || _webRTCManager?.isPeerConnectionReady() != true) {
                    Log.w(TAG, "⏳ Queuing ICE candidate - WebRTC not ready yet (manager=${_webRTCManager != null}, peerConnection=${_webRTCManager?.isPeerConnectionReady()})")
                    synchronized(pendingIceCandidates) {
                        pendingIceCandidates.add(message)
                    }
                    return
                }
                val candidate = IceCandidate(
                    message.sdpMid ?: "",
                    message.sdpMLineIndex ?: 0,
                    message.candidate
                )
                _webRTCManager?.addIceCandidate(candidate)
            }

            is SignalingMessage.CallEnded -> {
                Log.d(TAG, "📞 Call ended: ${message.callId}, reason: ${message.reason}")

                // Cancel WebRTC-related coroutines
                webRTCJob?.cancel()
                webRTCJob = null

                _currentCallId.value = null
                _matchInfo.value = null
                _webRTCManager?.close()
                _webRTCState.value = WebRTCState.IDLE

                // Reset initialization tracking
                isWebRTCInitializing = false
                lastInitializedCallId = null

                // Clear queued messages
                pendingOffer = null
                synchronized(pendingIceCandidates) {
                    pendingIceCandidates.clear()
                }

                clearChat()
            }

            is SignalingMessage.RemoteMuteState -> {
                _isRemoteMuted.value = message.muted
                Log.d(TAG, "🔇 Remote mute state: ${message.muted}")
            }

            is SignalingMessage.Error -> {
                Log.e(TAG, "❌ Error from server: ${message.message}")
            }

            else -> {
                Log.d(TAG, "❓ Unhandled message type: ${message::class.simpleName}")
            }
        }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // QUIET MODE
    // ═══════════════════════════════════════════════════════════════════════════

    /**
     * Sends what the person typed, and reports whether it actually left the phone.
     *
     * The message is appended to the transcript either way, but marked undelivered
     * when the channel refused it. Hiding a failed message would be worse — the
     * person would retype it, not knowing whether the first one landed — and showing
     * it as sent would be a lie about the one thing that matters here.
     *
     * Returns false if there was nothing to send, or if it could not be sent.
     */
    fun sendChatMessage(raw: String): Boolean {
        val text = ChatCodec.prepare(raw) ?: return false

        val webrtc = _webRTCManager
        val sent = webrtc?.sendChat(ChatWire.Said(text)) ?: false
        if (webrtc == null) {
            Log.e(TAG, "❌ sendChatMessage with no WebRTCManager — the message was NOT sent")
        }

        _chatMessages.value = _chatMessages.value + ChatMessage(
            id = nextChatId++,
            text = text,
            fromMe = true,
            atMillis = System.currentTimeMillis(),
            delivered = sent,
        )

        // Sending ends composing. Told explicitly rather than left to time out,
        // or the other person keeps seeing "typing…" under a message that has
        // already arrived.
        setTyping(false)

        return sent
    }

    /**
     * Whether a line is one this phone may send again: ours, and not already there.
     *
     * Pulled out of [retryChatMessage] as a pure function because the rest of that
     * method cannot be tested off-device — with no WebRTCManager it returns false
     * whatever it is given, so a test of it passes with the conditions deleted. This
     * is the part that has a decision in it, and it is the part a test can falsify.
     */
    internal fun canRetry(message: ChatMessage): Boolean =
        message.fromMe && !message.delivered

    /**
     * Sends an undelivered line again, in place.
     *
     * The transcript labels a refused line "Not sent — tap and try again", and a
     * label that promises a tap has to have one behind it. The line keeps its id and
     * its position rather than being appended: it was written at that point in the
     * conversation, and moving it to the bottom would reorder what was said.
     *
     * A no-op unless [canRetry].
     */
    fun retryChatMessage(message: ChatMessage): Boolean {
        if (!canRetry(message)) return false

        val sent = _webRTCManager?.sendChat(ChatWire.Said(message.text)) ?: false
        if (!sent) {
            Log.w(TAG, "↻ retry of chat message ${message.id} refused again")
            return false
        }

        _chatMessages.value = _chatMessages.value.map {
            if (it.id == message.id) it.copy(delivered = true) else it
        }
        return true
    }

    /**
     * Tells the other side whether this person is composing.
     *
     * Only on a change: the composer calls this on every keystroke, and a frame per
     * keystroke is a frame per keystroke across a TURN relay on mobile data.
     */
    fun setTyping(active: Boolean) {
        if (active == lastSentTyping) return
        lastSentTyping = active
        _webRTCManager?.sendChat(ChatWire.Typing(active))
    }

    /**
     * Send a photo that is ALREADY on the server.
     *
     * The bytes go up over HTTPS through MediaApi first; this carries only the id, for
     * the reason MediaApi gives for splitting them: the bytes are the slow part, and a
     * frame that carried them would have to be retried whole over a data channel that
     * is not built for it.
     *
     * [caption] may be empty. ChatMessage accepts that only because mediaId is present,
     * which is the invariant mirroring 007's CHECK.
     *
     * No caller yet: the picker is the remaining half of task 41. Kept here rather than
     * in that change because the receive side exists now, and a protocol with one
     * direction implemented is harder to reason about than one with both.
     */
    fun sendPhoto(mediaId: String, caption: String = ""): Boolean {
        val webrtc = _webRTCManager
        val sent = webrtc?.sendChat(ChatWire.Photo(mediaId, caption)) ?: false
        if (webrtc == null) {
            Log.e(TAG, "❌ sendPhoto with no WebRTCManager — the photo was NOT sent")
        }

        _chatMessages.value = _chatMessages.value + ChatMessage(
            id = nextChatId++,
            text = caption,
            fromMe = true,
            atMillis = System.currentTimeMillis(),
            delivered = sent,
            mediaId = mediaId,
        )

        setTyping(false)
        return sent
    }

    /**
     * The last escalation frame the peer sent, or null.
     *
     * Deliberately a RAW FRAME rather than a decided state. What a request means is
     * CallEscalation's judgement, and CallEscalation lives in the ui layer — which
     * this file must not import, because data does not depend on ui anywhere in this
     * codebase and starting here would be a poor place to begin.
     *
     * The safety property survives the split: this value can only ever become an
     * INVITATION on this device. Nothing here opens a microphone, and
     * CallEscalation.accept is reachable only from Invited, so a frame on the wire
     * cannot consent on the owner's behalf.
     */
    private val _peerVoiceFrame = MutableStateFlow<ChatWire?>(null)
    val peerVoiceFrame: StateFlow<ChatWire?> = _peerVoiceFrame.asStateFlow()

    /** This person tapped the call icon. Returns false if the channel refused it. */
    fun sendVoiceRequest(): Boolean = _webRTCManager?.sendChat(ChatWire.VoiceRequested) ?: false

    /** This person tapped accept ON THEIR OWN PHONE. */
    fun sendVoiceAccept(): Boolean = _webRTCManager?.sendChat(ChatWire.VoiceAccepted) ?: false

    /** Either a refusal or a withdrawal; the wire does not distinguish them. */
    fun sendVoiceDecline(): Boolean = _webRTCManager?.sendChat(ChatWire.VoiceDeclined) ?: false

    private fun receiveChatFrame(frame: ChatWire) {
        when (frame) {
            is ChatWire.Said -> {
                // Their message has arrived, so they have stopped composing —
                // whether or not a typing-off frame follows, and it may not if
                // their app closed mid-sentence.
                _remoteTyping.value = false
                _chatMessages.value = _chatMessages.value + ChatMessage(
                    id = nextChatId++,
                    text = frame.text,
                    fromMe = false,
                    atMillis = System.currentTimeMillis(),
                )
                Log.d(TAG, "💬 message received (${frame.text.length} chars)")
            }

            is ChatWire.Photo -> {
                // Same reasoning as Said: a photo arriving means they are no longer
                // composing. The caption may be empty, and ChatMessage allows that
                // only because a mediaId is present — the invariant that mirrors
                // 007's CHECK.
                _remoteTyping.value = false
                _chatMessages.value = _chatMessages.value + ChatMessage(
                    id = nextChatId++,
                    text = frame.caption,
                    fromMe = false,
                    atMillis = System.currentTimeMillis(),
                    mediaId = frame.mediaId,
                )
                Log.d(TAG, "🖼 photo received (caption ${frame.caption.length} chars)")
            }

            is ChatWire.Typing -> _remoteTyping.value = frame.active

            // Surfaced, NOT acted on. Whether any of these moves anything is
            // CallEscalation's decision, and it is made in the ui layer. Arriving is
            // not consenting: the only thing a VoiceRequested frame can produce on
            // this device is an invitation someone must answer themselves.
            ChatWire.VoiceRequested,
            ChatWire.VoiceAccepted,
            ChatWire.VoiceDeclined,
            -> _peerVoiceFrame.value = frame
        }
    }

    /**
     * Drops everything said in this call.
     *
     * Ongero keeps no recording of a voice call, and a typed one is held to the same
     * promise: the transcript lives in memory for the length of the call and nowhere
     * else. Called from both endCall and the callEnded handler, because a call can
     * end from either side.
     */
    private fun clearChat() {
        _chatMessages.value = emptyList()
        _remoteTyping.value = false
        _chatReady.value = false
        _currentCallMode.value = CallMode.VOICE
        lastSentTyping = false
        // Cleared with the rest of the call. A stale request surviving into the next
        // call would raise an invitation to talk to someone the person has never met.
        _peerVoiceFrame.value = null
    }

    /**
     * Set mute state and notify remote party
     */
    fun setMuted(muted: Boolean) {
        val webrtc = _webRTCManager
        if (webrtc == null) {
            // Deliberately NOT setting _isMuted. The in-call screen binds its microphone
            // button to that flow, so flipping it here would show the user a muted
            // microphone while their audio kept going out — the worst available outcome
            // for a control whose whole job is to stop transmitting. This used to be
            // `_webRTCManager?.setMuted(muted)`: a null receiver, no call, no complaint,
            // and a UI that said "muted".
            Log.e(TAG, "❌ setMuted($muted) IGNORED — no WebRTCManager. The microphone is NOT muted.")
            return
        }

        _isMuted.value = muted
        webrtc.setMuted(muted)

        // Only tell the other side once the local mute has actually been applied.
        // Announcing a mute we failed to perform is a lie with consequences.
        val callId = _currentCallId.value ?: return
        scope.launch {
            signalingClient.sendMuteState(callId, muted)
        }
        Log.d(TAG, "Mute set to: $muted")
    }

    /**
     * Set voice anonymization level (0-100%)
     * Default is 50%
     */
    fun setAnonymizationLevel(level: Float) {
        val clampedLevel = level.coerceIn(0f, 100f)
        _anonymizationLevel.value = clampedLevel

        // Update WebRTC manager if available, otherwise update the static anonymizer
        // Run on IO thread to avoid UI thread issues
        scope.launch(Dispatchers.IO) {
            try {
                val webrtc = _webRTCManager
                if (webrtc != null) {
                    // Convert percentage to AnonymizationLevel enum
                    val anonymizationLevel = when {
                        clampedLevel <= 0f -> com.ongero.app.data.audio.AnonymizationLevel.NONE
                        clampedLevel <= 25f -> com.ongero.app.data.audio.AnonymizationLevel.LIGHT
                        clampedLevel <= 50f -> com.ongero.app.data.audio.AnonymizationLevel.MEDIUM
                        clampedLevel <= 75f -> com.ongero.app.data.audio.AnonymizationLevel.STRONG
                        else -> com.ongero.app.data.audio.AnonymizationLevel.MAXIMUM
                    }
                    webrtc.setAnonymizationLevel(anonymizationLevel)
                } else {
                    // Fallback: update ProductionVoiceAnonymizer directly
                    com.ongero.app.data.audio.ProductionVoiceAnonymizer.setAnonymizationLevel(clampedLevel.toInt())
                }
            } catch (e: Exception) {
                Log.e(TAG, "Error setting anonymization level: ${e.message}")
            }
        }

        Log.d(TAG, "Anonymization level: $clampedLevel%")
    }

    /**
     * Enable/disable voice anonymization
     */
    fun setAnonymizationEnabled(enabled: Boolean) {
        _isAnonymizationEnabled.value = enabled

        try {
            _webRTCManager?.setVoiceAnonymizationEnabled(enabled)
                ?: com.ongero.app.data.audio.ProductionVoiceAnonymizer.setEnabled(enabled)
        } catch (e: Exception) {
            Log.e(TAG, "Error setting anonymization enabled: ${e.message}")
        }

        Log.d(TAG, "Anonymization enabled: $enabled")
    }

    /**
     * Set voice modification direction (deeper or higher)
     * @deprecated Voice direction is now controlled via AnonymizationLevel
     */
    @Deprecated("Use setAnonymizationLevel instead")
    fun setVoiceDirection(direction: com.ongero.app.data.audio.AnonymizationDirection) {
        // Voice direction is now controlled via pitch factor in VoiceAnonymizer
        // Lower pitch (< 1.0) = deeper voice, which is the default for anonymization
        Log.d(TAG, "Voice direction: $direction (deprecated - use setAnonymizationLevel)")
    }

    /**
     * End current call and clean up WebRTC
     */
    fun endCall() {
        Log.d(TAG, "═══════════════════════════════════════════════════")
        Log.d(TAG, "📞 endCall() CALLED")
        Log.d(TAG, "   Thread: ${Thread.currentThread().name}")
        Log.d(TAG, "   Current callId: ${_currentCallId.value}")
        Log.d(TAG, "   Current role: ${_currentRole.value}")
        Log.d(TAG, "   WebRTC state: ${_webRTCState.value}")

        val callId = _currentCallId.value
        if (callId != null) {
            Log.d(TAG, "   📤 Sending endCall to server for: $callId")
            signalingClient.endCall(callId)
            Log.d(TAG, "   ✓ endCall sent to server")
        } else {
            Log.d(TAG, "   ⚠️ No active call to end")
        }

        // Cancel WebRTC-related coroutines first
        Log.d(TAG, "   Cancelling WebRTC job...")
        webRTCJob?.cancel()
        webRTCJob = null
        Log.d(TAG, "   ✓ WebRTC job cancelled")

        // Clean up WebRTC
        Log.d(TAG, "   Closing WebRTC manager...")
        _webRTCManager?.close()
        Log.d(TAG, "   ✓ WebRTC manager closed")

        Log.d(TAG, "   Resetting state...")
        _webRTCState.value = WebRTCState.IDLE
        _currentCallId.value = null
        _matchInfo.value = null
        _isMuted.value = false
        _isRemoteMuted.value = false
        clearChat()
        Log.d(TAG, "   ✓ State reset")

        // Reset initialization tracking
        isWebRTCInitializing = false
        lastInitializedCallId = null
        Log.d(TAG, "   ✓ Initialization tracking reset")
        Log.d(TAG, "═══════════════════════════════════════════════════")
        Log.d(TAG, "✅ Call ended successfully")
    }

    /**
     * Disconnect from signaling server
     */
    fun disconnect() {
        _webRTCManager?.dispose()
        _webRTCManager = null
        signalingClient.disconnect()
        _currentCallId.value = null
        _matchInfo.value = null
        _pendingShareId.value = null
        _incomingPreview.value = null
        _webRTCState.value = WebRTCState.IDLE
    }

    /**
     * Submit a report about a call/user
     */
    fun submitReport(callId: String, reason: String, details: String, blockUser: Boolean) {
        Log.d(TAG, "📝 submitReport() called - callId=$callId, reason=$reason, blockUser=$blockUser")
        signalingClient.submitReport(callId, reason, details, blockUser)
    }

    /**
     * Block a user by their ID
     */
    fun blockUser(userId: String) {
        Log.d(TAG, "🚫 blockUser() called - userId=$userId")
        signalingClient.blockUser(userId)
    }

    /**
     * Update FCM token for push notifications
     * Called when a new FCM token is generated
     */
    fun updateFcmToken(token: String) {
        Log.d(TAG, "🔑 updateFcmToken() called - token=${token.take(20)}...")
        signalingClient.updateFcmToken(token)
    }

    /**
     * Register FCM token on app startup
     * Retrieves the current FCM token and sends it to the server
     * Uses hasFcmTokenRegistered flag to prevent duplicate registrations
     */
    fun registerFcmToken() {
        Log.d(TAG, "🔑 registerFcmToken() called")
        Log.d(TAG, "   hasFcmTokenRegistered: $hasFcmTokenRegistered")

        // Guard: Prevent duplicate FCM token registration
        if (hasFcmTokenRegistered) {
            Log.d(TAG, "   ⚠️ FCM token already registered - skipping duplicate")
            return
        }
        hasFcmTokenRegistered = true
        Log.d(TAG, "   ✓ Set hasFcmTokenRegistered = true")

        scope.launch {
            try {
                com.google.firebase.messaging.FirebaseMessaging.getInstance().token
                    .addOnSuccessListener { token ->
                        Log.d(TAG, "   ✓ Got FCM token: ${token.take(20)}...")
                        signalingClient.updateFcmToken(token)
                    }
                    .addOnFailureListener { e ->
                        Log.e(TAG, "   ❌ Failed to get FCM token", e)
                        // Reset flag on failure so it can be retried
                        hasFcmTokenRegistered = false
                    }
            } catch (e: Exception) {
                Log.e(TAG, "   ❌ Error getting FCM token", e)
                // Reset flag on exception so it can be retried
                hasFcmTokenRegistered = false
            }
        }
    }
}
