package hub

import (
	"encoding/json"
	"testing"

	"github.com/ongero/ws-signaling/internal/models"
)

// These tests used to live in internal/matching, against a copy of
// buildMatchMadeMessages reached only through Matcher.CreateMatch — a function with
// no callers anywhere in the repository. They passed. They proved nothing, because
// the code under test never ran: the payload they were asserting on was built, in
// production, by handlePreviewAccept in this package, from a separate hand-written
// literal that nothing checked.
//
// That is the failure these tests are now shaped to prevent. Every assertion below
// is on the function handlePreviewAccept calls at hub.go, so the three ways a
// matchMade payload has already been shipped broken are each covered by something
// that can go red:
//
//   - no TURN server, so ICE failed for any pair that could not reach each other
//     directly and the app turned WebRTCState.FAILED into CallState.ENDED;
//   - no duration, so a sharer who chose 30 minutes got the client's 10-minute
//     default and the countdown ended the call early;
//   - and now, no mode, which would put a phone into a voice call its owner asked to
//     be a text one.

func testShare() *models.ShareRequest {
	return &models.ShareRequest{
		ID:              "share-1",
		SharerID:        "sharer-1",
		Topic:           "grief",
		Tone:            "gentle",
		PreviewText:     "lost someone close",
		DurationMinutes: 30,
		Mode:            models.CallModeVoice,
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

// The mode decides whether each phone opens a microphone or a keyboard. Both sides
// must be told the same thing: if they disagree, one person talks into a call the
// other is typing into, and neither has any way to see why.
func TestBuildMatchMadeMessages_BothSidesGetTheSameMode(t *testing.T) {
	for _, mode := range []models.CallMode{models.CallModeVoice, models.CallModeText} {
		t.Run(string(mode), func(t *testing.T) {
			share := testShare()
			share.Mode = mode

			sharerMsg, listenerMsg := buildMatchMadeMessages(testCall(), share, nil, nil)
			sp := payloadOf(t, sharerMsg)
			lp := payloadOf(t, listenerMsg)

			if sp.Mode != mode || lp.Mode != mode {
				t.Errorf("sharer got %q and listener got %q, want both %q", sp.Mode, lp.Mode, mode)
			}
		})
	}
}

// A share queued before Quiet Mode shipped has no mode field and decodes with the
// empty string. Passing that straight through would hand both phones a mode neither
// can act on, in the middle of an upgrade — which is the one moment it would happen.
func TestBuildMatchMadeMessages_AShareWithNoModeIsAVoiceCall(t *testing.T) {
	share := testShare()
	share.Mode = ""

	sharerMsg, listenerMsg := buildMatchMadeMessages(testCall(), share, nil, nil)

	for name, msg := range map[string]models.Message{"sharer": sharerMsg, "listener": listenerMsg} {
		if got := payloadOf(t, msg).Mode; got != models.CallModeVoice {
			t.Errorf("%s: Mode = %q, want %q", name, got, models.CallModeVoice)
		}
	}
}

// omitempty is deliberately absent from Mode, because a client cannot tell a dropped
// field from a server that never knew about modes. Assert it reaches the wire.
func TestBuildMatchMadeMessages_ModeSurvivesSerialisation(t *testing.T) {
	share := testShare()
	share.Mode = models.CallModeText

	sharerMsg, _ := buildMatchMadeMessages(testCall(), share, nil, nil)

	raw, err := json.Marshal(sharerMsg.Payload)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}

	got, present := decoded["mode"]
	if !present {
		t.Fatalf("mode absent from the wire payload: %s", raw)
	}
	if got != "text" {
		t.Errorf("mode = %v, want \"text\"", got)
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
