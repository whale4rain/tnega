package rpc

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"
)

// A `$/cancel` that arrives right behind its request reaches the handler.
func TestCancelRightAfterRequestReachesHandler(t *testing.T) {
	for round := 0; round < 200; round++ {
		inReader, inWriter := io.Pipe()
		outReader, outWriter := io.Pipe()
		started := make(chan struct{})
		peer := NewPeer(StreamTransport(inReader, outWriter, func() { _ = inReader.Close() }), PeerOptions{
			NoHeartbeat: true,
			Handle: func(ctx context.Context, _ int64, _ string, _ json.RawMessage) (any, error) {
				close(started)
				select {
				case <-ctx.Done():
					return nil, ctx.Err()
				case <-time.After(5 * time.Second):
					return "not cancelled", nil
				}
			},
		})
		go func() {
			_, _ = inWriter.Write([]byte(`{"jsonrpc":"2.0","id":1,"method":"slow"}` + "\n" + `{"jsonrpc":"2.0","method":"$/cancel","params":{"id":1}}` + "\n"))
		}()
		line := make([]byte, 4096)
		n, err := outReader.Read(line)
		if err != nil {
			t.Fatal(err)
		}
		<-started
		if !strings.Contains(string(line[:n]), `"code":-32800`) {
			t.Fatalf("round %d: got %s, want REQUEST_CANCELLED", round, line[:n])
		}
		peer.Close("done")
		_ = inWriter.Close()
		_ = outReader.Close()
	}
}

// A line longer than the protocol allows ends the stream instead of filling memory.
func TestStreamTransportRefusesAnOverlongLine(t *testing.T) {
	reader, writer := io.Pipe()
	transport := StreamTransport(reader, io.Discard, func() { _ = reader.Close() })
	go func() {
		chunk := []byte(strings.Repeat("x", 1<<20))
		for written := 0; written <= MaxMessageBytes+(2<<20); written += len(chunk) {
			if _, err := writer.Write(chunk); err != nil {
				return
			}
		}
	}()
	if _, err := transport.Receive(); err == nil || !strings.Contains(err.Error(), "limit") {
		t.Fatalf("got %v, want the protocol limit", err)
	}
}

// After `$/doze`, a silence longer than the timeout does not drop the link;
// without it, the same silence does.
func TestDozeKeepsASilentLinkUntilItSpeaksAgain(t *testing.T) {
	open := func(doze bool) (*Peer, *io.PipeWriter) {
		inReader, inWriter := io.Pipe()
		peer := NewPeer(StreamTransport(inReader, io.Discard, func() { _ = inReader.Close() }), PeerOptions{
			HeartbeatInterval: 10 * time.Millisecond,
			HeartbeatTimeout:  40 * time.Millisecond,
		})
		if doze {
			_, _ = inWriter.Write([]byte(`{"jsonrpc":"2.0","method":"$/doze"}` + "\n"))
		}
		return peer, inWriter
	}
	dozing, dozingWriter := open(true)
	quiet, quietWriter := open(false)
	defer func() { _ = dozingWriter.Close(); _ = quietWriter.Close() }()
	time.Sleep(150 * time.Millisecond)
	if dozing.Closed() {
		t.Fatalf("a dozing link was dropped: %s", dozing.CloseReason())
	}
	if !quiet.Closed() {
		t.Fatal("a silent link without $/doze stayed open")
	}
	// Hearing anything ends the doze; silence counts again.
	_, _ = dozingWriter.Write([]byte(`{"jsonrpc":"2.0","method":"$/heartbeat"}` + "\n"))
	time.Sleep(150 * time.Millisecond)
	if !dozing.Closed() {
		t.Fatal("silence after the doze ended did not drop the link")
	}
}
