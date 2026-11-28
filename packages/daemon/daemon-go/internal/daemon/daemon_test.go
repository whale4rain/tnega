package daemon

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// Close racing the daemon giving up by itself stops it once, without a panic.
func TestCloseRacingAFailedConnectStopsOnce(t *testing.T) {
	for round := 0; round < 200; round++ {
		d := Start(Options{
			Connect:     func(context.Context) (rpc.Transport, error) { return nil, errors.New("refused") },
			NoReconnect: true,
			NoTerminals: true,
		})
		var wait sync.WaitGroup
		for range 3 {
			wait.Add(1)
			go func() { defer wait.Done(); d.Close() }()
		}
		wait.Wait()
		<-d.Stopped()
		if d.State() != "stopped" {
			t.Fatalf("state %q", d.State())
		}
	}
}

// Close abandons a dial that is still in flight.
func TestCloseCancelsADialInFlight(t *testing.T) {
	dialing := make(chan struct{})
	d := Start(Options{
		Connect: func(ctx context.Context) (rpc.Transport, error) {
			close(dialing)
			<-ctx.Done()
			return nil, ctx.Err()
		},
		NoTerminals: true,
	})
	<-dialing
	done := make(chan struct{})
	go func() { d.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Close did not return while a dial was in flight")
	}
}
