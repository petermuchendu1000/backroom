package handlers

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/golang-jwt/jwt/v5"

	"github.com/ongero/ws-signaling/internal/auth"
	redisClient "github.com/ongero/ws-signaling/internal/redis"
)

const testSecret = "test_secret_for_unit_tests"

// mint builds a JWT signed with the given secret.
func mint(t *testing.T, secret, sub string, exp time.Time) string {
	t.Helper()
	claims := auth.Claims{
		Sub:              sub,
		Anonymous:        false,
		SubscriptionTier: "free",
		RegisteredClaims: jwt.RegisteredClaims{ExpiresAt: jwt.NewNumericDate(exp)},
	}
	s, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(secret))
	if err != nil {
		t.Fatalf("minting token: %v", err)
	}
	return s
}

// tombstones returns a REAL redis client (miniredis, in-process) for the
// deletion-tombstone check, plus the server so a test can plant a tombstone the
// way rest-api's deleteAccount does. No stub: the key name and the EXISTS
// semantics are part of what these tests are for.
func tombstones(t *testing.T) (*redisClient.Client, *miniredis.Miniredis) {
	t.Helper()
	mr := miniredis.RunT(t)
	rdb := redisClient.NewClient("redis://" + mr.Addr())
	t.Cleanup(func() { _ = rdb.Close() })
	return rdb, mr
}

// serve drives Handle with a nil hub. The hub is only dereferenced AFTER the
// auth decision (websocket.go: RegisterClient call), so a nil hub is safe for
// every case that must be rejected. httptest.NewRecorder does not implement
// http.Hijacker, so an ACCEPTED request fails at the upgrade step instead of
// reaching the hub -- which is exactly what lets us assert "not rejected"
// without a Redis-backed hub.
func serve(t *testing.T, target string, header map[string]string) int {
	t.Helper()
	store, _ := tombstones(t)
	return serveWith(t, store, target, header)
}

// serveWith is serve with a chosen tombstone store, for the deletion cases.
func serveWith(t *testing.T, store DeletedAccounts, target string, header map[string]string) int {
	t.Helper()
	h := NewWebSocketHandler(nil, auth.NewJWTValidator(testSecret), store)
	req := httptest.NewRequest(http.MethodGet, target, nil)
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-WebSocket-Version", "13")
	req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.Handle(rec, req)
	return rec.Code
}

// TestHandle_RejectsUnauthenticated is the security contract: a client that
// cannot present a cryptographically valid, non-empty JWT subject MUST NOT be
// admitted. Each case must yield 401.
func TestHandle_RejectsUnauthenticated(t *testing.T) {
	past := time.Now().Add(-1 * time.Hour)
	future := time.Now().Add(1 * time.Hour)

	cases := []struct {
		name   string
		target string
		header map[string]string
	}{
		{"no token at all", "/ws", nil},
		{"malformed token in query", "/ws?token=not-a-jwt-at-all", nil},
		{"empty Authorization Bearer", "/ws", map[string]string{"Authorization": "Bearer "}},
		{"token signed with wrong secret", "/ws?token=" + mint(t, "an-attackers-secret", "victim-id", future), nil},
		{"expired token, correct secret", "/ws?token=" + mint(t, testSecret, "user-1", past), nil},
		{"valid signature but EMPTY sub", "/ws?token=" + mint(t, testSecret, "", future), nil},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := serve(t, tc.target, tc.header)
			if got != http.StatusUnauthorized {
				t.Errorf("admitted an unauthenticated client: got status %d, want %d (%s)",
					got, http.StatusUnauthorized, tc.name)
			}
		})
	}
}

// TestHandle_AcceptsValidToken guards against over-rejection: a properly signed,
// unexpired token with a non-empty subject must get PAST the auth check.
// It cannot reach 101 here because the recorder is not a Hijacker, so the only
// assertion that matters is that it is NOT rejected with 401.
func TestHandle_AcceptsValidToken(t *testing.T) {
	tok := mint(t, testSecret, "legit-user-42", time.Now().Add(1*time.Hour))

	t.Run("via query parameter", func(t *testing.T) {
		if got := serve(t, "/ws?token="+tok, nil); got == http.StatusUnauthorized {
			t.Errorf("rejected a VALID token: got 401, want anything else (observed upgrade-stage status)")
		}
	})

	t.Run("via Authorization header", func(t *testing.T) {
		if got := serve(t, "/ws", map[string]string{"Authorization": "Bearer " + tok}); got == http.StatusUnauthorized {
			t.Errorf("rejected a VALID token via header: got 401, want anything else")
		}
	})
}

