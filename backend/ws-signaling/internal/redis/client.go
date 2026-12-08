package redis

import (
	"context"
	"encoding/json"
	"time"

	"github.com/ongero/ws-signaling/internal/models"
	"github.com/redis/go-redis/v9"
)

// Redis key prefixes
const (
	KeyPrefixShare          = "share:"                 // share:{id} -> ShareRequest JSON
	KeyPrefixListener       = "listener:"              // listener:{userId} -> ListenerInfo JSON
	KeyPrefixCall           = "call:"                  // call:{id} -> ActiveCall JSON
	KeyPrefixUserCall       = "user_call:"             // user_call:{userId} -> call_id
	KeyPrefixShareDeclined  = "share_declined:"        // share_declined:{shareId} -> Set of listener IDs who declined
	KeyPrefixReport         = "report:"                // report:{id} -> Report JSON
	KeyPrefixBlockedUsers   = "blocked_users:"         // blocked_users:{userId} -> Set of blocked user IDs
	KeyPrefixFcmToken       = "fcm_token:"             // fcm_token:{userId} -> FCM token string
	KeyPrefixDeletedAccount = "deleted_account:"       // deleted_account:{userId} -> "1" while a deleted account's last token can still be presented
	KeyShareQueue           = "share_queue"            // Sorted set of pending shares
	KeyAvailableListeners   = "available_listeners"    // Set of available listener IDs
	KeyTextCapableListeners = "listeners_text_capable" // Set of listener IDs whose build can hold a text call
	KeyPubSubMatch          = "pubsub:match"           // Pub/sub channel for matches
	KeyPubSubSignal         = "pubsub:signal"          // Pub/sub channel for signaling
)

// Expiries for the keys that describe one episode rather than one person.
//
// These are BACKSTOPS, not the mechanism. A share that is accepted or expires is
// deleted by DeleteShare, and a call that is ended gracefully is deleted by
// handleEndCall. The backstop is for the paths that delete nothing: a socket drop,
// an app kill, a crash, a flight-mode toggle mid-call. Those run unregister, which
// touches only the availability sets, so before this every ungraceful disconnect
// left share:, call: and user_call: in Redis forever.
//
// Both numbers are deliberately several times the real lifetime they cover. Too
// long only delays a cleanup that something else usually does first; too short
// deletes live state underneath a running call, which is the far worse failure and
// would present as a call that drops for no reason.
const (
	// ShareTTL covers share: and share_declined:.
	//
	// A share declares its own death: ExpiresAt is set to five minutes out when it
	// is created, and the matcher compares against that field rather than against
	// the key's existence. So this must comfortably exceed five minutes, or Redis
	// removes the key first and the user is told "share not found" instead of
	// "share expired" — a different and more confusing error from a different
	// branch.
	ShareTTL = 15 * time.Minute

	// CallTTL covers call: and user_call:.
	//
	// The longest call the server will allow is maxDurationMinutes = 30 in
	// internal/hub/duration.go. This is four times that, so a call at the maximum
	// length plus setup, teardown and a stalled client is nowhere near it.
	//
	// It applies to VOICE calls only. Chat is untimed, so CallTTLFor picks
	// TextCallTTL instead. internal/hub/ttl_test.go fails if the maximum duration
	// ever climbs near this value, so the change cannot land quietly.
	CallTTL = 2 * time.Hour

	// TextCallTTL covers call: and user_call: for a chat, which has no time limit.
	//
	// It cannot be a sliding window refreshed by activity, which would be the
	// obvious answer. Chat content travels peer-to-peer on the WebRTC DataChannel
	// and the server never sees a frame of it, so after setup a chat that runs for
	// hours generates no server-side traffic at all — there is nothing to refresh
	// on. The expiry therefore has to simply outlast any plausible single sitting.
	//
	// Seven days, the same shape of over-provisioning as CallTTL: too long only
	// delays a cleanup that handleEndCall usually does first, while too short
	// deletes live state underneath a running conversation and presents as a chat
	// that breaks for no reason. The residual cost is that an abandoned chat's two
	// keys linger for up to a week; they are a few hundred bytes, and nothing in
	// the service reads user_call: to decide anything.
	TextCallTTL = 7 * 24 * time.Hour
)

