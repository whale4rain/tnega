package daemon

import (
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// pipeTransport is an in-memory transport pair end.
type pipeTransport struct {
	in     chan []byte
	out    chan []byte
	once   sync.Once
	closed chan struct{}
}

func pair() (*pipeTransport, *pipeTransport) {
	a, b := make(chan []byte, 256), make(chan []byte, 256)
	closed := make(chan struct{})
	return &pipeTransport{in: a, out: b, closed: closed}, &pipeTransport{in: b, out: a, closed: closed}
}

func (t *pipeTransport) Send(message []byte) error {
	select {
	case <-t.closed:
		return &rpc.CloseError{Reason: "closed"}
	case t.out <- message:
		return nil
	}
}

func (t *pipeTransport) Receive() ([]byte, error) {
	select {
	case <-t.closed:
		return nil, &rpc.CloseError{Reason: "closed"}
	case message := <-t.in:
		return message, nil
	}
}

func (t *pipeTransport) Close(string) { t.once.Do(func() { close(t.closed) }) }

type notification struct {
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

func collect(t *testing.T, transport *pipeTransport, count int) []notification {
	t.Helper()
	var out []notification
	timeout := time.After(2 * time.Second)
	for len(out) < count {
		select {
		case raw := <-transport.in:
			var message notification
			_ = json.Unmarshal(raw, &message)
			if message.Method == "stream/event" || message.Method == "stream/end" {
				out = append(out, message)
			}
		case <-timeout:
			t.Fatalf("got %d of %d notifications", len(out), count)
		}
	}
	return out
}

func TestStreamHubBuffersWhileOrphanedAndReplaysOnResume(t *testing.T) {
	hub := NewStreamHub(4, time.Minute)
	daemonSide, runtimeSide := pair()
	peer := rpc.NewPeer(daemonSide, rpc.PeerOptions{NoHeartbeat: true})
	hub.Attach(peer)
	var emit func(any)
	var end func(string)
	if err := hub.Open("s1", func(_ []json.RawMessage, e func(any), en func(string)) (func(), error) {
		emit, end = e, en
		return func() {}, nil
	}, nil); err != nil {
		t.Fatal(err)
	}
	emit("a")
	if got := collect(t, runtimeSide, 1); got[0].Method != "stream/event" {
		t.Fatalf("expected an event, got %v", got)
	}
	peer.Close("dropped")
	time.Sleep(20 * time.Millisecond)
	emit("b")
	emit("c")
	end("source ended")

	second, runtime2 := pair()
	peer2 := rpc.NewPeer(second, rpc.PeerOptions{NoHeartbeat: true})
	hub.Attach(peer2)
	replayed, err := hub.Resume("s1", 1)
	if err != nil || replayed != 2 {
		t.Fatalf("replayed %d, %v", replayed, err)
	}
	got := collect(t, runtime2, 3)
	if got[2].Method != "stream/end" {
		t.Fatalf("expected the end after the replay, got %v", got)
	}
	if _, err := hub.Resume("s1", 3); err == nil {
		t.Fatal("a stream that ended is gone")
	}
}

func TestStreamHubLosesAStreamWhoseEventsNoLongerFit(t *testing.T) {
	hub := NewStreamHub(2, time.Minute)
	var emit func(any)
	_ = hub.Open("s", func(_ []json.RawMessage, e func(any), _ func(string)) (func(), error) {
		emit = e
		return func() {}, nil
	}, nil)
	for i := 0; i < 5; i++ {
		emit(i)
	}
	_, err := hub.Resume("s", 1)
	rpcErr, ok := err.(*rpc.Error)
	if !ok || rpcErr.RPCCode != rpc.StreamLost {
		t.Fatalf("expected STREAM_LOST, got %v", err)
	}
}

func TestStreamHubUnsubscribesAfterTheGracePeriod(t *testing.T) {
	hub := NewStreamHub(0, 30*time.Millisecond)
	daemonSide, _ := pair()
	peer := rpc.NewPeer(daemonSide, rpc.PeerOptions{NoHeartbeat: true})
	hub.Attach(peer)
	unsubscribed := make(chan struct{})
	_ = hub.Open("s", func(_ []json.RawMessage, _ func(any), _ func(string)) (func(), error) {
		return func() { close(unsubscribed) }, nil
	}, nil)
	peer.Close("gone")
	select {
	case <-unsubscribed:
	case <-time.After(time.Second):
		t.Fatal("the orphaned stream was not dropped")
	}
	if hub.Size() != 0 {
		t.Fatal("the hub still holds the stream")
	}
}
