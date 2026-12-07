package hub

import (
	"context"
	"encoding/json"
	"log"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/ongero/ws-signaling/internal/fcm"
	"github.com/ongero/ws-signaling/internal/models"
	redisClient "github.com/ongero/ws-signaling/internal/redis"
	"github.com/ongero/ws-signaling/internal/turn"
)

// generateUUID generates a new UUID string
func generateUUID() string {
	return uuid.New().String()
}

const (
	// Time allowed to write a message to the peer
	writeWait = 10 * time.Second

	// Time allowed to read the next pong message from the peer
	pongWait = 60 * time.Second

	// Send pings to peer with this period (must be less than pongWait)
	pingPeriod = (pongWait * 9) / 10

	// Maximum message size allowed from peer
	maxMessageSize = 8192
)

// Client represents a connected WebSocket client
type Client struct {
	hub  *Hub
	conn *websocket.Conn

	// send carries outbound frames to WritePump. It is NEVER closed: it has several
	// senders (the hub goroutine, the matcher goroutine, the greeting goroutine) and
	// closing a channel out from under a sender panics, which with no recover() in
	// this service kills the process for every connected user.
	send chan []byte

	// closing is the shutdown signal instead. Nothing ever sends on it, so closing
	// it is safe from anywhere; closeOnce makes a second close a no-op, which the
	// force-close-on-reconnect path would otherwise cause.
	closing   chan struct{}
	closeOnce sync.Once

	userID   string
	isSharer bool // true if currently in sharer role
}

// close signals WritePump to stop. Idempotent and safe from any goroutine.
func (c *Client) close() {
	c.closeOnce.Do(func() { close(c.closing) })
}

// Hub manages all WebSocket clients and message routing
type Hub struct {
	// Registered clients by user ID
	clients map[string]*Client

	// Register requests from clients
	register chan *Client

	// Unregister requests from clients
	unregister chan *Client

	// Inbound messages from clients
	broadcast chan *ClientMessage

	// Redis client for persistence
	redis *redisClient.Client

	// FCM client for push notifications
	fcm *fcm.FCMClient

	// TURN server configuration
	turnURL    string
	turnSecret string
	turnTTL    time.Duration

	// Mutex for thread-safe access
	mu sync.RWMutex
}

// ClientMessage wraps a message with sender info
type ClientMessage struct {
	Client  *Client
	Message []byte
}

// NewHub creates a new Hub
func NewHub(redis *redisClient.Client, turnURL, turnSecret string, turnTTL time.Duration) *Hub {
	// Initialize FCM client
	fcmClient, err := fcm.NewFCMClient()
	if err != nil {
		log.Printf("⚠️ Failed to initialize FCM client: %v (push notifications will be disabled)", err)
	} else {
		log.Printf("✅ FCM client initialized")
	}

	return &Hub{
		clients:    make(map[string]*Client),
		register:   make(chan *Client),
		unregister: make(chan *Client),
		broadcast:  make(chan *ClientMessage, 256),
		redis:      redis,
		fcm:        fcmClient,
		turnURL:    turnURL,
		turnSecret: turnSecret,
		turnTTL:    turnTTL,
	}
}

// Run starts the hub's main loop
func (h *Hub) Run() {
	for {
		select {
		case client := <-h.register:
			h.mu.Lock()
			// Close existing connection for same user (only one connection allowed)
			if existing, ok := h.clients[client.userID]; ok {
				// Signal, never close(existing.send): the matcher and greeting
				// goroutines may be mid-send on it. WritePump closes the socket.
				existing.close()
			}
			h.clients[client.userID] = client
			h.mu.Unlock()
			log.Printf("👤 Client connected: %s (total: %d)", client.userID, len(h.clients))

		case client := <-h.unregister:
			h.mu.Lock()
			if existing, ok := h.clients[client.userID]; ok && existing == client {
				delete(h.clients, client.userID)
				client.close()
				// Remove from available listeners when disconnecting
				go func(userID string) {
					ctx := context.Background()
					h.redis.RemoveAvailableListener(ctx, userID)
					// Text capability is a property of the build on the far end, and
					// the far end is gone. Cleared only here, on a real disconnect,
					// and never on the temporary unavailability of being in a call:
					// a reconnecting client re-announces its modes, one leaving a
					// call does not, and clearing it there would quietly stop
					// matching them for text ever again.
					h.redis.SetListenerTextCapable(ctx, userID, false)
					log.Printf("🧹 Cleaned up listener availability for %s", userID)
				}(client.userID)
			}
			h.mu.Unlock()
			log.Printf("👋 Client disconnected: %s (total: %d)", client.userID, len(h.clients))

		case msg := <-h.broadcast:
			h.handleMessage(msg)
		}
	}
}