// CallTTLFor is the expiry the call keys get for a call of this mode. One function
// so the voice and chat numbers cannot drift apart across the two call sites that
// write those keys.
func CallTTLFor(mode models.CallMode) time.Duration {
	if mode == models.CallModeText {
		return TextCallTTL
	}
	return CallTTL
}

// Client wraps redis client with helper methods
type Client struct {
	*redis.Client
}

// NewClient creates a new Redis client
func NewClient(redisURL string) *Client {
	opts, err := redis.ParseURL(redisURL)
	if err != nil {
		// Fallback to basic options
		opts = &redis.Options{
			Addr: "localhost:6379",
		}
	}

	return &Client{
		Client: redis.NewClient(opts),
	}
}

// AddToShareQueue adds a share to the waiting queue
func (c *Client) AddToShareQueue(ctx context.Context, shareID string, score float64) error {
	return c.ZAdd(ctx, KeyShareQueue, redis.Z{
		Score:  score,
		Member: shareID,
	}).Err()
}

// PopFromShareQueue pops the oldest share from the queue
func (c *Client) PopFromShareQueue(ctx context.Context) (string, error) {
	results, err := c.ZPopMin(ctx, KeyShareQueue, 1).Result()
	if err != nil {
		return "", err
	}
	if len(results) == 0 {
		return "", nil
	}
	return results[0].Member.(string), nil
}

// PopReadyFromShareQueue pops a share only if its scheduled time has passed
// This allows for delayed re-queuing when no listener is available
func (c *Client) PopReadyFromShareQueue(ctx context.Context) (string, error) {
	// Get the item with smallest score (oldest/earliest scheduled)
	results, err := c.ZRangeWithScores(ctx, KeyShareQueue, 0, 0).Result()
	if err != nil {
		return "", err
	}
	if len(results) == 0 {
		return "", nil
	}

	// Check if the item is ready (score is in the past)
	score := results[0].Score
	now := float64(time.Now().Unix())
	if score > now {
		// Not ready yet, don't pop
		return "", nil
	}

	// Ready to process, pop it
	shareID := results[0].Member.(string)
	c.ZRem(ctx, KeyShareQueue, shareID)
	return shareID, nil
}

// AddAvailableListener adds a listener to the available set
func (c *Client) AddAvailableListener(ctx context.Context, userID string) error {
	return c.SAdd(ctx, KeyAvailableListeners, userID).Err()
}

// RemoveAvailableListener removes a listener from the available set
func (c *Client) RemoveAvailableListener(ctx context.Context, userID string) error {
	return c.SRem(ctx, KeyAvailableListeners, userID).Err()
}

// GetAvailableListeners returns all available listener IDs
func (c *Client) GetAvailableListeners(ctx context.Context) ([]string, error) {
	return c.SMembers(ctx, KeyAvailableListeners).Result()
}

// SetListenerTextCapable records whether this listener's build can hold a text call.
//
// Every copy of the app installed before Quiet Mode existed says nothing about modes,
// so it is absent from this set and will never be offered a text share. That is the
// whole point: such a listener would accept, open a microphone, and sit in silence
// opposite someone typing, with no way for either of them to work out why.
func (c *Client) SetListenerTextCapable(ctx context.Context, userID string, capable bool) error {
	if capable {
		return c.SAdd(ctx, KeyTextCapableListeners, userID).Err()
	}
	return c.SRem(ctx, KeyTextCapableListeners, userID).Err()
}

// GetAvailableListenersForMode returns the listeners eligible for a share in this
// mode — one Redis round trip either way.
//
// For text that is the intersection of the available set and the text-capable set,
// computed by Redis with SINTER rather than by fetching the available set and asking
// about each member in turn. The naive form is a round trip per listener on every
// matching tick, 500ms apart, forever.
func (c *Client) GetAvailableListenersForMode(ctx context.Context, mode models.CallMode) ([]string, error) {
	if mode == models.CallModeText {
		return c.SInter(ctx, KeyAvailableListeners, KeyTextCapableListeners).Result()
	}
	return c.SMembers(ctx, KeyAvailableListeners).Result()
}

