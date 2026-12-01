package hub

// Call length bounds, in minutes.
//
// These are the values the app offers: SelectDurationScreen.kt:42-45 lists 5, 10, 15
// and 30, the last behind the premium tier. They are not policy invented here — the
// signalling service has no idea what a user is entitled to, so this is a sanity
// bound, not an entitlement check. Whatever enforces tiers lives in the REST API.
const (
	minDurationMinutes     = 5
	maxDurationMinutes     = 30
	defaultDurationMinutes = 10
)

// clampDuration bounds a client-supplied call length.
//
// Nothing used to check this value. It reaches the client as
// remainingSeconds = durationMinutes * 60, which drives
//
//	while (remainingSeconds > 0) { ... }
//	// falls through unconditionally:
//	CallManager.endCall()
//
// in InCallScreen.kt:203-215. Zero or negative skips the loop and ends the call on
// its first frame — outwardly identical to a call that failed ICE, and it would be
// diagnosed as the same bug. Bounding it on the server fixes every client at once,
// including ones already installed that will never be updated.
func clampDuration(minutes int) int {
	switch {
	case minutes < minDurationMinutes:
		return minDurationMinutes
	case minutes > maxDurationMinutes:
		return maxDurationMinutes
	default:
		return minutes
	}
}