// handleMessage processes incoming messages from clients
func (h *Hub) handleMessage(msg *ClientMessage) {
	var message models.Message
	if err := json.Unmarshal(msg.Message, &message); err != nil {
		log.Printf("❌ Invalid message from %s: %v", msg.Client.userID, err)
		h.sendError(msg.Client, "invalidMessage", "Failed to parse message")
		return
	}

	log.Printf("📨 Message from %s: %s", msg.Client.userID, message.Type)

	switch message.Type {
	case models.MsgTypePing:
		h.handlePing(msg.Client)

	case models.MsgTypeRegister:
		h.handleRegister(msg.Client, message.Payload)

	case models.MsgTypeShareRequest:
		h.handleShareRequest(msg.Client, message.Payload)

	case models.MsgTypeCancelShare:
		h.handleCancelShare(msg.Client, message.Payload)

	case models.MsgTypeAvailability:
		h.handleAvailability(msg.Client, message.Payload)

	case models.MsgTypePreviewAccept:
		h.handlePreviewAccept(msg.Client, message.Payload)

	case models.MsgTypePreviewDecline:
		h.handlePreviewDecline(msg.Client, message.Payload)

	case models.MsgTypeWebRTCOffer:
		h.handleWebRTCOffer(msg.Client, message.Payload)

	case models.MsgTypeWebRTCAnswer:
		h.handleWebRTCAnswer(msg.Client, message.Payload)

	case models.MsgTypeICE:
		h.handleICE(msg.Client, message.Payload)

	case models.MsgTypeEndCall:
		h.handleEndCall(msg.Client, message.Payload)

	case models.MsgTypeMuteState:
		h.handleMuteState(msg.Client, message.Payload)

	case models.MsgTypeReport:
		h.handleReport(msg.Client, message.Payload)

	case models.MsgTypeBlockUser:
		h.handleBlockUser(msg.Client, message.Payload)

	case models.MsgTypeFcmToken:
		h.handleFcmToken(msg.Client, message.Payload)

	default:
		log.Printf("⚠️ Unknown message type from %s: %s", msg.Client.userID, message.Type)
	}
}

// handlePing responds to ping with pong
func (h *Hub) handlePing(client *Client) {
	h.sendToClient(client.userID, models.Message{Type: models.MsgTypePong})
}

// turnServersFor builds the ICE server list for one peer.
//
// STUN is always offered; TURN only when a shared secret is configured. With no
// secret there is nothing honest to send: an empty secret is still a secret an
// attacker can guess, and coturn would reject whatever we minted with it. Offering
// STUN alone degrades to direct connections only — calls between peers behind
// symmetric NAT will fail, which is visible and correct, rather than failing later
// with a credential error nobody can read.
// TurnServersFor is turnServersFor, exported for the matcher.
//
// The matcher lives in another package and builds its own matchMade payloads, so
// without this it had no way to reach the credential minting and shipped a hardcoded
// STUN-only list instead. Both paths must hand peers the same thing: a matchMade
// without a TURN server is a call that fails for every pair of peers who cannot reach
// each other directly.
func (h *Hub) TurnServersFor(userID string) []models.TurnServer {
	return h.turnServersFor(userID)
}

func (h *Hub) turnServersFor(userID string) []models.TurnServer {
	stun := models.TurnServer{URLs: []string{"stun:stun.l.google.com:19302"}}

	if h.turnSecret == "" {
		log.Printf("   ⚠️ TURN_STATIC_AUTH_SECRET is unset — offering STUN only, relayed calls will not work")
		return []models.TurnServer{stun}
	}

	creds := turn.Mint(h.turnSecret, userID, h.turnTTL, time.Now())
	return []models.TurnServer{
		{
			URLs:       []string{h.turnURL},
			Username:   creds.Username,
			Credential: creds.Credential,
		},
		stun,
	}
}

// handleRegister handles client registration
func (h *Hub) handleRegister(client *Client, payload interface{}) {
	log.Printf("═══════════════════════════════════════════════════")
	log.Printf("📝 handleRegister CALLED")
	log.Printf("   userID: %s", client.userID)
	log.Printf("   payload: %+v", payload)

	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		log.Printf("   ❌ Invalid payload type: %T", payload)
		h.sendError(client, "invalidPayload", "Invalid register payload")
		return
	}

	role, _ := payloadMap["role"].(string)
	log.Printf("   role: %s", role)
	log.Printf("   ✅ Client %s registered as %s", client.userID, role)
	log.Printf("═══════════════════════════════════════════════════")

	// Send registration confirmation
	h.sendToClient(client.userID, models.Message{
		Type: models.MsgTypeRegistered,
		Payload: map[string]interface{}{
			"userId": client.userID,
			"role":   role,
		},
	})
}

