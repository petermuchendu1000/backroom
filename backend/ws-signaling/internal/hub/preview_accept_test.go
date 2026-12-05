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

// handlePreviewAccept is where a call is created — the only place in the server that
// does it. Until these tests it had no coverage at all, because it needs Redis and
// two connected sockets, and the cost of that gap is on record: the payload it
// assembles was hand-written, nothing checked it, and a sibling copy of the same
// logic in internal/matching was tested instead. That copy had no callers.
//
// A mutant proved the gap was still open after the builder was extracted. Replacing
// `listenerTurn := h.turnServersFor(client.userID)` with an empty slice — a listener
// handed no relay, which is a call that fails for every pair behind carrier NAT —
// left the whole suite green. These tests kill it.
//
// miniredis is an in-process Redis, so this is the real client code against a real
// RESP server, not a hand-written fake that agrees with whatever the code does.

// testHub returns a hub backed by an in-process Redis, and a cleanup.
func testHub(t *testing.T) (*Hub, *redisClient.Client) {
	t.Helper()

	mr := miniredis.RunT(t)
	rdb := redisClient.NewClient("redis://" + mr.Addr())
	t.Cleanup(func() { _ = rdb.Close() })

	return NewHub(rdb, testTurnURL, testTurnSecret, time.Hour), rdb
}

// connect puts a client in the hub's map with a buffered send channel, which is what
// sendToClient needs and all a test needs to read what was sent.
func connect(t *testing.T, h *Hub, userID string) *Client {
	t.Helper()

	c := &Client{hub: h, send: make(chan []byte, 8), userID: userID}
	h.mu.Lock()
	h.clients[userID] = c
	h.mu.Unlock()
	return c
}

// nextMessage reads one message from a client, decoding the payload into out.
func nextMessage(t *testing.T, c *Client, out interface{}) models.MessageType {
	t.Helper()

	select {
	case raw := <-c.send:
		var envelope struct {
			Type    models.MessageType `json:"type"`
			Payload json.RawMessage    `json:"payload"`
		}
		if err := json.Unmarshal(raw, &envelope); err != nil {
			t.Fatalf("%s: undecodable message %s: %v", c.userID, raw, err)
		}
		if out != nil {
			if err := json.Unmarshal(envelope.Payload, out); err != nil {
				t.Fatalf("%s: undecodable payload %s: %v", c.userID, envelope.Payload, err)
			}
		}
		return envelope.Type
	default:
		t.Fatalf("%s: expected a message, got none", c.userID)
		return ""
	}
}

// seedShare stores a share the way handleShareRequest would, so handlePreviewAccept
// reads it back through the same code path it uses in production.
func seedShare(t *testing.T, rdb *redisClient.Client, share models.ShareRequest) {
	t.Helper()

	data, err := json.Marshal(share)
	if err != nil {
		t.Fatalf("marshal share: %v", err)
	}
	if err := rdb.SetShare(context.Background(), share.ID, data); err != nil {
		t.Fatalf("store share: %v", err)
	}
}

func acceptedShare(mode models.CallMode) models.ShareRequest {
	return models.ShareRequest{
		ID:              "share-1",
		SharerID:        "sharer-1",
		Topic:           "grief",
		Tone:            "gentle",
		PreviewText:     "lost someone close",
		DurationMinutes: 30,
		Mode:            mode,
		CreatedAt:       time.Now(),
		ExpiresAt:       time.Now().Add(5 * time.Minute),
	}
}

// The mutant that survived: both peers must be handed a relay, not just a STUN
// server. Asserted on what actually leaves the hub, so mutating either
// turnServersFor call site is caught.
func TestHandlePreviewAccept_BothPeersAreHandedARelay(t *testing.T) {
	h, rdb := testHub(t)
	seedShare(t, rdb, acceptedShare(models.CallModeVoice))

	sharer := connect(t, h, "sharer-1")
	listener := connect(t, h, "listener-2")

	h.handlePreviewAccept(listener, map[string]interface{}{"shareId": "share-1"})

	for name, c := range map[string]*Client{"sharer": sharer, "listener": listener} {
		var p models.MatchMadePayload
		if typ := nextMessage(t, c, &p); typ != models.MsgTypeMatchMade {
			t.Fatalf("%s: first message was %q, want matchMade", name, typ)
		}
		if !hasRelay(p.TurnServers) {
			t.Errorf("%s: no relay in %+v — this call fails for any pair behind carrier NAT",
				name, p.TurnServers)
		}
	}
}

