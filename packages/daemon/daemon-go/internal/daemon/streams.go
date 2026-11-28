package daemon

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// CallFunc answers one method of an exposed service. Arguments crossed a
// wire: each method checks its own.
type CallFunc func(ctx context.Context, args []json.RawMessage) (any, error)

// StreamFunc opens one streaming method. emit hands the next event; end stops
// the stream from the source's side. It returns the unsubscribe.
type StreamFunc func(args []json.RawMessage, emit func(event any), end func(reason string)) (func(), error)

// ExposedService is a Service Definition's methods as the daemon serves them
// through `service/call` and `stream/*`.
type ExposedService struct {
	Calls   map[string]CallFunc
	Streams map[string]StreamFunc
}

type bufferedEvent struct {
	seq   int
	event any
}

type openStream struct {
	seq            int
	buffer         []bufferedEvent
	unsubscribe    func()
	orphanTimer    *time.Timer
	ended          bool
	awaitingResume bool
	pendingEnd     *string
}

// StreamHub numbers each stream's events and keeps the latest ones, so a
// runtime that reconnects can resume; a stream nobody resumes within the
// grace period is unsubscribed (as `StreamHub` in services.ts).
type StreamHub struct {
	mu           sync.Mutex
	streams      map[string]*openStream
	peer         *rpc.Peer
	bufferEvents int
	grace        time.Duration
}

// NewStreamHub uses 512 events and 30 s when given zero values.
func NewStreamHub(bufferEvents int, grace time.Duration) *StreamHub {
	if bufferEvents <= 0 {
		bufferEvents = 512
	}
	if grace <= 0 {
		grace = 30 * time.Second
	}
	return &StreamHub{streams: map[string]*openStream{}, bufferEvents: bufferEvents, grace: grace}
}

// Attach sends to this peer from now on; when it closes, every stream starts its grace period.
func (h *StreamHub) Attach(peer *rpc.Peer) {
	h.mu.Lock()
	h.peer = peer
	h.mu.Unlock()
	go func() {
		<-peer.Done()
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.peer != peer {
			return
		}
		h.peer = nil
		for id, stream := range h.streams {
			h.orphanLocked(id, stream)
		}
	}()
}

func (h *StreamHub) notifyLocked(method string, params any) {
	if h.peer != nil {
		h.peer.Notify(method, params)
	}
}

// Open starts stream id from source.
func (h *StreamHub) Open(id string, source StreamFunc, args []json.RawMessage) error {
	h.mu.Lock()
	if _, exists := h.streams[id]; exists {
		h.mu.Unlock()
		return invalid("stream %s is already open", id)
	}
	stream := &openStream{}
	h.streams[id] = stream
	h.mu.Unlock()

	emit := func(event any) {
		h.mu.Lock()
		defer h.mu.Unlock()
		if stream.ended || stream.pendingEnd != nil {
			return
		}
		stream.seq++
		stream.buffer = append(stream.buffer, bufferedEvent{seq: stream.seq, event: event})
		if len(stream.buffer) > h.bufferEvents {
			stream.buffer = stream.buffer[1:]
		}
		if !stream.awaitingResume {
			h.notifyLocked("stream/event", map[string]any{"stream": id, "seq": stream.seq, "event": event})
		}
	}
	end := func(reason string) {
		h.mu.Lock()
		if stream.ended || stream.pendingEnd != nil {
			h.mu.Unlock()
			return
		}
		if stream.awaitingResume {
			stream.pendingEnd = &reason
			unsubscribe := stream.unsubscribe
			stream.unsubscribe = nil
			h.mu.Unlock()
			safeCall(unsubscribe)
			return
		}
		h.notifyLocked("stream/end", map[string]any{"stream": id, "reason": reason})
		unsubscribe := h.dropLocked(id)
		h.mu.Unlock()
		safeCall(unsubscribe)
	}
	unsubscribe, err := source(args, emit, end)
	if err != nil {
		h.mu.Lock()
		leftover := h.dropLocked(id)
		h.mu.Unlock()
		safeCall(leftover)
		return err
	}
	h.mu.Lock()
	if stream.ended || stream.pendingEnd != nil {
		h.mu.Unlock()
		safeCall(unsubscribe)
		return nil
	}
	stream.unsubscribe = unsubscribe
	h.mu.Unlock()
	return nil
}

// Resume re-sends what came after `after`, or fails with STREAM_LOST.
func (h *StreamHub) Resume(id string, after int) (int, error) {
	h.mu.Lock()
	stream := h.streams[id]
	if stream == nil {
		h.mu.Unlock()
		return 0, rpc.Errorf(rpc.StreamLost, "stream %s is gone", id)
	}
	first := stream.seq + 1
	if len(stream.buffer) > 0 {
		first = stream.buffer[0].seq
	}
	if after < first-1 {
		h.mu.Unlock()
		return 0, rpc.Errorf(rpc.StreamLost, "stream %s lost events after %d", id, after)
	}
	if stream.orphanTimer != nil {
		stream.orphanTimer.Stop()
		stream.orphanTimer = nil
	}
	missed := 0
	for _, item := range stream.buffer {
		if item.seq > after {
			missed++
			h.notifyLocked("stream/event", map[string]any{"stream": id, "seq": item.seq, "event": item.event})
		}
	}
	stream.awaitingResume = false
	var unsubscribe func()
	if stream.pendingEnd != nil {
		h.notifyLocked("stream/end", map[string]any{"stream": id, "reason": *stream.pendingEnd})
		unsubscribe = h.dropLocked(id)
	}
	h.mu.Unlock()
	safeCall(unsubscribe)
	return missed, nil
}

// Close drops a stream.
func (h *StreamHub) Close(id string) {
	h.mu.Lock()
	unsubscribe := h.dropLocked(id)
	h.mu.Unlock()
	safeCall(unsubscribe)
}

// Size is how many streams are open.
func (h *StreamHub) Size() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.streams)
}

// Dispose drops every stream.
func (h *StreamHub) Dispose() {
	h.mu.Lock()
	var unsubscribes []func()
	for id := range h.streams {
		unsubscribes = append(unsubscribes, h.dropLocked(id))
	}
	h.mu.Unlock()
	for _, unsubscribe := range unsubscribes {
		safeCall(unsubscribe)
	}
}

func (h *StreamHub) orphanLocked(id string, stream *openStream) {
	if stream.orphanTimer != nil {
		stream.orphanTimer.Stop()
	}
	stream.awaitingResume = true
	stream.orphanTimer = time.AfterFunc(h.grace, func() { h.Close(id) })
}

func (h *StreamHub) dropLocked(id string) func() {
	stream := h.streams[id]
	if stream == nil {
		return nil
	}
	delete(h.streams, id)
	stream.ended = true
	if stream.orphanTimer != nil {
		stream.orphanTimer.Stop()
		stream.orphanTimer = nil
	}
	unsubscribe := stream.unsubscribe
	stream.unsubscribe = nil
	return unsubscribe
}

func safeCall(fn func()) {
	if fn == nil {
		return
	}
	defer func() { _ = recover() }()
	fn()
}
