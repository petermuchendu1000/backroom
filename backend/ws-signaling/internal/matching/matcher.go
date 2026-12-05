package matching

import (
	"context"
	"encoding/json"
	"log"
	"time"

	"github.com/ongero/ws-signaling/internal/fcm"
	"github.com/ongero/ws-signaling/internal/hub"
	"github.com/ongero/ws-signaling/internal/models"
	redisClient "github.com/ongero/ws-signaling/internal/redis"
)

const (
	// How often to check for pending shares
	matchInterval = 500 * time.Millisecond

	// Preview countdown for listeners
	previewCountdownSeconds = 30

	// How long to wait for listener to accept
	acceptTimeout = 35 * time.Second

	// Minimum delay before re-trying a share that found no listener
	// This prevents the infinite spin loop when no listeners are available
	noListenerRetryDelay = 10 * time.Second

	// Maximum number of retry attempts before giving up
	maxRetryAttempts = 30 // 30 retries × 10 seconds = 5 minutes max

	// How often to clean up stale listeners
	cleanupInterval = 60 * time.Second
)

// Matcher handles matching sharers with listeners
type Matcher struct {
	redis *redisClient.Client
	hub   *hub.Hub
	fcm   *fcm.FCMClient
}

// NewMatcher creates a new matcher
func NewMatcher(redis *redisClient.Client, hub *hub.Hub, fcmClient *fcm.FCMClient) *Matcher {
	return &Matcher{
		redis: redis,
		hub:   hub,
		fcm:   fcmClient,
	}
}

// Run starts the matching loop
func (m *Matcher) Run(ctx context.Context) {
	log.Println("🔄 Matching worker started")
	ticker := time.NewTicker(matchInterval)
	defer ticker.Stop()

	// Heartbeat ticker - log every 30 seconds to confirm matcher is alive
	heartbeat := time.NewTicker(30 * time.Second)
	defer heartbeat.Stop()

	// Cleanup ticker - remove stale listeners periodically
	cleanup := time.NewTicker(cleanupInterval)
	defer cleanup.Stop()

	// Immediate first check
	log.Println("🔄 Matcher performing initial queue check...")
	m.cleanupStaleListeners(ctx) // Cleanup on startup
	m.processQueue(ctx)
	log.Println("🔄 Matcher entering main loop")

	tickCount := 0
	for {
		select {
		case <-ctx.Done():
			log.Println("🛑 Matching worker stopped")
			return
		case <-heartbeat.C:
			log.Printf("💓 Matcher heartbeat - processed %d ticks", tickCount)
		case <-cleanup.C:
			m.cleanupStaleListeners(ctx)
		case <-ticker.C:
			tickCount++
			m.processQueue(ctx)
		}
	}
}

// cleanupStaleListeners removes disconnected clients from the available listeners set
func (m *Matcher) cleanupStaleListeners(ctx context.Context) {
	listeners, err := m.redis.GetAvailableListeners(ctx)
	if err != nil {
		log.Printf("⚠️ Error getting available listeners for cleanup: %v", err)
		return
	}

	removedCount := 0
	for _, listenerID := range listeners {
		if !m.hub.IsClientConnected(listenerID) {
			m.redis.RemoveAvailableListener(ctx, listenerID)
			// Their build's capabilities left with them; a reconnecting client
			// re-announces. Without this the capability set only ever grows.
			m.redis.SetListenerTextCapable(ctx, listenerID, false)
			removedCount++
			log.Printf("🧹 Removed stale listener %s from available set", listenerID)
		}
	}

	if removedCount > 0 {
		log.Printf("🧹 Cleanup complete: removed %d stale listeners", removedCount)
	}
}

