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
