package handlers

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"time"

	"github.com/gorilla/websocket"
	"github.com/ongero/ws-signaling/internal/auth"
	"github.com/ongero/ws-signaling/internal/hub"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  1024,
	WriteBufferSize: 1024,
	CheckOrigin: func(r *http.Request) bool {
		// In production, validate origin
		return true
	},
}

// DeletedAccounts answers whether a user id belongs to an account that has been
// deleted. Satisfied by *redis.Client; an interface so the admission tests can
// drive both answers, and both failures, without a hub.
type DeletedAccounts interface {
	IsAccountDeleted(ctx context.Context, userID string) (bool, error)
}

// WebSocketHandler handles WebSocket connections
type WebSocketHandler struct {
	hub             *hub.Hub
	jwtValidator    *auth.JWTValidator
	deletedAccounts DeletedAccounts
}

// NewWebSocketHandler creates a new WebSocket handler.
//
// deletedAccounts must not be nil: it is the only thing standing between an
// already-issued token and a deleted account rejoining the matching pool, and a
// nil-means-skip default is how that guard would quietly stop guarding.
func NewWebSocketHandler(h *hub.Hub, jwtValidator *auth.JWTValidator, deletedAccounts DeletedAccounts) *WebSocketHandler {
	if deletedAccounts == nil {
		panic("handlers: NewWebSocketHandler requires a DeletedAccounts store")
	}
	return &WebSocketHandler{
		hub:             h,
		jwtValidator:    jwtValidator,
		deletedAccounts: deletedAccounts,
	}
}

// Handle authenticates the caller, then upgrades HTTP to WebSocket and registers
// the client.
//
// Every client admitted to the hub MUST carry a cryptographically valid,
// unexpired JWT with a non-empty subject. Authentication failures are refused
// with 401 and are never downgraded to an anonymous identity: an anonymous
// identity here would let an unauthenticated caller enter the matching pool and
// be paired with a real user.
//
// The 401 body is deliberately generic; the specific reason is logged
// server-side only.
func (h *WebSocketHandler) Handle(w http.ResponseWriter, r *http.Request) {
	// Get token from query parameter or header
	token := r.URL.Query().Get("token")
	if token == "" {
		token = r.Header.Get("Authorization")
	}

	if token == "" {
		log.Printf("🚫 WebSocket rejected: no token presented")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	claims, err := h.jwtValidator.ValidateToken(token)
	if err != nil {
		log.Printf("🚫 WebSocket rejected: invalid token: %v", err)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	userID := claims.GetUserID()
	if userID == "" {
		log.Printf("🚫 WebSocket rejected: token carries no subject")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	// A VALID TOKEN IS NOT PROOF THE ACCOUNT STILL EXISTS. Nothing on this path
	// reads Postgres, so an access token outlives the row it names by up to
	// JWT_EXPIRES_IN. Admitting that subject would let a deleted account re-enter
	// the listener pool — and account deletion has just removed the blocks that
	// were keeping it away from the people who blocked it, so the pairing it would
	// previously have been skipped for is now allowed. Refuse it.
	//
	// FAIL CLOSED on a Redis error, which is the unusual direction for an
	// availability check and is deliberate. This service cannot do anything
	// without Redis — the matcher reads its listener set from it — so a client
	// admitted during a Redis outage could not be matched regardless, and
	// rejecting it costs a connection that had no use. Treating a timeout as
	// "probably fine" is exactly the hole this closes.
	deleted, err := h.deletedAccounts.IsAccountDeleted(r.Context(), userID)
	if err != nil {
		log.Printf("🚫 WebSocket rejected: could not check deletion tombstone for %s: %v", userID, err)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if deleted {
		log.Printf("🚫 WebSocket rejected: account %s was deleted; its token has not expired yet", userID)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	// Upgrade to WebSocket
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("❌ WebSocket upgrade failed: %v", err)
		return
	}

	// Register client with hub
	client := h.hub.RegisterClient(conn, userID)

	// Start read/write pumps
	go client.WritePump()
	go client.ReadPump()

	log.Printf("✅ WebSocket connected: %s", userID)
}

// HealthHandler returns server health status
func HealthHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)

	// A health response whose timestamp is the empty string is indistinguishable from a
	// cached or replayed one: it tells a reader nothing about WHEN the service answered.
	// rest-api's /api/v1/health already returns a real instant, and deploy/verify.sh
	// reads both, so the two should be comparable.
	response := map[string]interface{}{
		"status":    "ok",
		"service":   "ws-signaling",
		"timestamp": time.Now().UTC().Format(time.RFC3339),
	}

	json.NewEncoder(w).Encode(response)
}
