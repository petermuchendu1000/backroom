package hub

import "github.com/ongero/ws-signaling/internal/models"

// buildMatchMadeMessages produces the two matchMade messages for a match.
//
// Pure: no I/O, no clock, no hub, no Redis. Everything it needs is an argument, so a
// test can assert on the payload directly instead of standing up a hub and two
// sockets.
//
// It lives in this package, beside handlePreviewAccept, because that is the only
// place in the server that creates a call. An identical function used to live in
// internal/matching, reached through Matcher.CreateMatch — which has no callers
// anywhere in the repository. Three tests asserted on it and passed, and the TURN
// servers they proved were present were being proved present in code that never ran.
// A test that cannot fail for the reason it was written is worse than no test, so the
// builder and its tests moved here, onto the live path.
//
// `share` is the one the match was made from, already held by the caller, so topic,
// intent, duration and mode cost a pointer dereference rather than a Redis round trip.
func buildMatchMadeMessages(
	call *models.ActiveCall,
	share *models.ShareRequest,
	sharerTurn, listenerTurn []models.TurnServer,
) (sharerMsg, listenerMsg models.Message) {
	base := models.MatchMadePayload{
		CallID:          call.ID,
		SharerID:        call.SharerID,
		ListenerID:      call.ListenerID,
		Topic:           share.Topic,
		Intent:          share.PreviewText,
		DurationMinutes: share.DurationMinutes,
		// Through the accessor, not the field: a share stored before Quiet Mode
		// existed decodes with an empty mode, and the empty string is not something
		// either phone can act on.
		Mode: share.CallMode(),
	}

	sharerPayload := base
	sharerPayload.Role = "sharer"
	sharerPayload.TurnServers = sharerTurn

	listenerPayload := base
	listenerPayload.Role = "listener"
	listenerPayload.TurnServers = listenerTurn

	return models.Message{Type: models.MsgTypeMatchMade, Payload: sharerPayload},
		models.Message{Type: models.MsgTypeMatchMade, Payload: listenerPayload}
}
