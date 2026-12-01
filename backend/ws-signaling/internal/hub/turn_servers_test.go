package hub

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ongero/ws-signaling/internal/models"
)

// There were no tests in this package, which is how a matchMade payload carrying no
// TURN server at all reached production: the matcher had `// TODO: Generate TURN
// credentials` above a hardcoded STUN-only list, so automatically matched calls
// offered no relay. Peers who could not reach each other directly failed ICE, and the
// app maps WebRTCState.FAILED to CallState.ENDED — the call dropped the instant it
// connected, and nothing on the server looked wrong because coturn itself was fine.
//
// These tests assert the invariant that was violated: when a TURN secret is
// configured, every list handed to a peer offers a relay, with a credential that
// verifies against the secret.

const (
	testTurnURL    = "turn:turn.example.com:3478"
	testTurnSecret = "test-secret-not-a-real-one"
)

// hasRelay reports whether the list offers anything that can relay media. STUN only
// discovers an address; it cannot carry packets for peers behind symmetric NAT.
func hasRelay(servers []models.TurnServer) bool {
	for _, s := range servers {
		for _, u := range s.URLs {
			if strings.HasPrefix(u, "turn:") || strings.HasPrefix(u, "turns:") {
				return true
			}
		}
	}
	return false
}

func TestTurnServersFor_OffersARelayWithAVerifiableCredential(t *testing.T) {
	h := NewHub(nil, testTurnURL, testTurnSecret, time.Hour)

	got := h.TurnServersFor("user-42")

	if !hasRelay(got) {
		t.Fatalf("no turn: or turns: URL offered, so a relayed call is impossible; got %+v", got)
	}

	var relay *models.TurnServer
	for i := range got {
		for _, u := range got[i].URLs {
			if strings.HasPrefix(u, "turn:") {
				relay = &got[i]
			}
		}
	}
	if relay == nil {
		t.Fatal("hasRelay said yes but no turn: entry was found — the test is wrong")
	}

	if relay.URLs[0] != testTurnURL {
		t.Errorf("relay URL = %q, want %q", relay.URLs[0], testTurnURL)
	}

	// coturn's use-auth-secret mode expects username "<unix expiry>:<id>" and
	// credential base64(HMAC-SHA1(secret, username)). Recomputed here rather than by
	// calling the same Mint the code uses, so this checks the format rather than
	// agreeing with itself.
	parts := strings.SplitN(relay.Username, ":", 2)
	if len(parts) != 2 {
		t.Fatalf("username %q is not <expiry>:<id>", relay.Username)
	}
	expiry, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil {
		t.Fatalf("username expiry %q is not an integer: %v", parts[0], err)
	}
	if expiry <= time.Now().Unix() {
		t.Errorf("credential is already expired: expiry=%d, now=%d", expiry, time.Now().Unix())
	}
	if parts[1] != "user-42" {
		t.Errorf("username carries id %q, want %q — coturn logs would not trace to the account", parts[1], "user-42")
	}

	mac := hmac.New(sha1.New, []byte(testTurnSecret))
	mac.Write([]byte(relay.Username))
	want := base64.StdEncoding.EncodeToString(mac.Sum(nil))
	if relay.Credential != want {
		t.Errorf("credential does not verify against the secret; coturn would reject every allocation")
	}
}

func TestTurnServersFor_EachUserGetsTheirOwnCredential(t *testing.T) {
	h := NewHub(nil, testTurnURL, testTurnSecret, time.Hour)

	a := h.TurnServersFor("sharer-1")
	b := h.TurnServersFor("listener-2")

	if a[0].Username == b[0].Username {
		t.Errorf("both peers got the same username %q — an allocation could not be traced to one account", a[0].Username)
	}
	if !strings.HasSuffix(a[0].Username, ":sharer-1") || !strings.HasSuffix(b[0].Username, ":listener-2") {
		t.Errorf("usernames do not carry their own account ids: %q and %q", a[0].Username, b[0].Username)
	}
}

func TestTurnServersFor_NoSecretOffersStunOnly(t *testing.T) {
	h := NewHub(nil, testTurnURL, "", time.Hour)

	got := h.TurnServersFor("user-42")

	if hasRelay(got) {
		t.Errorf("a relay was offered with no secret configured; coturn would reject it and the failure would surface as an unexplained dropped call: %+v", got)
	}
	if len(got) == 0 {
		t.Error("no servers at all: without even STUN, peers cannot discover their public address")
	}
}

// Guards the shape the matcher depends on. notifyMatch calls TurnServersFor once per
// peer and puts the result straight into MatchMadePayload.TurnServers; if this ever
// returned an empty slice for a configured hub, the payload would again carry no
// relay and calls would drop with nothing in the logs to say why.
func TestTurnServersFor_NeverReturnsEmptyForAConfiguredHub(t *testing.T) {
	h := NewHub(nil, testTurnURL, testTurnSecret, time.Hour)
	for _, id := range []string{"a", "b", "", "user-with-a-very-long-identifier-0123456789"} {
		t.Run(fmt.Sprintf("id=%q", id), func(t *testing.T) {
			if got := h.TurnServersFor(id); len(got) == 0 {
				t.Error("returned an empty list")
			}
		})
	}
}
