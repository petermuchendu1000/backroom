package matching

import (
	"encoding/json"
	"testing"

	"github.com/ongero/ws-signaling/internal/models"
)

// This package had no tests, and two separate bugs shipped in the same payload.
//
// First, matchMade carried no TURN server: a `// TODO: Generate TURN credentials`
// above a hardcoded STUN-only list. Peers who could not reach each other directly
// failed ICE, and the app maps WebRTCState.FAILED to CallState.ENDED — the call ended
// the moment it connected.
//
// Second, it carried no duration, topic or intent. The app falls back to 10 minutes
// (SignalingClient optInt default), so a sharer who asked for 30 got 10 and the call
// ended early via the countdown at InCallScreen.kt:203.
//
// Both were invisible because asserting on a matchMade payload used to require a live
// hub and two connected sockets. buildMatchMadeMessages is pure so these can be
// ordinary table tests.

func testShare() *models.ShareRequest {
	return &models.ShareRequest{
		ID:              "share-1",
		SharerID:        "sharer-1",
		Topic:           "grief",
		Tone:            "gentle",
		PreviewText:     "lost someone close",
		DurationMinutes: 30,
	}
}

func testCall() *models.ActiveCall {
	return &models.ActiveCall{
		ID:         "call-1",
		ShareID:    "share-1",
		SharerID:   "sharer-1",
		ListenerID: "listener-2",
	}
}

func payloadOf(t *testing.T, m models.Message) models.MatchMadePayload {
	t.Helper()
	p, ok := m.Payload.(models.MatchMadePayload)
	if !ok {
		t.Fatalf("payload is %T, not MatchMadePayload", m.Payload)
	}
	return p
}

func TestBuildMatchMadeMessages_CarriesTheShareDuration(t *testing.T) {
	share := testShare()
	sharerMsg, listenerMsg := buildMatchMadeMessages(testCall(), share, nil, nil)

	for name, msg := range map[string]models.Message{"sharer": sharerMsg, "listener": listenerMsg} {
		p := payloadOf(t, msg)
		if p.DurationMinutes != share.DurationMinutes {
			t.Errorf("%s: DurationMinutes = %d, want %d — the app would fall back to 10 and end the call early",
				name, p.DurationMinutes, share.DurationMinutes)
		}
		if p.Topic != share.Topic {
			t.Errorf("%s: Topic = %q, want %q", name, p.Topic, share.Topic)
		}
		if p.Intent != share.PreviewText {
			t.Errorf("%s: Intent = %q, want %q", name, p.Intent, share.PreviewText)
		}
	}
}

// omitempty on DurationMinutes means a zero is dropped from the JSON entirely, and the
// client then applies its own default. That is survivable but it hides the problem, so
// assert the field actually appears on the wire for a real duration.
func TestBuildMatchMadeMessages_DurationSurvivesSerialisation(t *testing.T) {
	sharerMsg, _ := buildMatchMadeMessages(testCall(), testShare(), nil, nil)

	raw, err := json.Marshal(sharerMsg.Payload)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}

	got, present := decoded["durationMinutes"]
	if !present {
		t.Fatalf("durationMinutes absent from the wire payload: %s", raw)
	}
	if got != float64(30) {
		t.Errorf("durationMinutes = %v, want 30", got)
	}
}

func TestBuildMatchMadeMessages_EachSideGetsItsOwnRoleAndTurnServers(t *testing.T) {
	sharerTurn := []models.TurnServer{{URLs: []string{"turn:turn.example.com:3478"}, Username: "1:sharer-1"}}
	listenerTurn := []models.TurnServer{{URLs: []string{"turn:turn.example.com:3478"}, Username: "1:listener-2"}}

	sharerMsg, listenerMsg := buildMatchMadeMessages(testCall(), testShare(), sharerTurn, listenerTurn)

	sp := payloadOf(t, sharerMsg)
	lp := payloadOf(t, listenerMsg)

	if sp.Role != "sharer" {
		t.Errorf("sharer payload Role = %q", sp.Role)
	}
	if lp.Role != "listener" {
		t.Errorf("listener payload Role = %q", lp.Role)
	}

	if len(sp.TurnServers) == 0 || len(lp.TurnServers) == 0 {
		t.Fatal("a matchMade with no TURN servers is a call that fails for any NAT'd pair")
	}
	if sp.TurnServers[0].Username == lp.TurnServers[0].Username {
		t.Error("both sides were given the same credential; each must carry its own account id")
	}
}

func TestBuildMatchMadeMessages_IdentifiesTheCallAndBothParties(t *testing.T) {
	call := testCall()
	sharerMsg, listenerMsg := buildMatchMadeMessages(call, testShare(), nil, nil)

	for name, msg := range map[string]models.Message{"sharer": sharerMsg, "listener": listenerMsg} {
		p := payloadOf(t, msg)
		if p.CallID != call.ID || p.SharerID != call.SharerID || p.ListenerID != call.ListenerID {
			t.Errorf("%s: identities wrong: %+v", name, p)
		}
		if msg.Type != models.MsgTypeMatchMade {
			t.Errorf("%s: Type = %q, want %q", name, msg.Type, models.MsgTypeMatchMade)
		}
	}
}