// handleShareRequest handles a sharer submitting a share request
func (h *Hub) handleShareRequest(client *Client, payload interface{}) {
	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		h.sendError(client, "invalidPayload", "Invalid share request payload")
		return
	}

	ctx := context.Background()

	// Parse share request details
	topic, _ := payloadMap["topic"].(string)
	tone, _ := payloadMap["tone"].(string)
	intent, _ := payloadMap["intent"].(string)
	// Duration comes straight off the wire and was never checked. The app offers 5,
	// 10, 15 and 30 (SelectDurationScreen.kt:42-45, 30 being the premium tier), so
	// anything outside that is either a client bug or a crafted message.
	//
	// It matters more than it looks. The client's countdown is
	// `remainingSeconds = durationMinutes * 60`, and the timer is
	// `while (remainingSeconds > 0) { ... }` followed unconditionally by endCall()
	// (InCallScreen.kt:203-215). A zero or negative duration skips the loop entirely
	// and ends the call on the first frame — indistinguishable, from the outside, from
	// the missing-TURN failure, and it would have been diagnosed as the same bug.
	// Clamping here fixes it for every client at once, including ones already
	// installed.
	duration := defaultDurationMinutes
	if d, ok := payloadMap["duration"].(float64); ok {
		duration = int(d)
	}
	if clamped := clampDuration(duration); clamped != duration {
		log.Printf("   ⚠️ duration %d outside [%d,%d] — clamping to %d",
			duration, minDurationMinutes, maxDurationMinutes, clamped)
		duration = clamped
	}

	// Quiet Mode. Normalized once, here, so no later reader has to decide what an
	// unrecognised string means — and so a share already sitting in Redis from before
	// this field existed reads back as voice rather than as "".
	mode := models.CallModeVoice
	if m, ok := payloadMap["mode"].(string); ok {
		mode = models.NormalizeCallMode(m)
		if mode != models.CallMode(m) {
			log.Printf("   ⚠️ unrecognised mode %q — treating as %s", m, mode)
		}
	}

	// Remove sharer from available listeners (they can't listen while sharing)
	h.redis.RemoveAvailableListener(ctx, client.userID)
	log.Printf("📴 Removed sharer %s from available listeners", client.userID)

	// Create share request
	shareID := generateUUID()
	share := models.ShareRequest{
		ID:              shareID,
		SharerID:        client.userID,
		Topic:           topic,
		Tone:            tone,
		PreviewText:     intent,
		DurationMinutes: duration,
		Mode:            mode,
		CreatedAt:       time.Now(),
		ExpiresAt:       time.Now().Add(5 * time.Minute), // Share expires in 5 minutes
		RetryCount:      0,
	}

	// Store share in Redis
	shareData, _ := json.Marshal(share)
	if err := h.redis.SetShare(ctx, shareID, shareData); err != nil {
		log.Printf("❌ Failed to store share %s: %v", shareID, err)
		h.sendError(client, "redisError", "Failed to create share")
		return
	}

	// Add to share queue
	if err := h.redis.AddToShareQueue(ctx, shareID, float64(share.CreatedAt.Unix())); err != nil {
		log.Printf("❌ Failed to queue share %s: %v", shareID, err)
		h.sendError(client, "redisError", "Failed to queue share")
		return
	}

	log.Printf("📤 Share request %s from %s queued (topic: %s, mode: %s)", shareID, client.userID, topic, mode)

	// Confirm share is queued
	h.sendToClient(client.userID, models.Message{
		Type: models.MsgTypeShareQueued,
		Payload: map[string]interface{}{
			"shareId": shareID,
			"status":  "queued",
		},
	})
}

// handleCancelShare handles cancellation of a pending share
func (h *Hub) handleCancelShare(client *Client, payload interface{}) {
	log.Printf("🚫 Share cancellation requested by %s", client.userID)

	ctx := context.Background()

	// Find and remove all shares by this user from the queue
	// First, get all shares in queue to find ones belonging to this user
	shares, err := h.redis.ZRange(ctx, redisClient.KeyShareQueue, 0, -1).Result()
	if err != nil {
		log.Printf("⚠️ Error getting share queue: %v", err)
		return
	}

	cancelledCount := 0
	for _, shareID := range shares {
		// Get share details to check if it belongs to this user
		shareJSON, err := h.redis.GetShare(ctx, shareID)
		if err != nil {
			continue
		}

		var share models.ShareRequest
		if err := json.Unmarshal([]byte(shareJSON), &share); err != nil {
			continue
		}

		// If this share belongs to the requesting user, remove it
		if share.SharerID == client.userID {
			// Remove from queue
			h.redis.ZRem(ctx, redisClient.KeyShareQueue, shareID)
			// Delete share data
			h.redis.DeleteShare(ctx, shareID)
			cancelledCount++
			log.Printf("🗑️ Cancelled share %s", shareID)
		}
	}

	// Re-add user to available listeners (they're no longer sharing)
	if h.IsClientConnected(client.userID) {
		h.redis.AddAvailableListener(ctx, client.userID)
		log.Printf("📡 Re-added %s to available listeners after cancel", client.userID)
	}

	log.Printf("✅ Cancelled %d share(s) for %s", cancelledCount, client.userID)

	// Send confirmation to client
	h.sendToClient(client.userID, models.Message{
		Type: "shareCancelled",
		Payload: map[string]interface{}{
			"cancelledCount": cancelledCount,
		},
	})
}

