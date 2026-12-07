package hub

import (
	"bytes"
	"log"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/ongero/ws-signaling/internal/models"
)

// Two defects in the one function every outbound message passes through.
//
// 1. SEND ON CLOSED CHANNEL. sendToClient took the read lock, read the client
//    pointer, RELEASED the lock, and then sent on client.send. The hub closes that
//    channel under the write lock in Run — on re-register (one socket per account is
//    enforced by force-closing the old one) and on unregister. A close landing in
//    that window panics, and with no recover() in this service a panic on any
//    goroutine kills the process for everyone.
//
//    Go's own rule is the real lesson: a channel with more than one sender must not
//    be closed. sendToClient is called from the hub goroutine, the matcher goroutine
//    and the greeting goroutine. So `send` is no longer closed at all — a separate
//    `closing` channel carries the shutdown signal, and closing THAT is safe because
//    nothing ever sends on it.
//
// 2. SILENT LOSS. A full buffer hit `default: return false`, and sixteen of the
//    seventeen call sites ignore the result. An SDP answer or an ICE candidate
//    vanished with no log line, and the call simply failed to connect.

// A hub, a client, and churn: register and unregister the same user while many
// goroutines send to it. Under the old code this panics with "send on closed
// channel" — it does not fail, it takes the test binary down, which is exactly what
// it did to the server.
func TestSendToClient_SurvivesCloseRacingSend(t *testing.T) {
	h, _ := testHub(t)
	go h.Run()

	const senders, rounds = 8, 300
	var wg sync.WaitGroup

	// Churn: replace and remove the registration under the senders' feet.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < rounds; i++ {
			c := newTestClient(h, "racer")
			h.register <- c
			h.unregister <- c
		}
	}()

	for s := 0; s < senders; s++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < rounds; i++ {
				h.sendToClient("racer", models.Message{Type: models.MsgTypePong})
			}
		}()
	}

	wg.Wait()
}

// A backed-up client must not lose messages quietly. The drop itself is a judgement
// call; the silence was the defect.
func TestSendToClient_ABackedUpClientIsNotDroppedSilently(t *testing.T) {
	h, _ := testHub(t)

	c := &Client{hub: h, send: make(chan []byte, 2), closing: make(chan struct{}), userID: "slow"}
	h.mu.Lock()
	h.clients["slow"] = c
	h.mu.Unlock()

	var logged syncBuffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	// Fill the buffer, then overflow it.
	for i := 0; i < 3; i++ {
		h.sendToClient("slow", models.Message{Type: models.MsgTypePong})
	}

	out := logged.String()
	if !strings.Contains(out, string(models.MsgTypePong)) {
		t.Errorf("a dropped message did not name its type in the log; got:\n%s", out)
	}
	if !strings.Contains(out, "slow") {
		t.Errorf("a dropped message did not name the user in the log; got:\n%s", out)
	}
}

// The return value must stay honest: false when nothing was queued, true when it was.
func TestSendToClient_ReportsWhetherItQueued(t *testing.T) {
	h, _ := testHub(t)
	log.SetOutput(&syncBuffer{})
	t.Cleanup(func() { log.SetOutput(os.Stderr) })

	c := &Client{hub: h, send: make(chan []byte, 1), closing: make(chan struct{}), userID: "u"}
	h.mu.Lock()
	h.clients["u"] = c
	h.mu.Unlock()

	if !h.sendToClient("u", models.Message{Type: models.MsgTypePong}) {
		t.Error("the first message fitted in the buffer but sendToClient said it did not")
	}
	if h.sendToClient("u", models.Message{Type: models.MsgTypePong}) {
		t.Error("the buffer was full but sendToClient claimed the message was queued")
	}
	if h.sendToClient("nobody", models.Message{Type: models.MsgTypePong}) {
		t.Error("sendToClient claimed it queued a message for a user who is not connected")
	}
}

// syncBuffer is a bytes.Buffer that may be written and read from different
// goroutines. log.SetOutput installs a PROCESS-WIDE sink, and a plain bytes.Buffer
// there is a data race waiting for a second logger.
//
// There is one, and it outlives the test that created it.
// TestSendToClient_SurvivesCloseRacingSend starts `go h.Run()` and never stops it —
// the hub has no shutdown — and each of its 300 unregister rounds spawns the cleanup
// goroutine in Run's unregister case, which logs. Its wg.Wait() waits for the churn
// and sender goroutines, not for those. So they are still logging into whatever sink
// the NEXT test installs, and `-race` fails that test rather than this one.
//
// Measured at HEAD with this file unchanged and nothing of the pairing work present:
// 3 of 12 `go test -race -count=5 ./internal/hub/` runs failed on
// TestSendToClient_ABackedUpClientIsNotDroppedSilently with WARNING: DATA RACE,
// bytes.(*Buffer).String at send_safety_test.go:87 against log.Printf from the
// cleanup goroutine. Locking the sink is the local fix; the leak itself would need a
// stop path on Hub.Run, which is a production change this does not make.
//
// It weakens no assertion: each test's own log lines are written synchronously on the
// test goroutine before String() is read.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// newTestClient builds a client the hub can register, with no websocket behind it.
// Nothing in the register/unregister path touches conn except the force-close on
// re-registration, which is what the fix stops doing.
func newTestClient(h *Hub, userID string) *Client {
	return &Client{
		hub:     h,
		send:    make(chan []byte, 256),
		closing: make(chan struct{}),
		userID:  userID,
	}
}
