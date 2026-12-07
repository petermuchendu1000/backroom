package hub

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/ongero/ws-signaling/internal/models"
	redisClient "github.com/ongero/ws-signaling/internal/redis"
)

// The pairing invariant: the two user IDs on a call: record are the two people the
// matcher paired, and a message arriving on a socket is attributed to whichever of
// those two that socket belongs to — never to the other one, and never to a third
// party who merely knows the ID.
//
// Three of the four handlers that resolve "who is the peer" already check it:
// forwardSignal (hub.go:873-882), handleEndCall (hub.go:718-730) and handleMuteState
// (hub.go:813-820) each compare the sender against BOTH sides and refuse when it
// matches neither. None of those three checks had a test, so a mutant collapsing any
// of them to a two-way if/else survived the whole suite.
//
// handleReport was the one that genuinely had no check, and it is the worst place to
// be missing one: its output is a permanent record about another person
// (StoreReport writes with expiry 0, internal/redis/client.go:302-308) and
// optionally a permanent block (BlockUser, client.go:315-317). Under the owner's
// D7 decision that record is meant to outlive both accounts, so a misattribution
// there is not something the misattributed person can ever remove.
//
// handlePreviewAccept is where the pair is CHOSEN, and it took the accepting socket
// on trust. The matcher refuses to pair a sharer with themselves
// (internal/matching/matcher.go:228-231); the accept path did not, so a client that
// replayed its own shareId — which the server hands it in shareQueued, hub.go:383-389
// — created a call whose two "peers" were one person.

// seedCall stores an active call the way handlePreviewAccept does, so the handlers
// under test read it back through the production code path.
func seedCall(t *testing.T, rdb *redisClient.Client, call models.ActiveCall) {
	t.Helper()

	data, err := json.Marshal(call)
	if err != nil {
		t.Fatalf("marshal call: %v", err)
	}
	if err := rdb.SetCall(context.Background(), call.ID, data, call.CallMode()); err != nil {
		t.Fatalf("store call: %v", err)
	}
}

func pairedCall() models.ActiveCall {
	return models.ActiveCall{
		ID:         "call-1",
		ShareID:    "share-1",
		SharerID:   "sharer-1",
		ListenerID: "listener-2",
		StartedAt:  time.Now().Add(-time.Minute),
		Status:     "active",
		Mode:       models.CallModeVoice,
	}
}

// noMessage asserts nothing is queued for this client. Unlike nextMessage it does not
// consume on success, so it can follow an assertion about an earlier frame.
func noMessage(t *testing.T, c *Client) {
	t.Helper()

	select {
	case raw := <-c.send:
		t.Fatalf("%s: expected no message, got %s", c.userID, raw)
	default:
	}
}

// expectError reads one frame and asserts it is an error with this code.
func expectError(t *testing.T, c *Client, code string) {
	t.Helper()

	var p models.ErrorPayload
	typ := nextMessage(t, c, &p)
	if typ != models.MsgTypeError {
		t.Fatalf("%s: got %q, want error", c.userID, typ)
	}
	if p.Code != code {
		t.Errorf("%s: error code = %q, want %q", c.userID, p.Code, code)
	}
}

// storedReports returns every report: value in Redis.
func storedReports(t *testing.T, rdb *redisClient.Client) []models.Report {
	t.Helper()

	ctx := context.Background()
	keys, err := rdb.Keys(ctx, redisClient.KeyPrefixReport+"*").Result()
	if err != nil {
		t.Fatalf("scan reports: %v", err)
	}

	reports := make([]models.Report, 0, len(keys))
	for _, k := range keys {
		raw, err := rdb.Get(ctx, k).Result()
		if err != nil {
			t.Fatalf("read %s: %v", k, err)
		}
		var r models.Report
		if err := json.Unmarshal([]byte(raw), &r); err != nil {
			t.Fatalf("undecodable report at %s: %v", k, err)
		}
		reports = append(reports, r)
	}
	return reports
}