// handleAvailability updates listener availability
func (h *Hub) handleAvailability(client *Client, payload interface{}) {
	// Parse payload
	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		h.sendError(client, "invalidPayload", "Invalid availability payload")
		return
	}

	// Get availability status - check "available" (from Android client) or "isAvailable" (standard camelCase)
	isAvailable := false
	if avail, ok := payloadMap["available"].(bool); ok {
		isAvailable = avail
	} else if avail, ok := payloadMap["isAvailable"].(bool); ok {
		isAvailable = avail
	}

	// Which call modes this build can actually hold. Absent on every client released
	// before Quiet Mode, which is exactly how those clients stay out of text matches.
	supportsText := false
	if modes, ok := payloadMap["modes"].([]interface{}); ok {
		for _, m := range modes {
			if s, ok := m.(string); ok && models.NormalizeCallMode(s) == models.CallModeText {
				supportsText = true
				break
			}
		}
	}

	ctx := context.Background()

	if err := h.redis.SetListenerTextCapable(ctx, client.userID, supportsText); err != nil {
		// Not fatal. Failing closed here costs this listener text matches until their
		// next availability message; failing the whole call would cost them voice too.
		log.Printf("⚠️ Could not record text capability for %s: %v", client.userID, err)
	}

	if isAvailable {
		// Add to available listeners set
		if err := h.redis.AddAvailableListener(ctx, client.userID); err != nil {
			log.Printf("❌ Failed to add listener %s to available set: %v", client.userID, err)
			h.sendError(client, "redisError", "Failed to update availability")
			return
		}
		log.Printf("📡 Listener %s is now AVAILABLE", client.userID)
	} else {
		// Remove from available listeners set
		if err := h.redis.RemoveAvailableListener(ctx, client.userID); err != nil {
			log.Printf("❌ Failed to remove listener %s from available set: %v", client.userID, err)
		}
		log.Printf("📡 Listener %s is now UNAVAILABLE", client.userID)
	}

	// Send confirmation back to client
	h.sendToClient(client.userID, models.Message{
		Type: "availabilityConfirmed",
		Payload: map[string]interface{}{
			"available":    isAvailable,
			"supportsText": supportsText,
		},
	})
}

// handlePreviewAccept processes listener accepting a preview
func (h *Hub) handlePreviewAccept(client *Client, payload interface{}) {
	log.Printf("✅ Preview accepted by %s", client.userID)

	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		h.sendError(client, "invalidPayload", "Invalid preview accept payload")
		return
	}

	shareID, _ := payloadMap["shareId"].(string)
	log.Printf("═══════════════════════════════════════════════════")
	log.Printf("✅ handlePreviewAccept")
	log.Printf("   listenerID: %s", client.userID)
	log.Printf("   shareID: %s", shareID)

	if shareID == "" {
		log.Printf("   ❌ shareID is empty!")
		h.sendError(client, "missingShareId", "Share ID is required")
		return
	}

	ctx := context.Background()

	// Get share details from Redis
	log.Printf("   📥 Getting share from Redis...")
	shareJSON, err := h.redis.GetShare(ctx, shareID)
	if err != nil {
		log.Printf("   ❌ Failed to get share %s: %v", shareID, err)
		h.sendError(client, "shareNotFound", "Share not found or expired")
		return
	}
	log.Printf("   ✓ Got share data")

	var share models.ShareRequest
	if err := json.Unmarshal([]byte(shareJSON), &share); err != nil {
		log.Printf("   ❌ Failed to parse share %s: %v", shareID, err)
		h.sendError(client, "invalidShare", "Invalid share data")
		return
	}
	log.Printf("   ✓ Parsed share: sharerID=%s, topic=%s", share.SharerID, share.Topic)

	// The two peers must be two people. The matcher refuses to offer a share to its
	// own sharer (internal/matching/matcher.go findListener, "is the sharer"), but
	// this is the only place a call is actually created and it took the accepting
	// socket on trust — and the sharer's own client is handed this shareId in the
	// shareQueued reply above, so replaying it needs nothing it does not already have.
	//
	// Checked before anything is mutated: past this point the share is deleted and the
	// accepting user is pulled from the available set, so a self-accept would also
	// destroy a share no real listener had yet been offered.
	if share.SharerID == client.userID {
		log.Printf("   ❌ %s tried to accept its own share %s — refusing", client.userID, shareID)
		log.Printf("═══════════════════════════════════════════════════")
		h.sendError(client, "selfMatch", "You cannot accept your own share")
		return
	}

	// Create a call ID
	callID := generateUUID()
	log.Printf("   📞 Generated callID: %s", callID)

	// Remove listener from available set (they're now in a call)
	log.Printf("   📴 Removing listener from available set...")
	h.redis.RemoveAvailableListener(ctx, client.userID)

	// Delete the share from Redis (it's been matched)
	log.Printf("   🗑️ Deleting share from Redis...")
	h.redis.DeleteShare(ctx, shareID)

	log.Printf("   📞 Creating call between sharer %s and listener %s", share.SharerID, client.userID)

	// Short-lived TURN credentials, minted per peer.
	//
	// Each side gets its own: the username carries the account id, so an allocation
	// in coturn's log can be traced back to whoever made it. They used to share one
	// static username and password that never expired — and which coturn rejected
	// anyway, because use-auth-secret mode ignores static user entries.
	log.Printf("   🔧 TURN URL: %s", h.turnURL)
	listenerTurn := h.turnServersFor(client.userID)
	sharerTurn := h.turnServersFor(share.SharerID)

	activeCall := models.ActiveCall{
		ID:         callID,
		ShareID:    shareID,
		SharerID:   share.SharerID,
		ListenerID: client.userID,
		StartedAt:  time.Now(),
		Status:     "active",
		Mode:       share.CallMode(),
	}

	// Built by a pure function so the payload can be asserted on without a hub and
	// two live sockets — see match_made.go. Both sides get the same topic, intent,
	// duration and mode; only the role and the TURN credential differ.
	sharerMsg, listenerMsg := buildMatchMadeMessages(&activeCall, &share, sharerTurn, listenerTurn)

	log.Printf("   📤 Sending matchMade to LISTENER %s (mode: %s)...", client.userID, share.CallMode())
	h.sendToClient(client.userID, listenerMsg)
	log.Printf("   ✓ Sent matchMade to listener")

	log.Printf("   📤 Sending matchMade to SHARER %s...", share.SharerID)
	h.sendToClient(share.SharerID, sharerMsg)
	log.Printf("   ✓ Sent matchMade to sharer")

	// Store the active call in Redis for later use (forwarding WebRTC signals)
	log.Printf("   💾 Storing active call in Redis...")
	callData, _ := json.Marshal(activeCall)
	h.redis.SetCall(ctx, callID, callData, activeCall.CallMode())

	// Also store user->call mapping for easy lookup.
	//
	// Through SetUserCall, so the pair carries the expiry its mode calls for.
	// These two lines used to hand-build the key and pass expiration 0, which is how
	// user_call: outlived every call that did not end in a clean hang-up — the exact
	// leak the TTLs were added to close, left open because only the delete side was
	// converted.
	h.redis.SetUserCall(ctx, share.SharerID, callID, activeCall.CallMode())
	h.redis.SetUserCall(ctx, client.userID, callID, activeCall.CallMode())
	log.Printf("   ✓ Call stored in Redis")

	log.Printf("═══════════════════════════════════════════════════")
	log.Printf("✅ Call %s created successfully!", callID)
}