// IsListenerAvailable checks if a listener is available
func (c *Client) IsListenerAvailable(ctx context.Context, userID string) (bool, error) {
	return c.SIsMember(ctx, KeyAvailableListeners, userID).Result()
}

// SetShare stores a share request
func (c *Client) SetShare(ctx context.Context, shareID string, data []byte) error {
	return c.Set(ctx, KeyPrefixShare+shareID, data, ShareTTL).Err()
}

// GetShare retrieves a share request
func (c *Client) GetShare(ctx context.Context, shareID string) (string, error) {
	return c.Get(ctx, KeyPrefixShare+shareID).Result()
}

// DeleteShare removes a share request and its associated declined listeners set
func (c *Client) DeleteShare(ctx context.Context, shareID string) error {
	// Delete the share data, declined listeners tracking set, and remove from queue
	pipe := c.Pipeline()
	pipe.Del(ctx, KeyPrefixShare+shareID)
	pipe.Del(ctx, KeyPrefixShareDeclined+shareID)
	pipe.ZRem(ctx, KeyShareQueue, shareID) // Also remove from the share queue
	_, err := pipe.Exec(ctx)
	return err
}

// SetCall stores an active call
func (c *Client) SetCall(ctx context.Context, callID string, data []byte, mode models.CallMode) error {
	return c.Set(ctx, KeyPrefixCall+callID, data, CallTTLFor(mode)).Err()
}

// GetCall retrieves an active call
func (c *Client) GetCall(ctx context.Context, callID string) (string, error) {
	return c.Get(ctx, KeyPrefixCall+callID).Result()
}

// GetActiveCall retrieves and unmarshals an active call
func (c *Client) GetActiveCall(ctx context.Context, callID string) (*models.ActiveCall, error) {
	data, err := c.Get(ctx, KeyPrefixCall+callID).Result()
	if err != nil {
		return nil, err
	}
	var call models.ActiveCall
	if err := json.Unmarshal([]byte(data), &call); err != nil {
		return nil, err
	}
	return &call, nil
}

// DeleteCall removes an active call.
func (c *Client) DeleteCall(ctx context.Context, callID string) error {
	return c.Del(ctx, KeyPrefixCall+callID).Err()
}

// SetUserCall maps a user to their active call
func (c *Client) SetUserCall(ctx context.Context, userID, callID string, mode models.CallMode) error {
	return c.Set(ctx, KeyPrefixUserCall+userID, callID, CallTTLFor(mode)).Err()
}

// GetUserCall gets the active call for a user
func (c *Client) GetUserCall(ctx context.Context, userID string) (string, error) {
	return c.Get(ctx, KeyPrefixUserCall+userID).Result()
}

// DeleteUserCall removes the user-call mapping
func (c *Client) DeleteUserCall(ctx context.Context, userID string) error {
	return c.Del(ctx, KeyPrefixUserCall+userID).Err()
}

// Publish publishes a message to a channel
func (c *Client) PublishMessage(ctx context.Context, channel string, message []byte) error {
	return c.Publish(ctx, channel, message).Err()
}

// AddDeclinedListener records that a listener declined a share
func (c *Client) AddDeclinedListener(ctx context.Context, shareID, listenerID string) error {
	// A set member cannot carry its own expiry, so the key gets one on every write.
	// Re-arming it is correct here: the set is only useful while its share is, and
	// a share being declined again means that share is still in play.
	pipe := c.Pipeline()
	pipe.SAdd(ctx, KeyPrefixShareDeclined+shareID, listenerID)
	pipe.Expire(ctx, KeyPrefixShareDeclined+shareID, ShareTTL)
	_, err := pipe.Exec(ctx)
	return err
}

// HasListenerDeclined checks if a listener has already declined a share
func (c *Client) HasListenerDeclined(ctx context.Context, shareID, listenerID string) (bool, error) {
	return c.SIsMember(ctx, KeyPrefixShareDeclined+shareID, listenerID).Result()
}