// A stranger who knows a callId must not be able to manufacture a permanent record
// about the person on it. handleReport resolved the reported user with a bare
// if/else on the sharer, so EVERY sender who was not the sharer — the listener and
// any third party alike — was attributed as reporting the sharer.
//
// Nothing stops a stranger learning a callId: it is in the matchMade payload of both
// peers, in the endCall and report payloads their clients send, and it is a plain
// UUID in a log line (hub.go:616). The report that comes out of this names the
// sharer, never expires, and under owner decision D7 is designed to survive the
// deletion of both accounts.
func TestHandleReport_AStrangerCannotManufactureAReportAboutASharer(t *testing.T) {
	h, rdb := testHub(t)
	seedCall(t, rdb, pairedCall())

	connect(t, h, "sharer-1")
	connect(t, h, "listener-2")
	stranger := connect(t, h, "stranger-3")

	h.handleReport(stranger, map[string]interface{}{
		"callId":    "call-1",
		"reason":    "abuse",
		"details":   "fabricated",
		"blockUser": true,
	})

	if reports := storedReports(t, rdb); len(reports) != 0 {
		t.Errorf("a stranger's report was stored: %+v", reports)
	}

	blocked, err := rdb.GetBlockedUsers(context.Background(), "stranger-3")
	if err != nil {
		t.Fatalf("read blocks: %v", err)
	}
	if len(blocked) != 0 {
		t.Errorf("a stranger's block was written: %v", blocked)
	}

	expectError(t, stranger, "notInCall")
	noMessage(t, stranger)
}

// Both real directions must be attributed to the OTHER peer, not to a fixed side.
// This is the regression lock on the fix: a mutant that always reports the sharer
// passes the sharer-reports-listener case only by accident of the if/else order, and
// a mutant that always reports the listener fails the other half.
func TestHandleReport_AttributesEachPeersReportToTheOtherPeer(t *testing.T) {
	cases := []struct {
		reporter     string
		wantReported string
	}{
		{reporter: "sharer-1", wantReported: "listener-2"},
		{reporter: "listener-2", wantReported: "sharer-1"},
	}

	for _, c := range cases {
		t.Run(c.reporter, func(t *testing.T) {
			h, rdb := testHub(t)
			seedCall(t, rdb, pairedCall())

			reporter := connect(t, h, c.reporter)

			h.handleReport(reporter, map[string]interface{}{
				"callId":    "call-1",
				"reason":    "abuse",
				"blockUser": true,
			})

			reports := storedReports(t, rdb)
			if len(reports) != 1 {
				t.Fatalf("stored %d reports, want 1: %+v", len(reports), reports)
			}
			if reports[0].ReporterID != c.reporter {
				t.Errorf("ReporterID = %q, want %q", reports[0].ReporterID, c.reporter)
			}
			if reports[0].ReportedID != c.wantReported {
				t.Errorf("ReportedID = %q, want %q", reports[0].ReportedID, c.wantReported)
			}

			blocked, err := rdb.GetBlockedUsers(context.Background(), c.reporter)
			if err != nil {
				t.Fatalf("read blocks: %v", err)
			}
			if len(blocked) != 1 || blocked[0] != c.wantReported {
				t.Errorf("blocked = %v, want [%s]", blocked, c.wantReported)
			}

			var p struct {
				ReportID string `json:"reportId"`
			}
			if typ := nextMessage(t, reporter, &p); typ != models.MsgTypeReportReceived {
				t.Fatalf("got %q, want reportReceived", typ)
			}
		})
	}
}

// A report whose call has already left Redis is the ordinary case, not an attack: the
// app's report screen is reached after the call ends, and handleEndCall deletes the
// call record (hub.go:767). With no record there is no pair to check against, so the
// report is still stored — with no reported user and no block, exactly as before.
// Refusing here instead would have thrown away every genuine post-call report.
func TestHandleReport_AReportAfterTheCallIsGoneIsStillStored(t *testing.T) {
	h, rdb := testHub(t)

	reporter := connect(t, h, "listener-2")

	h.handleReport(reporter, map[string]interface{}{
		"callId":    "call-already-ended",
		"reason":    "abuse",
		"blockUser": true,
	})

	reports := storedReports(t, rdb)
	if len(reports) != 1 {
		t.Fatalf("stored %d reports, want 1: %+v", len(reports), reports)
	}
	if reports[0].ReportedID != "" {
		t.Errorf("ReportedID = %q, want empty — the pair is unknowable", reports[0].ReportedID)
	}

	if typ := nextMessage(t, reporter, nil); typ != models.MsgTypeReportReceived {
		t.Fatalf("got %q, want reportReceived", typ)
	}
}

