package hub

import (
	"strings"
	"testing"
)

// A client-supplied FCM token is sliced for the log line in handleFcmToken, and was
// sliced without a length check: token[:20] and token[len(token)-10:]. Any token
// shorter than 20 bytes panicked.
//
// That is not a crash in an edge case. The token is whatever the client puts in the
// message, Go terminates the process on an unrecovered panic, and there is no
// recover() anywhere in this service — so one 30-byte frame from any authenticated
// client took the signalling server down for every user on it, mid-call.
//
// These tests send exactly that frame. Without the fix they do not fail, they panic,
// which is the louder and more honest failure.

func TestHandleFcmToken_ShortTokenDoesNotPanic(t *testing.T) {
	// Every boundary around the two slice widths, plus the shortest token that is
	// not rejected as empty.
	for _, token := range []string{
		"x",
		"short",
		strings.Repeat("a", 9),
		strings.Repeat("a", 10),
		strings.Repeat("a", 19),
		strings.Repeat("a", 20),
		strings.Repeat("a", 29),
		strings.Repeat("a", 30),
	} {
		t.Run(token[:min(len(token), 8)], func(t *testing.T) {
			h, _ := testHub(t)
			client := connect(t, h, "user_fcm")

			// Panics here rather than failing: that is the bug, stated exactly.
			h.handleFcmToken(client, map[string]interface{}{"token": token})
		})
	}
}

// The log line must not leak the whole credential either. An FCM registration token
// addresses a specific device; a log aggregator holding complete tokens is a list of
// push targets for every user of the service.
func TestRedactToken_NeverRevealsAWholeShortToken(t *testing.T) {
	for _, token := range []string{"x", "short", strings.Repeat("a", 19)} {
		got := redactToken(token)
		if strings.Contains(got, token) {
			t.Errorf("redactToken(%q) = %q, which contains the token in full", token, got)
		}
	}
}

func TestRedactToken_KeepsEnoughOfALongTokenToBeUseful(t *testing.T) {
	token := strings.Repeat("a", 20) + strings.Repeat("b", 100) + strings.Repeat("c", 10)

	got := redactToken(token)
	if !strings.HasPrefix(got, token[:20]) {
		t.Errorf("redactToken dropped the leading bytes: %q", got)
	}
	if !strings.HasSuffix(got, token[len(token)-10:]) {
		t.Errorf("redactToken dropped the trailing bytes: %q", got)
	}
	if strings.Contains(got, token) {
		t.Errorf("redactToken(%q len %d) returned the whole token", got, len(token))
	}
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
