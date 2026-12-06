package fcm

// redactToken renders a credential for a log line without printing it and without
// panicking on a short one. See internal/hub/redact.go — this is the same guard at
// the other place the same unchecked slice was written.
//
// Duplicated rather than shared because fcm must not import hub: hub imports fcm
// (internal/hub/hub.go), and a shared helper would need a third package for twenty
// lines. If a third copy ever appears, that is the moment to make the package.
func redactToken(token string) string {
	const head, tail = 20, 10

	if len(token) <= head+tail {
		return "[redacted]"
	}
	return token[:head] + "..." + token[len(token)-tail:]
}