// handlePreviewDecline processes listener declining a preview
func (h *Hub) handlePreviewDecline(client *Client, payload interface{}) {
	log.Printf("❌ Preview declined by %s", client.userID)

	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		return
	}

	shareID, _ := payloadMap["shareId"].(string)
	if shareID == "" {
		return
	}

	ctx := context.Background()

	// Get share details
	shareJSON, err := h.redis.GetShare(ctx, shareID)
	if err != nil {
		log.Printf("⚠️ Share %s not found (may have expired)", shareID)
		return
	}

	var share models.ShareRequest
	if err := json.Unmarshal([]byte(shareJSON), &share); err != nil {
		return
	}

	// Record that this listener declined this share (prevents re-matching)
	if err := h.redis.AddDeclinedListener(ctx, shareID, client.userID); err != nil {
		log.Printf("⚠️ Failed to record declined listener: %v", err)
	}

	// Re-queue the share so matcher can find next listener
	h.redis.AddToShareQueue(ctx, shareID, float64(share.CreatedAt.Unix()))
	log.Printf("🔄 Re-queued share %s to find next listener", shareID)
}

// handleWebRTCOffer forwards SDP offer to peer
func (h *Hub) handleWebRTCOffer(client *Client, payload interface{}) {
	h.forwardSignal(client, models.MsgTypeWebRTCOffer, payload)
}

// handleWebRTCAnswer forwards SDP answer to peer
func (h *Hub) handleWebRTCAnswer(client *Client, payload interface{}) {
	h.forwardSignal(client, models.MsgTypeWebRTCAnswer, payload)
}

// handleICE forwards ICE candidate to peer
func (h *Hub) handleICE(client *Client, payload interface{}) {
	h.forwardSignal(client, models.MsgTypeICE, payload)
}

// handleEndCall processes call end request
func (h *Hub) handleEndCall(client *Client, payload interface{}) {
	log.Printf("═══════════════════════════════════════════════════")
	log.Printf("📞 handleEndCall CALLED")
	log.Printf("   userID: %s", client.userID)
	log.Printf("   payload: %+v", payload)

	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		log.Printf("   ❌ Invalid payload type")
		h.sendError(client, "invalidPayload", "Invalid end call payload")
		return
	}

	// Try both camelCase and snake_case for callId
	callID, _ := payloadMap["callId"].(string)
	log.Printf("   callID: %s", callID)

	if callID == "" {
		log.Printf("   ❌ Missing callId!")
		h.sendError(client, "missingCallId", "Call ID is required")
		return
	}

	ctx := context.Background()

	// Get call details from Redis
	log.Printf("   📥 Getting call from Redis...")
	callJSON, err := h.redis.GetCall(ctx, callID)
	if err != nil || callJSON == "" {
		log.Printf("   ⚠️ Call %s not found (may have already ended)", callID)
		log.Printf("═══════════════════════════════════════════════════")
		return
	}
	log.Printf("   ✓ Got call data")

	var call models.ActiveCall
	if err := json.Unmarshal([]byte(callJSON), &call); err != nil {
		log.Printf("   ❌ Failed to parse call %s: %v", callID, err)
		return
	}
	log.Printf("   ✓ Parsed call: sharerID=%s, listenerID=%s", call.SharerID, call.ListenerID)

	// Determine who is ending the call and who the peer is
	var endedBy string
	var peerID string
	if client.userID == call.SharerID {
		endedBy = "sharer"
		peerID = call.ListenerID
		log.Printf("   Ended by: SHARER, peer: %s", peerID)
	} else if client.userID == call.ListenerID {
		endedBy = "listener"
		peerID = call.SharerID
		log.Printf("   Ended by: LISTENER, peer: %s", peerID)
	} else {
		log.Printf("   ❌ User %s is not part of call %s", client.userID, callID)
		h.sendError(client, "notInCall", "You are not part of this call")
		return
	}

	// Get optional reason
	reason, _ := payloadMap["reason"].(string)
	log.Printf("   reason: %s", reason)

	// Calculate call duration
	duration := int(time.Since(call.StartedAt).Seconds())
	log.Printf("   duration: %d seconds", duration)

	// Create call ended payload
	callEndedPayload := models.CallEndedPayload{
		CallID:   callID,
		EndedBy:  endedBy,
		Reason:   reason,
		Duration: duration,
	}

	// Notify the peer that the call has ended
	log.Printf("   📤 Sending callEnded to peer %s...", peerID)
	h.sendToClient(peerID, models.Message{
		Type:    models.MsgTypeCallEnded,
		Payload: callEndedPayload,
	})
	log.Printf("   ✓ Sent callEnded to peer")

	// Also send confirmation to the client who ended the call
	h.sendToClient(client.userID, models.Message{
		Type:    models.MsgTypeCallEnded,
		Payload: callEndedPayload,
	})
	log.Printf("📤 Sent call_ended confirmation to %s", client.userID)

	// Clean up Redis. Through the typed helpers rather than hand-built key strings:
	// these literals were a second copy of the prefixes in internal/redis, and a
	// rename there would have left them pointing at keys that no longer exist, with
	// the leak showing up only as slow Redis growth.
	h.redis.DeleteCall(ctx, callID)
	h.redis.DeleteUserCall(ctx, call.SharerID)
	h.redis.DeleteUserCall(ctx, call.ListenerID)

	// Re-add the LISTENER to available set (they can accept new calls)
	// Note: The listener is the one who was waiting to receive calls
	if h.IsClientConnected(call.ListenerID) {
		h.redis.AddAvailableListener(ctx, call.ListenerID)
		log.Printf("   ✅ Re-added listener %s to available set", call.ListenerID)
	} else {
		log.Printf("   ⚠️ Listener %s not connected, not re-adding to available set", call.ListenerID)
	}

	log.Printf("✅ Call %s ended by %s (duration: %ds)", callID, endedBy, duration)
	log.Printf("═══════════════════════════════════════════════════")
}