// processQueue checks for pending shares and tries to match them
func (m *Matcher) processQueue(ctx context.Context) {
	// Get oldest share from queue (only if ready - respects retry delays)
	shareID, err := m.redis.PopReadyFromShareQueue(ctx)
	if err != nil {
		log.Printf("⚠️ Error popping from share queue: %v", err)
		return
	}
	if shareID == "" {
		return // No shares ready - this is normal, no log needed
	}

	log.Printf("🔍 Processing share from queue: %s", shareID)

	// Get share details
	shareJSON, err := m.redis.GetShare(ctx, shareID)
	if err != nil {
		log.Printf("❌ Failed to get share %s: %v", shareID, err)
		return
	}

	log.Printf("📋 Share data: %s", shareJSON)

	var share models.ShareRequest
	if err := json.Unmarshal([]byte(shareJSON), &share); err != nil {
		log.Printf("❌ Failed to parse share %s: %v", shareID, err)
		return
	}

	// Check if share expired
	if time.Now().After(share.ExpiresAt) {
		log.Printf("⏰ Share %s expired", shareID)
		m.redis.DeleteShare(ctx, shareID)
		// Re-add sharer to available listeners (they're free to receive calls now)
		if m.hub.IsClientConnected(share.SharerID) {
			m.redis.AddAvailableListener(ctx, share.SharerID)
			log.Printf("📡 Re-added sharer %s to available listeners after expiration", share.SharerID)
		}
		// Notify sharer that share expired
		m.hub.SendToClient(share.SharerID, models.Message{
			Type: models.MsgTypeShareExpired,
			Payload: map[string]interface{}{
				"shareId": shareID,
				"reason":  "expired",
			},
		})
		return
	}

	// Check if max retries exceeded
	if share.RetryCount >= maxRetryAttempts {
		log.Printf("🚫 Share %s exceeded max retry attempts (%d)", shareID, maxRetryAttempts)
		m.redis.DeleteShare(ctx, shareID)
		// Re-add sharer to available listeners (they're free to receive calls now)
		if m.hub.IsClientConnected(share.SharerID) {
			m.redis.AddAvailableListener(ctx, share.SharerID)
			log.Printf("📡 Re-added sharer %s to available listeners after max retries", share.SharerID)
		}
		// Notify sharer that no listeners are available
		m.hub.SendToClient(share.SharerID, models.Message{
			Type: models.MsgTypeShareExpired,
			Payload: map[string]interface{}{
				"shareId": shareID,
				"reason":  "no_listeners",
			},
		})
		return
	}

	// Find available listener
	listenerID := m.findListener(ctx, &share)
	if listenerID == "" {
		// Increment retry count
		share.RetryCount++
		updatedShareData, _ := json.Marshal(share)
		m.redis.SetShare(ctx, shareID, updatedShareData)

		// No listener available, re-queue the share with a delay
		// Use current time + delay as the score so it won't be processed until the delay passes
		retryTime := time.Now().Add(noListenerRetryDelay)
		log.Printf("🔄 Re-queuing share %s (attempt %d/%d, will retry after %v)",
			shareID, share.RetryCount, maxRetryAttempts, noListenerRetryDelay)
		m.redis.AddToShareQueue(ctx, shareID, float64(retryTime.Unix()))
		return
	}

	log.Printf("🎯 Matching share %s with listener %s", shareID, listenerID)
	// Send preview to listener
	m.sendPreviewToListener(listenerID, &share)
}

