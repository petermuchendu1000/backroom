package hub

import "testing"

// The case that matters is zero and negative. A client sending either produced a
// call that ended on its first frame, because InCallScreen's timer loop
// `while (remainingSeconds > 0)` never runs and the endCall() after it is
// unconditional. From the outside that is indistinguishable from a failed ICE
// connection, so it would have been chased as the TURN bug a second time.
func TestClampDuration(t *testing.T) {
	cases := []struct {
		name string
		in   int
		want int
	}{
		{"zero ends the call immediately if unclamped", 0, minDurationMinutes},
		{"negative ends the call immediately if unclamped", -1, minDurationMinutes},
		{"far negative", -100000, minDurationMinutes},
		{"below the minimum", minDurationMinutes - 1, minDurationMinutes},

		// The four the app actually offers: SelectDurationScreen.kt:42-45.
		{"app option 5", 5, 5},
		{"app option 10", 10, 10},
		{"app option 15", 15, 15},
		{"app option 30 (premium)", 30, 30},

		{"above the maximum", maxDurationMinutes + 1, maxDurationMinutes},
		{"absurdly large", 1 << 30, maxDurationMinutes},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := clampDuration(c.in); got != c.want {
				t.Errorf("clampDuration(%d) = %d, want %d", c.in, got, c.want)
			}
		})
	}
}

// Guards the bounds themselves. If someone later sets the minimum to zero to "allow
// unlimited", the clamp still passes its own tests while reintroducing the bug.
func TestDurationBoundsAreSane(t *testing.T) {
	if minDurationMinutes <= 0 {
		t.Errorf("minDurationMinutes = %d: a non-positive minimum lets a call end on its first frame", minDurationMinutes)
	}
	if maxDurationMinutes < minDurationMinutes {
		t.Errorf("maxDurationMinutes (%d) < minDurationMinutes (%d)", maxDurationMinutes, minDurationMinutes)
	}
	if defaultDurationMinutes != clampDuration(defaultDurationMinutes) {
		t.Errorf("the default %d lies outside [%d,%d], so a client that sends no duration gets clamped",
			defaultDurationMinutes, minDurationMinutes, maxDurationMinutes)
	}
}