// handleMuteState forwards mute state to the peer
func (h *Hub) handleMuteState(client *Client, payload interface{}) {
	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		h.sendError(client, "invalidPayload", "Invalid mute state payload")
		return
	}

	callID, _ := payloadMap["callId"].(string)
	if callID == "" {
		return
	}

	muted, _ := payloadMap["muted"].(bool)

	ctx := context.Background()

	// Get call details from Redis to find peer
	callJSON, err := h.redis.GetCall(ctx, callID)
	if err != nil || callJSON == "" {
		return
	}

	var call models.ActiveCall
	if err := json.Unmarshal([]byte(callJSON), &call); err != nil {
		return
	}

	// Determine the peer
	var peerID string
	if client.userID == call.SharerID {
		peerID = call.ListenerID
	} else if client.userID == call.ListenerID {
		peerID = call.SharerID
	} else {
		return
	}

	// Forward mute state to peer
	h.sendToClient(peerID, models.Message{
		Type: models.MsgTypeRemoteMuteState,
		Payload: map[string]interface{}{
			"callId": callID,
			"muted":  muted,
		},
	})
	log.Printf("📤 Forwarded mute state from %s to %s (muted: %v)", client.userID, peerID, muted)
}

// forwardSignal forwards a signaling message to the peer in the same call
func (h *Hub) forwardSignal(client *Client, msgType models.MessageType, payload interface{}) {
	log.Printf("🔄 forwardSignal: type=%s, from=%s", msgType, client.userID)

	// Extract call ID from payload
	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		log.Printf("   ❌ Invalid payload type: %T", payload)
		h.sendError(client, "invalidPayload", "Invalid signal payload")
		return
	}

	// Use camelCase for callId
	callID, _ := payloadMap["callId"].(string)
	log.Printf("   callID: %s", callID)

	if callID == "" {
		log.Printf("   ❌ Missing callId in %s from %s", msgType, client.userID)
		h.sendError(client, "missingCallId", "Call ID is required")
		return
	}

	ctx := context.Background()

	// Get call details from Redis to find peer
	callJSON, err := h.redis.GetCall(ctx, callID)
	if err != nil || callJSON == "" {
		log.Printf("   ❌ Call %s not found for %s signal", callID, msgType)
		h.sendError(client, "callNotFound", "Call not found")
		return
	}

	var call models.ActiveCall
	if err := json.Unmarshal([]byte(callJSON), &call); err != nil {
		log.Printf("   ❌ Failed to parse call %s: %v", callID, err)
		h.sendError(client, "invalidCall", "Invalid call data")
		return
	}

	// Determine the peer (the other participant in the call)
	var peerID string
	if client.userID == call.SharerID {
		peerID = call.ListenerID
	} else if client.userID == call.ListenerID {
		peerID = call.SharerID
	} else {
		log.Printf("   ❌ User %s is not part of call %s", client.userID, callID)
		h.sendError(client, "notInCall", "You are not part of this call")
		return
	}
	log.Printf("   peerID: %s", peerID)

	// Forward the message to the peer
	success := h.sendToClient(peerID, models.Message{
		Type:    msgType,
		Payload: payloadMap,
	})

	if success {
		log.Printf("   ✅ Forwarded %s from %s to %s", msgType, client.userID, peerID)
	} else {
		log.Printf("   ❌ Failed to forward %s to %s (not connected?)", msgType, peerID)
	}
}

