package hub

// redactToken renders a credential for a log line without printing it and without
// panicking on a short one.
//
// The previous inline form, token[:20] + token[len(token)-10:], did both things
// wrong. It panicked on any client-supplied token under 20 bytes — which, with no
// recover() in this service, terminated the process for every connected user — and
// on a token of 21 bytes it printed 30 characters of a 21-character secret, i.e.
// all of it.
//
// Keeping head and tail is deliberate: it is enough to correlate two log lines about
// the same device without being enough to push to it.
func redactToken(token string) string {
	const head, tail = 20, 10

	// Below head+tail there is no middle left to hide, so nothing may be shown.
	if len(token) <= head+tail {
		return "[redacted]"
	}
	return token[:head] + "..." + token[len(token)-tail:]
}