// findListener finds an available listener for a share
func (m *Matcher) findListener(ctx context.Context, share *models.ShareRequest) string {
	// For a text share this is the intersection of "available" and "whose build can
	// hold a text call", computed by Redis. A listener running a build from before
	// Quiet Mode would accept, open a microphone, and sit in silence opposite someone
	// typing — so they are never offered one.
	mode := share.CallMode()
	listeners, err := m.redis.GetAvailableListenersForMode(ctx, mode)
	if err != nil {
		log.Printf("❌ Failed to get available listeners: %v", err)
		return ""
	}

	if len(listeners) == 0 {
		log.Printf("😢 No listeners available in %s mode for share %s", mode, share.ID)
		return ""
	}

	log.Printf("👥 Available listeners: %v (looking for listener for sharer: %s)", listeners, share.SharerID)

	disconnectedCount := 0
	for _, listenerID := range listeners {
		// Skip if listener is the sharer
		if listenerID == share.SharerID {
			log.Printf("⏭️ Skipping %s (is the sharer)", listenerID)
			continue
		}

		// Check if listener is connected FIRST (most common reason to skip)
		if !m.hub.IsClientConnected(listenerID) {
			log.Printf("⏭️ Skipping %s (not connected) - removing from available set", listenerID)
			// Remove disconnected listener from available set
			m.redis.RemoveAvailableListener(ctx, listenerID)
			disconnectedCount++
			continue
		}

		// Skip if listener has blocked the sharer
		isBlocked, err := m.redis.IsUserBlocked(ctx, listenerID, share.SharerID)
		if err != nil {
			log.Printf("⚠️ Error checking blocked status: %v", err)
		}
		if isBlocked {
			log.Printf("⏭️ Skipping %s (has blocked the sharer)", listenerID)
			continue
		}

		// Skip if sharer has blocked the listener
		isBlocked, err = m.redis.IsUserBlocked(ctx, share.SharerID, listenerID)
		if err != nil {
			log.Printf("⚠️ Error checking blocked status: %v", err)
		}
		if isBlocked {
			log.Printf("⏭️ Skipping %s (blocked by the sharer)", listenerID)
			continue
		}

		// Skip if listener has already declined this share
		hasDeclined, err := m.redis.HasListenerDeclined(ctx, share.ID, listenerID)
		if err != nil {
			log.Printf("⚠️ Error checking declined status for %s: %v", listenerID, err)
		}
		if hasDeclined {
			log.Printf("⏭️ Skipping %s (already declined this share)", listenerID)
			continue
		}

		log.Printf("✅ Found suitable listener: %s", listenerID)
		return listenerID
	}

	if disconnectedCount > 0 {
		log.Printf("🧹 Removed %d disconnected listeners during search", disconnectedCount)
	}

	log.Printf("😢 No suitable listener found for share %s (checked %d listeners)", share.ID, len(listeners))
	return ""
}

// sendPreviewToListener sends preview to a listener
// Sends via BOTH WebSocket AND FCM for reliability (background app scenarios)
func (m *Matcher) sendPreviewToListener(listenerID string, share *models.ShareRequest) {
	preview := models.IncomingPreviewPayload{
		ShareID:          share.ID,
		Topic:            share.Topic,
		Tone:             share.Tone,
		PreviewText:      share.PreviewText,
		DurationMinutes:  share.DurationMinutes,
		CountdownSeconds: previewCountdownSeconds,
		// So the listener knows whether they are agreeing to talk or to type. A text
		// call accepted in the belief it is a voice call is several minutes of
		// silence while the other person types into it.
		Mode: share.CallMode(),
	}

	msg := models.Message{
		Type:    models.MsgTypeIncomingPreview,
		Payload: preview,
	}

	// Try WebSocket first
	wsSent := m.hub.SendToClient(listenerID, msg)
	if wsSent {
		log.Printf("📤 Preview sent to listener %s for share %s (WebSocket)", listenerID, share.ID)
	} else {
		log.Printf("⚠️ WebSocket failed for listener %s", listenerID)
	}

	// ALWAYS try FCM as backup (even if WebSocket succeeds)
	// This ensures the app wakes up if it's in background
	if m.fcm != nil {
		ctx := context.Background()
		fcmToken, err := m.redis.GetFcmToken(ctx, listenerID)
		if err != nil || fcmToken == "" {
			if !wsSent {
				log.Printf("❌ No FCM token for listener %s and WebSocket failed", listenerID)
			}
			return
		}

		err = m.fcm.SendIncomingPreview(ctx, fcmToken, share.ID, share.Topic, share.Tone, share.PreviewText, string(share.CallMode()), share.DurationMinutes, previewCountdownSeconds)
		if err != nil {
			log.Printf("❌ Failed to send FCM push to listener %s: %v", listenerID, err)
		} else {
			log.Printf("📤 Preview also sent to listener %s for share %s (FCM push backup)", listenerID, share.ID)
		}
	} else if !wsSent {
		log.Printf("❌ FCM client not available and WebSocket failed for listener %s", listenerID)
	}
}

// A Matcher.CreateMatch used to live here, with notifyMatch and a copy of
// buildMatchMadeMessages. Nothing called it — `grep -rn CreateMatch` found only its
// own definition — and that was not harmless. It looked like the function that
// creates calls, so a missing TURN server in its payload was diagnosed and fixed as
// the cause of calls dropping on connect, and three tests went green over code that
// has never run in production. Calls are created in exactly one place,
// hub.handlePreviewAccept, and the builder and its tests now live beside it.
//
// The matcher's job stops at offering the share to a listener. The listener accepting
// is what creates a call.