// SendToClient sends a message to a specific client
func (h *Hub) sendToClient(userID string, msg models.Message) bool {
	h.mu.RLock()
	client, ok := h.clients[userID]
	h.mu.RUnlock()

	if !ok {
		return false
	}

	data, err := json.Marshal(msg)
	if err != nil {
		return false
	}

	select {
	case <-client.closing:
		// Registered but on its way out. Saying so beats queueing into a buffer
		// that WritePump has already stopped draining.
		log.Printf("❌ DROPPED %s for %s: connection is closing", msg.Type, userID)
		return false
	default:
	}

	select {
	case client.send <- data:
		return true
	default:
		// Sixteen of this function's seventeen callers ignore the result, so a drop
		// that is not logged here is a drop nobody ever learns about: an SDP answer
		// or an ICE candidate vanishes and the call just fails to connect, with
		// nothing in any log to say why. The buffer is 256 frames and a call uses a
		// few dozen, so reaching this means the socket is wedged, not busy.
		log.Printf("❌ DROPPED %s for %s: send buffer full (%d queued)",
			msg.Type, userID, len(client.send))
		return false
	}
}

// SendToClient is the exported version
func (h *Hub) SendToClient(userID string, msg models.Message) bool {
	return h.sendToClient(userID, msg)
}

// sendError sends an error message to a client
func (h *Hub) sendError(client *Client, code, message string) {
	h.sendToClient(client.userID, models.Message{
		Type: models.MsgTypeError,
		Payload: models.ErrorPayload{
			Code:    code,
			Message: message,
		},
	})
}

// RegisterClient registers a new client connection
func (h *Hub) RegisterClient(conn *websocket.Conn, userID string) *Client {
	client := &Client{
		hub:     h,
		conn:    conn,
		send:    make(chan []byte, 256),
		closing: make(chan struct{}),
		userID:  userID,
	}

	h.register <- client

	// Send connected confirmation to the client
	go func() {
		// Small delay to ensure client is fully registered
		time.Sleep(50 * time.Millisecond)
		h.sendToClient(userID, models.Message{
			Type: "connected",
			Payload: map[string]interface{}{
				"clientId": userID,
				"message":  "Connected to Ongero signaling server",
			},
		})
	}()

	return client
}

// IsClientConnected checks if a client is connected
func (h *Hub) IsClientConnected(userID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	_, ok := h.clients[userID]
	return ok
}

// GetConnectedCount returns the number of connected clients
func (h *Hub) GetConnectedCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.clients)
}

// ReadPump pumps messages from the WebSocket connection to the hub
func (c *Client) ReadPump() {
	defer func() {
		c.hub.unregister <- c
		c.conn.Close()
	}()

	c.conn.SetReadLimit(maxMessageSize)
	c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.conn.SetPongHandler(func(string) error {
		c.conn.SetReadDeadline(time.Now().Add(pongWait))
		return nil
	})

	for {
		_, message, err := c.conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
				log.Printf("❌ WebSocket error for %s: %v", c.userID, err)
			}
			break
		}

		c.hub.broadcast <- &ClientMessage{
			Client:  c,
			Message: message,
		}
	}
}