// Each side's credential carries its own account id, so a coturn allocation traces
// back to one person. Sharing one credential loses that, and was the previous bug.
func TestHandlePreviewAccept_EachPeerGetsItsOwnCredential(t *testing.T) {
	h, rdb := testHub(t)
	seedShare(t, rdb, acceptedShare(models.CallModeVoice))

	sharer := connect(t, h, "sharer-1")
	listener := connect(t, h, "listener-2")

	h.handlePreviewAccept(listener, map[string]interface{}{"shareId": "share-1"})

	var sp, lp models.MatchMadePayload
	nextMessage(t, listener, &lp)
	nextMessage(t, sharer, &sp)

	if sp.TurnServers[0].Username == lp.TurnServers[0].Username {
		t.Errorf("both peers were given the credential %q", sp.TurnServers[0].Username)
	}
	if sp.Role != "sharer" || lp.Role != "listener" {
		t.Errorf("roles crossed: sharer got %q, listener got %q", sp.Role, lp.Role)
	}
}

// The mode the sharer chose must reach both phones unchanged. A disagreement here is
// one person talking into a call the other is typing into.
func TestHandlePreviewAccept_CarriesTheModeAndDurationToBothPeers(t *testing.T) {
	for _, mode := range []models.CallMode{models.CallModeVoice, models.CallModeText} {
		t.Run(string(mode), func(t *testing.T) {
			h, rdb := testHub(t)
			seedShare(t, rdb, acceptedShare(mode))

			sharer := connect(t, h, "sharer-1")
			listener := connect(t, h, "listener-2")

			h.handlePreviewAccept(listener, map[string]interface{}{"shareId": "share-1"})

			for name, c := range map[string]*Client{"sharer": sharer, "listener": listener} {
				var p models.MatchMadePayload
				nextMessage(t, c, &p)
				if p.Mode != mode {
					t.Errorf("%s: Mode = %q, want %q", name, p.Mode, mode)
				}
				if p.DurationMinutes != 30 {
					t.Errorf("%s: DurationMinutes = %d, want 30", name, p.DurationMinutes)
				}
			}
		})
	}
}

// A share written by the previous build has no mode field. Mid-upgrade is exactly
// when that happens, and it must read as a voice call rather than as "".
func TestHandlePreviewAccept_AShareFromBeforeQuietModeIsAVoiceCall(t *testing.T) {
	h, rdb := testHub(t)

	// Written as the old build wrote it: no mode key in the JSON at all.
	legacy := `{"id":"share-1","sharerId":"sharer-1","topic":"grief","tone":"gentle",` +
		`"previewText":"lost someone close","durationMinutes":15}`
	if err := rdb.SetShare(context.Background(), "share-1", []byte(legacy)); err != nil {
		t.Fatalf("store legacy share: %v", err)
	}

	sharer := connect(t, h, "sharer-1")
	listener := connect(t, h, "listener-2")

	h.handlePreviewAccept(listener, map[string]interface{}{"shareId": "share-1"})

	var p models.MatchMadePayload
	nextMessage(t, listener, &p)
	if p.Mode != models.CallModeVoice {
		t.Errorf("Mode = %q, want %q", p.Mode, models.CallModeVoice)
	}
	nextMessage(t, sharer, nil)
}

