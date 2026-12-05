package models

import "testing"

// The two directions are not symmetric, and the asymmetry is the whole design.
//
// An unrecognised mode must become voice: every copy of the app installed before
// Quiet Mode existed sends no mode at all, and those are voice calls. Defaulting the
// unknown to text would take the audio out of calls between two clients that have
// never heard of text, which is every call in the field today.
//
// But "text" must never become voice. Someone chooses Quiet Mode because they are on
// a bus, or in an office, or cannot get the words out loud. Downgrading that request
// opens a microphone in a room where its owner deliberately asked for silence.
func TestNormalizeCallMode(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want CallMode
	}{
		{"an old client sends nothing", "", CallModeVoice},
		{"voice stays voice", "voice", CallModeVoice},
		{"text stays text", "text", CallModeText},

		// Case and whitespace are NOT normalized away. A client that sends "Text"
		// is not this app, and guessing at its intent is how a request for silence
		// turns into an open microphone. It gets voice, visibly, and the hub logs it.
		{"wrong case is not this app", "Text", CallModeVoice},
		{"padded is not this app", " text", CallModeVoice},
		{"a mode from a future build", "video", CallModeVoice},
		{"junk", "'; DROP TABLE", CallModeVoice},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := NormalizeCallMode(c.in); got != c.want {
				t.Errorf("NormalizeCallMode(%q) = %q, want %q", c.in, got, c.want)
			}
		})
	}
}

// ShareRequest.CallMode exists so the empty-mode decision is made once. If someone
// later reads s.Mode directly this still passes, so it also guards the accessor
// against being quietly reduced to a field read.
func TestShareRequestCallMode(t *testing.T) {
	cases := map[CallMode]CallMode{
		"":            CallModeVoice, // queued before this field existed
		CallModeVoice: CallModeVoice,
		CallModeText:  CallModeText,
		"video":       CallModeVoice,
	}

	for stored, want := range cases {
		share := &ShareRequest{Mode: stored}
		if got := share.CallMode(); got != want {
			t.Errorf("ShareRequest{Mode: %q}.CallMode() = %q, want %q", stored, got, want)
		}
	}
}

// Guards the constants themselves. If CallModeText were ever set equal to
// CallModeVoice, or either left empty, every test above would still pass while the
// distinction the whole feature rests on had quietly collapsed.
func TestCallModeConstantsAreDistinctAndNonEmpty(t *testing.T) {
	if CallModeVoice == CallModeText {
		t.Fatalf("CallModeVoice and CallModeText are both %q", CallModeVoice)
	}
	if CallModeVoice == "" || CallModeText == "" {
		t.Errorf("a mode constant is empty: voice=%q text=%q", CallModeVoice, CallModeText)
	}
	// The empty string must not BE a mode, or "unset" and "voice" stop being
	// distinguishable on the wire.
	if CallModeVoice == "" {
		t.Error("the empty string cannot be a valid mode")
	}
}