// The matcher will not pair a sharer with themselves (matcher.go:228-231), so no call
// the matcher made ever has SharerID == ListenerID. handlePreviewAccept accepted
// whatever socket arrived with a valid shareId, including the sharer's own — and the
// server hands the sharer that shareId in shareQueued (hub.go:383-389).
//
// The result is not merely odd: forwardSignal resolves the peer as the sharer's own
// ID and echoes every offer, answer and ICE candidate back at them (hub.go:873-889),
// and the share is deleted, so the matcher can never offer it to a real listener.
func TestHandlePreviewAccept_ASharerCannotAcceptTheirOwnShare(t *testing.T) {
	h, rdb := testHub(t)
	seedShare(t, rdb, acceptedShare(models.CallModeVoice))

	sharer := connect(t, h, "sharer-1")

	h.handlePreviewAccept(sharer, map[string]interface{}{"shareId": "share-1"})

	expectError(t, sharer, "selfMatch")
	noMessage(t, sharer)

	ctx := context.Background()
	if _, err := rdb.GetUserCall(ctx, "sharer-1"); err == nil {
		t.Error("a call was created with one person on both sides")
	}
	if _, err := rdb.GetShare(ctx, "share-1"); err != nil {
		t.Errorf("the share was consumed by the self-accept: %v", err)
	}
}

// Regression locks on the three membership checks that already existed and had no
// test. Each handler resolves the peer from the call record; collapsing any of them
// to a two-way if/else makes a third party's socket read as one of the peers.
func TestPeerResolution_RefusesASocketThatIsOnNeitherSide(t *testing.T) {
	cases := []struct {
		name      string
		call      func(h *Hub, c *Client)
		wantError string // "" means the handler refuses silently
	}{
		{
			name: "webrtc offer",
			call: func(h *Hub, c *Client) {
				h.handleWebRTCOffer(c, map[string]interface{}{"callId": "call-1", "sdp": "v=0"})
			},
			wantError: "notInCall",
		},
		{
			name: "ice candidate",
			call: func(h *Hub, c *Client) {
				h.handleICE(c, map[string]interface{}{"callId": "call-1", "candidate": "cand"})
			},
			wantError: "notInCall",
		},
		{
			name: "end call",
			call: func(h *Hub, c *Client) {
				h.handleEndCall(c, map[string]interface{}{"callId": "call-1"})
			},
			wantError: "notInCall",
		},
		{
			name: "mute state",
			call: func(h *Hub, c *Client) {
				h.handleMuteState(c, map[string]interface{}{"callId": "call-1", "muted": true})
			},
			wantError: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, rdb := testHub(t)
			seedCall(t, rdb, pairedCall())

			sharer := connect(t, h, "sharer-1")
			listener := connect(t, h, "listener-2")
			stranger := connect(t, h, "stranger-3")

			tc.call(h, stranger)

			// Neither peer may hear anything caused by a stranger's message.
			noMessage(t, sharer)
			noMessage(t, listener)

			if tc.wantError == "" {
				noMessage(t, stranger)
				return
			}
			expectError(t, stranger, tc.wantError)
			noMessage(t, stranger)
		})
	}
}

// The mirror of the above: a real peer's message must still reach the other one, so
// the refusal above is not simply "nothing is ever forwarded".
func TestPeerResolution_ForwardsBetweenTheTwoRealPeers(t *testing.T) {
	cases := []struct {
		name string
		from string
		to   string
	}{
		{name: "sharer to listener", from: "sharer-1", to: "listener-2"},
		{name: "listener to sharer", from: "listener-2", to: "sharer-1"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, rdb := testHub(t)
			seedCall(t, rdb, pairedCall())

			clients := map[string]*Client{
				"sharer-1":   connect(t, h, "sharer-1"),
				"listener-2": connect(t, h, "listener-2"),
			}
			stranger := connect(t, h, "stranger-3")

			h.handleWebRTCOffer(clients[tc.from], map[string]interface{}{
				"callId": "call-1", "sdp": "v=0",
			})

			if typ := nextMessage(t, clients[tc.to], nil); typ != models.MsgTypeWebRTCOffer {
				t.Fatalf("%s got %q, want webrtc/offer", tc.to, typ)
			}
			noMessage(t, clients[tc.from])
			noMessage(t, stranger)
		})
	}
}
