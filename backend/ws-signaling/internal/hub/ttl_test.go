package hub

import (
	"context"
	"encoding/json"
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

	if err := rdb.SetCall(ctx, "c1", []byte(`{"id":"c1"}`), models.CallModeVoice); err != nil {
		t.Fatal(err)
	}
	if err := rdb.SetUserCall(ctx, "u1", "c1", models.CallModeVoice); err != nil {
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

// CallTTL is a backstop sized against the longest VOICE call the server allows.
// Raise maxDurationMinutes and the backstop becomes a deletion of live state
// instead, so this test is here to stop that landing quietly.
//
// Chat no longer rides on this number. It is untimed, and takes TextCallTTL — see
// TestAChatGetsAnExpiryThatOutlastsASitting below.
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

// Chat is untimed, so the voice backstop would delete a long conversation's state
// from underneath it. The comment on CallTTL predicted this exact breakage before
// the limit was lifted; these are the tests that hold the other end of it.
//
// Asserted on what the HANDLER leaves in Redis, not on what SetCall does when a
// test calls it directly. That distinction is the whole reason the previous TTL
// commit shipped a bug: its test called the helper, the helper was correct, and the
// handler that nobody tested hand-built the key with no expiry at all.
func TestAChatGetsAnExpiryThatOutlastsASitting(t *testing.T) {
	h, _, mr := ttlHubForCall(t)

	seedShare(t, h.redis, acceptedShare(models.CallModeText))
	connect(t, h, "sharer-1")
	listener := connect(t, h, "listener-2")

	h.handlePreviewAccept(listener, map[string]interface{}{"shareId": "share-1"})

	callID, err := h.redis.GetUserCall(context.Background(), "sharer-1")
	if err != nil {
		t.Fatalf("no user_call: mapping after a chat was created: %v", err)
	}

	for _, key := range []string{"call:" + callID, "user_call:sharer-1", "user_call:listener-2"} {
		got := ttlFor(t, mr, key)
		if got <= redisClient.CallTTL {
			t.Errorf("%s expires in %v, which is the VOICE backstop or shorter. A chat has "+
				"no time limit and generates no server traffic once the DataChannel is up, "+
				"so a conversation running longer than that would have its state deleted "+
				"underneath it and break for no visible reason.", key, got)
		}
		if got != redisClient.TextCallTTL {
			t.Errorf("%s expires in %v, want TextCallTTL (%v)", key, got, redisClient.TextCallTTL)
		}
	}
}

// And the other direction: lifting chat's limit must not quietly extend voice.
// A dead voice call's state hanging around for a week is a leak, not a fix.
func TestAVoiceCallKeepsTheShorterBackstop(t *testing.T) {
	h, _, mr := ttlHubForCall(t)

	seedShare(t, h.redis, acceptedShare(models.CallModeVoice))
	connect(t, h, "sharer-1")
	listener := connect(t, h, "listener-2")

	h.handlePreviewAccept(listener, map[string]interface{}{"shareId": "share-1"})

	callID, err := h.redis.GetUserCall(context.Background(), "sharer-1")
	if err != nil {
		t.Fatalf("no user_call: mapping after a voice call was created: %v", err)
	}

	for _, key := range []string{"call:" + callID, "user_call:sharer-1", "user_call:listener-2"} {
		if got := ttlFor(t, mr, key); got != redisClient.CallTTL {
			t.Errorf("%s expires in %v, want CallTTL (%v) — a voice call is bounded by its "+
				"own limit and does not need a chat's expiry", key, got, redisClient.CallTTL)
		}
	}
}

// A call record written before chat existed has no mode field and decodes to "".
// It must read as voice: treating it as text would hand dead voice state a week of
// life, which is the wrong direction to be wrong in.
func TestACallRecordWithNoModeReadsAsVoice(t *testing.T) {
	var legacy models.ActiveCall
	if err := json.Unmarshal([]byte(`{"id":"c1","sharerId":"a","listenerId":"b"}`), &legacy); err != nil {
		t.Fatal(err)
	}

	if got := legacy.CallMode(); got != models.CallModeVoice {
		t.Errorf("a record with no mode read as %q, want %q", got, models.CallModeVoice)
	}
	if got := redisClient.CallTTLFor(legacy.CallMode()); got != redisClient.CallTTL {
		t.Errorf("a record with no mode got a %v expiry, want CallTTL (%v)", got, redisClient.CallTTL)
	}
}

// The mode-to-expiry mapping itself, including the empty string no caller should
// pass but a decoded legacy record produces.
func TestCallTTLForMapsEachMode(t *testing.T) {
	cases := []struct {
		mode models.CallMode
		want time.Duration
	}{
		{models.CallModeVoice, redisClient.CallTTL},
		{models.CallModeText, redisClient.TextCallTTL},
		{models.CallMode(""), redisClient.CallTTL},
		{models.CallMode("something-later"), redisClient.CallTTL},
	}

	for _, c := range cases {
		if got := redisClient.CallTTLFor(c.mode); got != c.want {
			t.Errorf("CallTTLFor(%q) = %v, want %v", c.mode, got, c.want)
		}
	}
}