// ClearDeclinedListeners removes the declined listeners set for a share (cleanup)
func (c *Client) ClearDeclinedListeners(ctx context.Context, shareID string) error {
	return c.Del(ctx, KeyPrefixShareDeclined+shareID).Err()
}

// StoreReport stores a user report.
//
// No expiry, deliberately. A report is the evidence behind a moderation decision,
// and a report that quietly deletes itself is a safety regression, not a tidy-up.
// (It should not live in Redis at all — this deployment runs redis:7-alpine with
// RDB snapshotting and no appendonly, so a crash can lose recent reports. Moving
// reports to Postgres is tracked separately; adding a TTL here would hide that.)
func (c *Client) StoreReport(ctx context.Context, report models.Report) error {
	data, err := json.Marshal(report)
	if err != nil {
		return err
	}
	return c.Set(ctx, KeyPrefixReport+report.ID, data, 0).Err()
}

// IsAccountDeleted reports whether this user id belongs to an account that the
// REST API has deleted.
//
// WHY THIS EXISTS. This service admits a client on the strength of its JWT alone
// (handlers/websocket.go) and never consults Postgres, so for the remaining life
// of an already-issued access token — JWT_EXPIRES_IN, 15 minutes by default — a
// deleted account can still reconnect, enter the listener pool and be matched.
// That mattered little while a deleted account's blocks sat in Redis forever;
// now that account deletion REMOVES them, it matters a great deal: the block
// that would have skipped the pairing has just been deleted, so the deleted
// account could be put in front of the very person who blocked it. Deletion
// therefore writes a short-lived tombstone (rest-api
// modules/redis/deleted-account.purge.ts) and admission refuses anyone who has
// one.
//
// The key carries a TTL just longer than an access token can live, because after
// that the token cannot be presented anyway and a permanent key would be its own
// durable record of who once existed.
func (c *Client) IsAccountDeleted(ctx context.Context, userID string) (bool, error) {
	n, err := c.Exists(ctx, KeyPrefixDeletedAccount+userID).Result()
	return n > 0, err
}

// BlockUser adds a user to the blocker's blocked list.
//
// No expiry, deliberately. Someone who blocks another user is not told when that
// lapses and would not expect it to; a block that times out silently puts a person
// back in contact with someone they chose to get away from.
func (c *Client) BlockUser(ctx context.Context, blockerID, blockedID string) error {
	return c.SAdd(ctx, KeyPrefixBlockedUsers+blockerID, blockedID).Err()
}

// UnblockUser removes a user from the blocker's blocked list
func (c *Client) UnblockUser(ctx context.Context, blockerID, blockedID string) error {
	return c.SRem(ctx, KeyPrefixBlockedUsers+blockerID, blockedID).Err()
}

// IsUserBlocked checks if a user has blocked another user
func (c *Client) IsUserBlocked(ctx context.Context, blockerID, blockedID string) (bool, error) {
	return c.SIsMember(ctx, KeyPrefixBlockedUsers+blockerID, blockedID).Result()
}

// GetBlockedUsers returns all users blocked by a specific user
func (c *Client) GetBlockedUsers(ctx context.Context, userID string) ([]string, error) {
	return c.SMembers(ctx, KeyPrefixBlockedUsers+userID).Result()
}

// SetFcmToken stores a user's FCM token for push notifications
func (c *Client) SetFcmToken(ctx context.Context, userID, token string) error {
	// Store token with 30 day expiration (tokens can change)
	return c.Set(ctx, KeyPrefixFcmToken+userID, token, 30*24*time.Hour).Err()
}

// GetFcmToken retrieves a user's FCM token
func (c *Client) GetFcmToken(ctx context.Context, userID string) (string, error) {
	return c.Get(ctx, KeyPrefixFcmToken+userID).Result()
}

// DeleteFcmToken removes a user's FCM token
func (c *Client) DeleteFcmToken(ctx context.Context, userID string) error {
	return c.Del(ctx, KeyPrefixFcmToken+userID).Err()
}
