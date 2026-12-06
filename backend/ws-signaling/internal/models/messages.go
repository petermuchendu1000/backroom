package models

import "time"

// MessageType defines the type of WebSocket message
type MessageType string

const (
	// Client -> Server (keeping these as they are - client sends them)
	MsgTypeRegister       MessageType = "register"
	MsgTypeShareRequest   MessageType = "shareRequest"
	MsgTypeCancelShare    MessageType = "cancelShare"
	MsgTypePreviewAccept  MessageType = "previewAccept"
	MsgTypePreviewDecline MessageType = "previewDecline"
	MsgTypeAvailability   MessageType = "availability"
	MsgTypeWebRTCOffer    MessageType = "webrtc/offer"
	MsgTypeWebRTCAnswer   MessageType = "webrtc/answer"
	MsgTypeICE            MessageType = "ice"
	MsgTypeEndCall        MessageType = "endCall"
	MsgTypeMuteState      MessageType = "muteState"
	MsgTypePing           MessageType = "ping"
	MsgTypeReport         MessageType = "report"
	MsgTypeBlockUser      MessageType = "blockUser"
	MsgTypeFcmToken       MessageType = "fcmToken"

	// Server -> Client
	MsgTypeRegistered      MessageType = "registered"
	MsgTypeShareQueued     MessageType = "shareQueued"
	MsgTypeShareSubmitted  MessageType = "shareSubmitted"
	MsgTypeShareExpired    MessageType = "shareExpired"
	MsgTypeIncomingPreview MessageType = "incomingPreview"
	MsgTypeMatchMade       MessageType = "matchMade"
	MsgTypeCallEnded       MessageType = "callEnded"
	MsgTypeRemoteMuteState MessageType = "remoteMuteState"
	MsgTypeError           MessageType = "error"
	MsgTypePong            MessageType = "pong"
	MsgTypeReportReceived  MessageType = "reportReceived"
	MsgTypeUserBlocked     MessageType = "userBlocked"
)

// Message is the base WebSocket message structure
type Message struct {
	Type    MessageType `json:"type"`
	Payload interface{} `json:"payload,omitempty"`
}

// CallMode is how the two people in a call reach each other.
//
// Text mode is "Quiet Mode": for someone in a public place, or too overwhelmed to
// speak. It carries no audio whatsoever — no microphone is opened, no audio track is
// negotiated — and the words travel over a WebRTC data channel directly between the
// two phones. This server routes the offer, the answer and the ICE candidates exactly
// as it does for a voice call, and never sees a message. That is deliberate: relaying
// the text here would make Ongero the holder of plaintext mental-health
// conversations.
type CallMode string

const (
	CallModeVoice CallMode = "voice"
	CallModeText  CallMode = "text"
)

// NormalizeCallMode maps whatever arrived on the wire onto a mode this server will
// act on. Absent, misspelt, or a mode some future client knows about and this build
// does not: all become voice.
//
// Voice is the right default for an UNRECOGNISED value specifically because every
// client already installed sends no mode at all, and those are voice calls. It is not
// a safe default for a client that genuinely asked for text — see
// GetAvailableListenersForMode, which keeps a text share away from a listener whose
// build cannot answer it, rather than quietly downgrading the call.
func NormalizeCallMode(raw string) CallMode {
	if CallMode(raw) == CallModeText {
		return CallModeText
	}
	return CallModeVoice
}

// IncomingPreviewPayload is sent to listeners when a share request matches
type IncomingPreviewPayload struct {
	ShareID          string `json:"shareId"`
	Topic            string `json:"topic"`
	Tone             string `json:"tone"`
	PreviewText      string `json:"previewText"`
	DurationMinutes  int    `json:"durationMinutes"`
	CountdownSeconds int    `json:"countdownSeconds"`
	// Mode tells the listener what they are agreeing to before they agree to it.
	// Accepting a text call believing it to be a voice call means sitting in silence
	// waiting for someone who is typing. Not omitempty: a listener build that
	// understands modes should be able to tell "voice" from "the server did not say",
	// and an absent field is the latter.
	Mode CallMode `json:"mode"`
}

// PreviewAcceptPayload is sent by listener to accept a preview
type PreviewAcceptPayload struct {
	ShareID string `json:"shareId"`
}

// PreviewDeclinePayload is sent by listener to decline a preview
type PreviewDeclinePayload struct {
	ShareID string `json:"shareId"`
}

// AvailabilityPayload is sent by listener to toggle availability
type AvailabilityPayload struct {
	IsAvailable bool `json:"isAvailable"`
	Capacity    int  `json:"capacity,omitempty"`
}

// MatchMadePayload is sent to both parties when a match is confirmed
type MatchMadePayload struct {
	CallID          string `json:"callId"`
	SharerID        string `json:"sharerId"`
	ListenerID      string `json:"listenerId"`
	Role            string `json:"role"` // "sharer" or "listener"
	Topic           string `json:"topic,omitempty"`
	Intent          string `json:"intent,omitempty"`
	DurationMinutes int    `json:"durationMinutes,omitempty"`
	// Mode decides what each phone does next: open a microphone and negotiate an
	// audio track, or negotiate a data channel and open a keyboard. Not omitempty —
	// zero value here is the empty string, and a client reading an absent field has
	// to guess at the single most consequential bit in the payload.
	Mode        CallMode     `json:"mode"`
	TurnServers []TurnServer `json:"turnServers"`
}