// errStore fails every tombstone lookup, for the fail-closed case.
type errStore struct{}

func (errStore) IsAccountDeleted(context.Context, string) (bool, error) {
	return false, errors.New("redis is unreachable")
}

// TestHandle_RejectsDeletedAccount is the other half of the block-purge fix.
//
// This service never reads Postgres, so a valid token outlives the row it names
// by up to JWT_EXPIRES_IN. Account deletion now REMOVES the deleted account's
// blocks from Redis, in both directions, so admitting that subject would put it
// back into the listener pool with the blocks that kept it away from the people
// who blocked it already gone -- and matcher.go:234 checks connectivity for the
// listener only, never that either party still has an account. The tombstone
// rest-api writes at deletion is what makes this unreachable.
func TestHandle_RejectsDeletedAccount(t *testing.T) {
	const deleted = "dddddddd-0000-4000-8000-00000000dead"
	future := time.Now().Add(1 * time.Hour)
	tok := mint(t, testSecret, deleted, future)

	store, mr := tombstones(t)

	// THE FIXTURE, ASSERTED FIRST: without the tombstone this exact request is
	// admitted, so a 401 below cannot be the token's doing.
	if got := serveWith(t, store, "/ws?token="+tok, nil); got == http.StatusUnauthorized {
		t.Fatalf("precondition failed: a deleted account's token was already being rejected with no tombstone present (got 401); this test could not tell the tombstone apart from the token")
	}

	// What rest-api's deleteAccount writes.
	mr.Set(redisClient.KeyPrefixDeletedAccount+deleted, "1")

	t.Run("via query parameter", func(t *testing.T) {
		if got := serveWith(t, store, "/ws?token="+tok, nil); got != http.StatusUnauthorized {
			t.Errorf("admitted a DELETED account: got %d, want %d -- its blocks have been purged, so the matcher would now pair it with whoever blocked it", got, http.StatusUnauthorized)
		}
	})

	t.Run("via Authorization header", func(t *testing.T) {
		if got := serveWith(t, store, "/ws", map[string]string{"Authorization": "Bearer " + tok}); got != http.StatusUnauthorized {
			t.Errorf("admitted a DELETED account via header: got %d, want %d", got, http.StatusUnauthorized)
		}
	})

	t.Run("a live account alongside it is still admitted", func(t *testing.T) {
		// The guard must reject the tombstoned subject and nobody else, or the
		// 401s above would be satisfied by a handler that rejects everyone.
		live := mint(t, testSecret, "aaaaaaaa-0000-4000-8000-0000000000a1", future)
		if got := serveWith(t, store, "/ws?token="+live, nil); got == http.StatusUnauthorized {
			t.Errorf("rejected a LIVE account while a different account was tombstoned: got 401")
		}
	})
}

// TestHandle_TombstoneCheckFailsClosed: a lookup that errors must reject.
//
// Unusual for an availability check, and deliberate. The matcher reads its
// listener set from Redis, so a client admitted while Redis is unreachable
// cannot be matched anyway and loses nothing by being refused -- whereas
// treating a timeout as "probably still has an account" is precisely the hole
// this guard exists to close.
func TestHandle_TombstoneCheckFailsClosed(t *testing.T) {
	tok := mint(t, testSecret, "legit-user-42", time.Now().Add(1*time.Hour))
	if got := serveWith(t, errStore{}, "/ws?token="+tok, nil); got != http.StatusUnauthorized {
		t.Errorf("a failed tombstone lookup admitted the client: got %d, want %d", got, http.StatusUnauthorized)
	}
}

// TestNewWebSocketHandler_RequiresTombstoneStore: nil must not mean "skip the
// check". A guard with a silent off switch is not a guard.
func TestNewWebSocketHandler_RequiresTombstoneStore(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Error("NewWebSocketHandler accepted a nil DeletedAccounts store; a nil-means-skip default would disable the deleted-account check in production without failing a single test")
		}
	}()
	NewWebSocketHandler(nil, auth.NewJWTValidator(testSecret), nil)
}