// WritePump pumps messages from the hub to the WebSocket connection
func (c *Client) WritePump() {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		c.conn.Close()
	}()

	for {
		select {
		case <-c.closing:
			// The hub is done with this connection. The deferred conn.Close() below
			// is what actually tears the socket down.
			c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			c.conn.WriteMessage(websocket.CloseMessage, []byte{})
			return

		case message := <-c.send:
			c.conn.SetWriteDeadline(time.Now().Add(writeWait))

			// Send this message
			if err := c.conn.WriteMessage(websocket.TextMessage, message); err != nil {
				return
			}

			// Send any additional queued messages as separate frames
			n := len(c.send)
			for i := 0; i < n; i++ {
				msg := <-c.send
				if err := c.conn.WriteMessage(websocket.TextMessage, msg); err != nil {
					return
				}
			}

		case <-ticker.C:
			c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

// handleReport handles user reports
func (h *Hub) handleReport(client *Client, payload interface{}) {
	log.Printf("═══════════════════════════════════════════════════")
	log.Printf("🚨 handleReport CALLED")
	log.Printf("   reporterID: %s", client.userID)
	log.Printf("   payload: %+v", payload)

	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		log.Printf("   ❌ Invalid payload type: %T", payload)
		h.sendError(client, "invalidPayload", "Invalid report payload")
		return
	}

	callID, _ := payloadMap["callId"].(string)
	reason, _ := payloadMap["reason"].(string)
	details, _ := payloadMap["details"].(string)
	blockUser, _ := payloadMap["blockUser"].(bool)

	log.Printf("   callID: %s", callID)
	log.Printf("   reason: %s", reason)
	log.Printf("   details: %s", details)
	log.Printf("   blockUser: %v", blockUser)

	// Get the call info to find the reported user
	ctx := context.Background()
	callData, err := h.redis.GetActiveCall(ctx, callID)
	if err != nil {
		log.Printf("   ⚠️ Could not find call data for callId: %s (may have already ended)", callID)
	}

	// Who was reported is the OTHER side of this call — which first requires that the
	// reporter is one of the two sides at all.
	//
	// This was a bare if/else on the sharer, so every sender who was not the sharer
	// was attributed as reporting the sharer, third parties included. A callId is not
	// a secret: it is in both peers' matchMade payloads and in a log line below, and
	// anyone holding one could manufacture a report naming that call's sharer plus a
	// block against them. Both are written without expiry (internal/redis/client.go
	// StoreReport and BlockUser), and under owner decision D7 the report is meant to
	// outlive both accounts — so a misattribution here is one the misattributed
	// person can never get removed. The same three-way resolution forwardSignal,
	// handleEndCall and handleMuteState already use.
	//
	// A nil callData is NOT an attack and is still accepted: the report screen is
	// reached after the call ends, and handleEndCall has already deleted the record
	// by then. With no record there is no pair to check against, so the report is
	// stored with no reported user and no block, exactly as before.
	var reportedUserID string
	if callData != nil {
		switch client.userID {
		case callData.SharerID:
			reportedUserID = callData.ListenerID
		case callData.ListenerID:
			reportedUserID = callData.SharerID
		default:
			log.Printf("   ❌ Reporter %s is not part of call %s — refusing", client.userID, callID)
			log.Printf("═══════════════════════════════════════════════════")
			h.sendError(client, "notInCall", "You are not part of this call")
			return
		}
		log.Printf("   reportedUserID: %s", reportedUserID)
	}

	// Store the report in Redis
	report := models.Report{
		ID:          generateUUID(),
		ReporterID:  client.userID,
		ReportedID:  reportedUserID,
		CallID:      callID,
		Reason:      reason,
		Details:     details,
		BlockedUser: blockUser,
		CreatedAt:   time.Now(),
	}

	err = h.redis.StoreReport(ctx, report)
	if err != nil {
		log.Printf("   ❌ Failed to store report: %v", err)
	} else {
		log.Printf("   ✅ Report stored with ID: %s", report.ID)
	}

	// If user wants to block, add to blocked list
	if blockUser && reportedUserID != "" {
		err = h.redis.BlockUser(ctx, client.userID, reportedUserID)
		if err != nil {
			log.Printf("   ❌ Failed to block user: %v", err)
		} else {
			log.Printf("   ✅ User %s blocked by %s", reportedUserID, client.userID)
		}
	}

	// Send confirmation
	h.sendToClient(client.userID, models.Message{
		Type: models.MsgTypeReportReceived,
		Payload: map[string]interface{}{
			"reportId":    report.ID,
			"message":     "Report received. Thank you for helping keep Ongero safe.",
			"userBlocked": blockUser,
		},
	})

	log.Printf("   ✅ Report handled successfully")
	log.Printf("═══════════════════════════════════════════════════")
}

// handleBlockUser handles user blocking
func (h *Hub) handleBlockUser(client *Client, payload interface{}) {
	log.Printf("═══════════════════════════════════════════════════")
	log.Printf("🚫 handleBlockUser CALLED")
	log.Printf("   blockerID: %s", client.userID)
	log.Printf("   payload: %+v", payload)

	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		log.Printf("   ❌ Invalid payload type: %T", payload)
		h.sendError(client, "invalidPayload", "Invalid blockUser payload")
		return
	}

	userIDToBlock, _ := payloadMap["userId"].(string)
	if userIDToBlock == "" {
		log.Printf("   ❌ No userId provided")
		h.sendError(client, "invalidPayload", "userId is required")
		return
	}

	log.Printf("   userIDToBlock: %s", userIDToBlock)

	ctx := context.Background()
	err := h.redis.BlockUser(ctx, client.userID, userIDToBlock)
	if err != nil {
		log.Printf("   ❌ Failed to block user: %v", err)
		h.sendError(client, "blockFailed", "Failed to block user")
		return
	}

	h.sendToClient(client.userID, models.Message{
		Type: models.MsgTypeUserBlocked,
		Payload: map[string]interface{}{
			"userId":  userIDToBlock,
			"message": "User has been blocked",
		},
	})

	log.Printf("   ✅ User %s blocked by %s", userIDToBlock, client.userID)
	log.Printf("═══════════════════════════════════════════════════")
}

// handleFcmToken handles FCM token registration for push notifications
func (h *Hub) handleFcmToken(client *Client, payload interface{}) {
	log.Printf("═══════════════════════════════════════════════════")
	log.Printf("🔑 handleFcmToken CALLED")
	log.Printf("   userID: %s", client.userID)

	payloadMap, ok := payload.(map[string]interface{})
	if !ok {
		log.Printf("   ❌ Invalid payload type: %T", payload)
		h.sendError(client, "invalidPayload", "Invalid fcmToken payload")
		return
	}

	token, _ := payloadMap["token"].(string)
	if token == "" {
		log.Printf("   ❌ No token provided")
		h.sendError(client, "invalidPayload", "token is required")
		return
	}

	log.Printf("   token: %s", redactToken(token))

	ctx := context.Background()
	err := h.redis.SetFcmToken(ctx, client.userID, token)
	if err != nil {
		log.Printf("   ❌ Failed to store FCM token: %v", err)
		h.sendError(client, "tokenFailed", "Failed to store FCM token")
		return
	}

	log.Printf("   ✅ FCM token stored for user %s", client.userID)
	log.Printf("═══════════════════════════════════════════════════")
}