// TurnServer contains TURN/STUN server credentials
type TurnServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

// WebRTCOfferPayload contains SDP offer
type WebRTCOfferPayload struct {
	CallID string `json:"callId"`
	SDP    string `json:"sdp"`
}

// WebRTCAnswerPayload contains SDP answer
type WebRTCAnswerPayload struct {
	CallID string `json:"callId"`
	SDP    string `json:"sdp"`
}

// ICEPayload contains ICE candidate
type ICEPayload struct {
	CallID    string      `json:"callId"`
	Candidate interface{} `json:"candidate"`
}

// EndCallPayload is sent when a call ends
type EndCallPayload struct {
	CallID string `json:"callId"`
	Reason string `json:"reason,omitempty"`
}

// CallEndedPayload is sent to notify call has ended
type CallEndedPayload struct {
	CallID   string `json:"callId"`
	EndedBy  string `json:"endedBy"` // "sharer", "listener", "system"
	Reason   string `json:"reason,omitempty"`
	Duration int    `json:"durationSeconds,omitempty"`
}

// ErrorPayload contains error details
type ErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// ShareRequest represents a pending share in the queue
type ShareRequest struct {
	ID              string `json:"id"`
	SharerID        string `json:"sharerId"`
	Topic           string `json:"topic"`
	Tone            string `json:"tone"`
	PreviewText     string `json:"previewText"`
	DurationMinutes int    `json:"durationMinutes"`
	// Mode is normalized once, on arrival, and every later reader trusts it. Shares
	// written by an earlier build decode with the empty string, which is neither
	// CallModeVoice nor CallModeText — hence ShareRequest.CallMode() rather than
	// reading this field directly.
	Mode       CallMode  `json:"mode,omitempty"`
	CreatedAt  time.Time `json:"createdAt"`
	ExpiresAt  time.Time `json:"expiresAt"`
	RetryCount int       `json:"retryCount,omitempty"` // Track retry attempts
}

// CallMode is the mode this share asked for, with the empty string read as voice.
//
// A share sitting in Redis when this build was deployed has no mode field at all and
// decodes to "". Reading s.Mode directly would hand that empty string to the client
// as the mode of the call, and the client would have to decide what it meant. One
// accessor, used everywhere, means that decision is made once and here.
func (s *ShareRequest) CallMode() CallMode {
	return NormalizeCallMode(string(s.Mode))
}

// ListenerInfo represents a listener's availability info
type ListenerInfo struct {
	UserID       string   `json:"userId"`
	IsAvailable  bool     `json:"isAvailable"`
	Capacity     int      `json:"capacity"`
	CurrentLoad  int      `json:"currentLoad"`
	Topics       []string `json:"topics"`
	MaxIntensity string   `json:"maxIntensity"`
}

// ActiveCall represents an ongoing call
type ActiveCall struct {
	ID         string    `json:"id"`
	ShareID    string    `json:"shareId"`
	SharerID   string    `json:"sharerId"`
	ListenerID string    `json:"listenerId"`
	StartedAt  time.Time `json:"startedAt"`
	Status     string    `json:"status"`
	// Mode is carried on the call record, not only on the share, because the
	// share is deleted the moment the call is created and the record outlives it.
	// Redis sizes this key's expiry from the mode: a voice call is bounded by its
	// limit, a chat is not. Same empty-string problem as ShareRequest.Mode, so
	// readers go through CallMode() rather than touching this field.
	Mode CallMode `json:"mode,omitempty"`
}

// CallMode is the mode of this call, with the empty string read as voice.
//
// A call record written before chat existed has no mode field and decodes to "".
// Reading Mode directly would give that call a text call's expiry, which is the
// wrong direction to be wrong in: it would keep dead voice state for days.
func (c *ActiveCall) CallMode() CallMode {
	return NormalizeCallMode(string(c.Mode))
}

// ReportPayload is sent when a user reports an issue
type ReportPayload struct {
	CallID    string `json:"callId"`
	Reason    string `json:"reason"`
	Details   string `json:"details"`
	BlockUser bool   `json:"blockUser"`
}

// BlockUserPayload is sent when a user wants to block another user
type BlockUserPayload struct {
	UserID string `json:"userId"`
}

// Report represents a stored report
type Report struct {
	ID          string    `json:"id"`
	ReporterID  string    `json:"reporterId"`
	ReportedID  string    `json:"reportedId"`
	CallID      string    `json:"callId"`
	Reason      string    `json:"reason"`
	Details     string    `json:"details"`
	BlockedUser bool      `json:"blockedUser"`
	CreatedAt   time.Time `json:"createdAt"`
}

// FcmTokenPayload is sent by client to register FCM token for push notifications
type FcmTokenPayload struct {
	Token string `json:"token"`
}

// FcmTokenInfo stores FCM token for a user
type FcmTokenInfo struct {
	UserID    string    `json:"userId"`
	Token     string    `json:"token"`
	UpdatedAt time.Time `json:"updatedAt"`
}
