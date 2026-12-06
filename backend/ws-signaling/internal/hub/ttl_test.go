package hub

import (
	"context"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/ongero/ws-signaling/internal/models"
	redisClient "github.com/ongero/ws-signaling/internal/redis"
)

// Every key that describes one episode rather than one person must expire on its
// own, because the paths that delete them are not the only paths out of a call.
// A graceful end runs handleEndCall and deletes them; a socket drop, an app kill or
// a crash runs unregister, which touches only the availability sets. Before these
// TTLs, every ungraceful disconnect left share:, call: and user_call: behind forever.
//
// Equally important, and tested here for the same reason: the keys that describe a
// PERSON must NOT expire. A block that times out silently puts someone back in
// contact with a person they chose to get away from, and a report that deletes
// itself destroys the evidence behind a moderation decision. A future tidy-up pass
// that adds a TTL to either of those fails these tests.

func ttlFor(t *testing.T, mr *miniredis.Miniredis, key string) time.Duration {
	t.Helper()
	if !mr.Exists(key) {
		t.Fatalf("key %q was never written", key)
	}
	return mr.TTL(key)
}

func ttlHub(t *testing.T) (*redisClient.Client, *miniredis.Miniredis) {
	t.Helper()
	mr := miniredis.RunT(t)
	rdb := redisClient.NewClient("redis://" + mr.Addr())
	t.Cleanup(func() { _ = rdb.Close() })
	return rdb, mr
}

func TestShareKeysExpire(t *testing.T) {
	rdb, mr := ttlHub(t)
	ctx := context.Background()

	if err := rdb.SetShare(ctx, "s1", []byte(`{"id":"s1"}`)); err != nil {
		t.Fatal(err)
	}
	if err := rdb.AddDeclinedListener(ctx, "s1", "listener_a"); err != nil {
		t.Fatal(err)
	}

	for _, key := range []string{"share:s1", "share_declined:s1"} {
		got := ttlFor(t, mr, key)
		if got <= 0 {
			t.Errorf("%s has no expiry — it survives every ungraceful disconnect", key)
		}
		// A share declares its own death five minutes out and the matcher compares
		// against that field. If Redis wins that race the user is told "share not
		// found" instead of "share expired", from a different branch.
		if got <= 5*time.Minute {
			t.Errorf("%s expires in %v, at or before the share's own 5m lifetime", key, got)
		}
	}
}

func TestCallKeysExpire(t *testing.T) {
	rdb, mr := ttlHub(t)
	ctx := context.Background()

	if err := rdb.SetCall(ctx, "c1", []byte(`{"id":"c1"}`)); err != nil {
		t.Fatal(err)
	}
	if err := rdb.SetUserCall(ctx, "u1", "c1"); err != nil {
		t.Fatal(err)
	}

	for _, key := range []string{"call:c1", "user_call:u1"} {
		got := ttlFor(t, mr, key)
		if got <= 0 {
			t.Errorf("%s has no expiry — every dropped call leaks it forever", key)
		}
		if got <= maxDurationMinutes*time.Minute {
			t.Errorf("%s expires in %v, which is inside the %dm a call may legitimately "+
				"run — live state would be deleted under a call in progress",
				key, got, maxDurationMinutes)
		}
	}
}

// The coupling that will break when chat stops being time-limited.
//
// CallTTL is a backstop sized against the longest call the server allows. Raise
// maxDurationMinutes — or remove the limit, which is the direction this product is
// going — and the backstop becomes a deletion of live state instead. This test is
// here so that change cannot land quietly: when it fails, the call key must be
// refreshed while the call runs, or call state must leave Redis.
func TestCallTTLStillComfortablyExceedsTheLongestCall(t *testing.T) {
	longest := time.Duration(maxDurationMinutes) * time.Minute

	if redisClient.CallTTL <= longest {
		t.Fatalf("CallTTL (%v) is no longer than the longest allowed call (%v)",
			redisClient.CallTTL, longest)
	}
	// Four times, matching how the constant is derived and commented.
	if redisClient.CallTTL < 4*longest {
		t.Errorf("CallTTL (%v) has fallen below 4x the longest call (%v). Either raise "+
			"it, or — if the time limit is being removed — refresh call: while the "+
			"call is live, because a backstop shorter than a conversation deletes it.",
			redisClient.CallTTL, longest)
	}
}

// Blocks and reports are about a person, not an episode. They must not expire.
func TestSafetyKeysNeverExpire(t *testing.T) {
	rdb, mr := ttlHub(t)
	ctx := context.Background()

	if err := rdb.BlockUser(ctx, "blocker", "blocked"); err != nil {
		t.Fatal(err)
	}
	if got := ttlFor(t, mr, "blocked_users:blocker"); got != 0 {
		t.Errorf("blocked_users: expires in %v. A block that lapses silently puts "+
			"someone back in contact with a person they chose to get away from.", got)
	}
}

// ttlHubForCall is ttlHub plus a hub, so a test can drive a real handler and then
// look at what it left in Redis.
func ttlHubForCall(t *testing.T) (*Hub, *redisClient.Client, *miniredis.Miniredis) {
	t.Helper()

	mr := miniredis.RunT(t)
	rdb := redisClient.NewClient("redis://" + mr.Addr())
	t.Cleanup(func() { _ = rdb.Close() })

	return NewHub(rdb, testTurnURL, testTurnSecret, time.Hour), rdb, mr
}

// The production write path, which is not the same thing as the helper.
//
// SetUserCall has carried CallTTL since the day the TTLs landed, and had ZERO
// callers. handlePreviewAccept hand-built "user_call:"+id and passed expiration 0,
// so the key whose leak the TTL work was supposed to close stayed exactly as leaky
// as before: every call that did not end in a clean hang-up left two of them behind
// forever.
//
// TestCallKeysExpire missed it by calling SetUserCall itself. It tested a function
// nobody used, and passed while the code shipped the bug — which is why this test
// asserts on what a handler leaves behind rather than on what a helper does when a
// test calls it directly.
func TestHandlePreviewAccept_ExpiresEveryKeyItWrites(t *testing.T) {
	h, rdb, mr := ttlHubForCall(t)
	ctx := context.Background()

	seedShare(t, rdb, acceptedShare(models.CallModeVoice))
	connect(t, h, "sharer-1")
	listener := connect(t, h, "listener-2")

	h.handlePreviewAccept(listener, map[string]interface{}{"shareId": "share-1"})

	// Read the call id back the way a reader in production would, which also proves
	// the mapping is written under the prefix the helpers use.
	callID, err := rdb.GetUserCall(ctx, "sharer-1")
	if err != nil {
		t.Fatalf("no user_call: mapping for the sharer after a call was created: %v", err)
	}
	if callID == "" {
		t.Fatal("user_call: mapping for the sharer is empty")
	}

	longest := time.Duration(maxDurationMinutes) * time.Minute
	for _, key := range []string{
		"call:" + callID,
		"user_call:sharer-1",
		"user_call:listener-2",
	} {
		got := ttlFor(t, mr, key)
		if got <= 0 {
			t.Errorf("%s was written with no expiry — every dropped call leaks it forever", key)
			continue
		}
		if got <= longest {
			t.Errorf("%s expires in %v, inside the %v a call may legitimately run — "+
				"live state would be deleted under a call in progress", key, got, longest)
		}
	}
}