// handleShareRequest is the only place a mode is normalized. If it stopped, an
// unrecognised string would be stored and handed on to both phones verbatim.
func TestHandleShareRequest_NormalizesTheModeBeforeStoringIt(t *testing.T) {
	cases := map[string]models.CallMode{
		"text":  models.CallModeText,
		"voice": models.CallModeVoice,
		"Text":  models.CallModeVoice, // not this app
		"video": models.CallModeVoice, // a mode this build does not know
	}

	for sent, want := range cases {
		t.Run(sent, func(t *testing.T) {
			h, rdb := testHub(t)
			sharer := connect(t, h, "sharer-1")

			h.handleShareRequest(sharer, map[string]interface{}{
				"topic": "grief", "tone": "gentle", "intent": "hello",
				"duration": float64(10), "mode": sent,
			})

			var queued struct {
				ShareID string `json:"shareId"`
			}
			if typ := nextMessage(t, sharer, &queued); typ != models.MsgTypeShareQueued {
				t.Fatalf("got %q, want shareQueued", typ)
			}

			raw, err := rdb.GetShare(context.Background(), queued.ShareID)
			if err != nil {
				t.Fatalf("share %s not stored: %v", queued.ShareID, err)
			}
			var stored models.ShareRequest
			if err := json.Unmarshal([]byte(raw), &stored); err != nil {
				t.Fatalf("stored share undecodable: %v", err)
			}
			// Asserted on the raw field, not through CallMode(). The accessor
			// normalizes a second time, so asserting through it passes whether or
			// not handleShareRequest normalized at all — a mutant that stored the
			// mode verbatim survived exactly that mistake. What is written to Redis
			// is what any future reader sees, accessor or not.
			if stored.Mode != want {
				t.Errorf("sent mode %q, Redis holds %q, want %q", sent, stored.Mode, want)
			}
			if stored.CallMode() != want {
				t.Errorf("sent mode %q, CallMode() = %q, want %q", sent, stored.CallMode(), want)
			}
		})
	}
}

// A share sent with no mode at all — every client in the field today — is a voice
// call, and must not become a text one.
func TestHandleShareRequest_NoModeIsAVoiceCall(t *testing.T) {
	h, rdb := testHub(t)
	sharer := connect(t, h, "sharer-1")

	h.handleShareRequest(sharer, map[string]interface{}{
		"topic": "grief", "tone": "gentle", "intent": "hello", "duration": float64(10),
	})

	var queued struct {
		ShareID string `json:"shareId"`
	}
	nextMessage(t, sharer, &queued)

	raw, _ := rdb.GetShare(context.Background(), queued.ShareID)
	var stored models.ShareRequest
	if err := json.Unmarshal([]byte(raw), &stored); err != nil {
		t.Fatalf("stored share undecodable: %v", err)
	}
	if stored.CallMode() != models.CallModeVoice {
		t.Errorf("CallMode() = %q, want voice", stored.CallMode())
	}
}

// handleAvailability is what puts a listener in the text-capable set. If it stopped
// reading `modes`, no listener would ever be eligible for a text share and Quiet
// Mode would simply never match — silently, since an unmatched share just retries.
func TestHandleAvailability_RecordsWhichModesTheBuildCanHold(t *testing.T) {
	cases := []struct {
		name        string
		payload     map[string]interface{}
		wantCapable bool
	}{
		{
			name:        "a build that announces text",
			payload:     map[string]interface{}{"available": true, "modes": []interface{}{"voice", "text"}},
			wantCapable: true,
		},
		{
			name:        "a build that announces voice only",
			payload:     map[string]interface{}{"available": true, "modes": []interface{}{"voice"}},
			wantCapable: false,
		},
		{
			name:        "every build released before Quiet Mode",
			payload:     map[string]interface{}{"available": true},
			wantCapable: false,
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h, rdb := testHub(t)
			listener := connect(t, h, "listener-2")

			h.handleAvailability(listener, c.payload)

			eligible, err := rdb.GetAvailableListenersForMode(context.Background(), models.CallModeText)
			if err != nil {
				t.Fatalf("intersect: %v", err)
			}
			got := len(eligible) == 1 && eligible[0] == "listener-2"
			if got != c.wantCapable {
				t.Errorf("eligible for text = %v (set %v), want %v", got, eligible, c.wantCapable)
			}

			// Voice eligibility must be unaffected either way, or announcing modes
			// would cost a listener the voice calls they already took.
			voice, err := rdb.GetAvailableListenersForMode(context.Background(), models.CallModeVoice)
			if err != nil {
				t.Fatalf("members: %v", err)
			}
			if len(voice) != 1 || voice[0] != "listener-2" {
				t.Errorf("voice eligibility = %v, want [listener-2]", voice)
			}
		})
	}
}
