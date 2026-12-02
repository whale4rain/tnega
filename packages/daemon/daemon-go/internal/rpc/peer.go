package rpc

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"time"
)

// Transport is a message pipe between two peers. Messages are JSON text.
// Receive blocks for the next message and fails once the pipe is closed.
type Transport interface {
	Send(message []byte) error
	Receive() ([]byte, error)
	Close(reason string)
}

// Handler answers one incoming request. ctx is cancelled when the caller
// sends `$/cancel` or the connection closes; id is the request id.
type Handler func(ctx context.Context, id int64, method string, params json.RawMessage) (any, error)

// PeerOptions configures a Peer.
type PeerOptions struct {
	Handle Handler
	// Heartbeat interval and timeout; zero values use the protocol's. Disabled with NoHeartbeat.
	HeartbeatInterval time.Duration
	HeartbeatTimeout  time.Duration
	NoHeartbeat       bool
}

type wireMessage struct {
	JSONRPC string           `json:"jsonrpc"`
	ID      *json.RawMessage `json:"id,omitempty"`
	Method  string           `json:"method,omitempty"`
	Params  json.RawMessage  `json:"params,omitempty"`
	Result  json.RawMessage  `json:"result,omitempty"`
	Error   *wireError       `json:"error,omitempty"`
}

type wireError struct {
	Code    int        `json:"code"`
	Message string     `json:"message"`
	Data    *ErrorData `json:"data,omitempty"`
}

type outRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int64  `json:"id"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type outNotification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type outResult struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int64  `json:"id"`
	Result  any    `json:"result"`
}

type outError struct {
	JSONRPC string     `json:"jsonrpc"`
	ID      *int64     `json:"id"`
	Error   *wireError `json:"error"`
}

type pendingCall struct {
	done   chan struct{}
	result json.RawMessage
	err    error
}

// Peer is one end of a JSON-RPC 2.0 connection. Both sides may send requests
// and notifications. Closing the transport fails every pending request with
// CONNECTION_LOST and cancels every running handler.
type Peer struct {
	transport Transport
	options   PeerOptions

	nextID    atomic.Int64
	lastHeard atomic.Int64
	// dozing: the other side said it is about to freeze this process ($/doze);
	// silence does not count until anything is heard again.
	dozing atomic.Bool

	mu          sync.Mutex
	pending     map[int64]*pendingCall
	running     map[int64]context.CancelFunc
	closed      bool
	closeReason string
	closedCh    chan struct{}
	sendMu      sync.Mutex
}

// NewPeer starts reading the transport.
func NewPeer(transport Transport, options PeerOptions) *Peer {
	p := &Peer{
		transport: transport,
		options:   options,
		pending:   map[int64]*pendingCall{},
		running:   map[int64]context.CancelFunc{},
		closedCh:  make(chan struct{}),
	}
	p.lastHeard.Store(time.Now().UnixNano())
	go p.readLoop()
	if !options.NoHeartbeat {
		go p.heartbeat()
	}
	return p
}

// Done is closed once the connection ends, whichever side ended it.
func (p *Peer) Done() <-chan struct{} { return p.closedCh }

// Closed reports whether the connection has ended.
func (p *Peer) Closed() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closed
}

// CloseReason is why the connection ended, once it has.
func (p *Peer) CloseReason() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closeReason
}

// Close ends the connection.
func (p *Peer) Close(reason string) {
	p.transport.Close(reason)
	p.shutdown(reason)
}

func (p *Peer) lost() *Error {
	reason := p.CloseReason()
	message := "connection lost"
	if reason != "" {
		message += ": " + reason
	}
	return &Error{RPCCode: ConnectionLost, Message: message, Data: ErrorData{Name: "ConnectionLostError"}}
}

func (p *Peer) send(message any) error {
	text, err := json.Marshal(message)
	if err != nil {
		return err
	}
	if len(text) > MaxMessageBytes {
		return Errorf(InvalidParams, "message exceeds the protocol limit of %d bytes", MaxMessageBytes)
	}
	p.sendMu.Lock()
	defer p.sendMu.Unlock()
	return p.transport.Send(text)
}

// Notify sends a notification; on a closed connection it does nothing.
func (p *Peer) Notify(method string, params any) {
	if p.Closed() {
		return
	}
	_ = p.send(outNotification{JSONRPC: "2.0", Method: method, Params: params})
}

// Request sends a request and waits for its answer. Cancelling ctx sends
// `$/cancel` and fails with REQUEST_CANCELLED.
func (p *Peer) Request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id := p.nextID.Add(1)
	call := &pendingCall{done: make(chan struct{})}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, p.lost()
	}
	p.pending[id] = call
	p.mu.Unlock()
	if err := p.send(outRequest{JSONRPC: "2.0", ID: id, Method: method, Params: params}); err != nil {
		p.mu.Lock()
		delete(p.pending, id)
		p.mu.Unlock()
		return nil, err
	}
	select {
	case <-call.done:
		return call.result, call.err
	case <-ctx.Done():
		p.mu.Lock()
		_, still := p.pending[id]
		delete(p.pending, id)
		p.mu.Unlock()
		if still {
			p.Notify("$/cancel", map[string]int64{"id": id})
		}
		return nil, &Error{RPCCode: RequestCancelled, Message: method + " cancelled", Data: ErrorData{Name: "AbortError"}}
	}
}

func (p *Peer) heartbeat() {
	interval := p.options.HeartbeatInterval
	if interval <= 0 {
		interval = HeartbeatInterval
	}
	timeout := p.options.HeartbeatTimeout
	if timeout <= 0 {
		timeout = HeartbeatTimeout
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	lastTick := time.Now()
	for {
		select {
		case <-p.closedCh:
			return
		case <-ticker.C:
			now := time.Now()
			late := now.Sub(lastTick) > 2*interval
			lastTick = now
			if late {
				// A tick this late means this process was frozen (a doze, a host
				// suspend), not that the other side went quiet: count from now.
				// The freeze it was told about has happened and ended, too.
				p.lastHeard.Store(now.UnixNano())
				p.dozing.Store(false)
			}
			if p.dozing.Load() {
				continue
			}
			if time.Since(time.Unix(0, p.lastHeard.Load())) > timeout {
				p.Close("heartbeat lost")
				return
			}
			p.Notify("$/heartbeat", struct{}{})
		}
	}
}

func (p *Peer) readLoop() {
	for {
		text, err := p.transport.Receive()
		if err != nil {
			reason := err.Error()
			var closeErr *CloseError
			if errors.As(err, &closeErr) {
				reason = closeErr.Reason
			}
			p.shutdown(reason)
			return
		}
		p.receive(text)
	}
}

// CloseError is what a transport's Receive returns when the pipe closed, with the reason.
type CloseError struct{ Reason string }

func (e *CloseError) Error() string { return e.Reason }

func (p *Peer) receive(text []byte) {
	p.lastHeard.Store(time.Now().UnixNano())
	p.dozing.Store(false)
	if len(text) > MaxMessageBytes {
		_ = p.send(outError{JSONRPC: "2.0", Error: &wireError{Code: InvalidRequest, Message: "message too large"}})
		return
	}
	var message wireMessage
	if err := json.Unmarshal(text, &message); err != nil {
		_ = p.send(outError{JSONRPC: "2.0", Error: &wireError{Code: ParseError, Message: "invalid JSON"}})
		return
	}
	if message.JSONRPC != "2.0" {
		return
	}
	var id *int64
	if message.ID != nil {
		var value float64
		if json.Unmarshal(*message.ID, &value) == nil && value == float64(int64(value)) {
			v := int64(value)
			id = &v
		}
	}
	if message.Method != "" {
		if id != nil {
			p.dispatch(*id, message.Method, message.Params)
		} else {
			p.notified(message.Method, message.Params)
		}
		return
	}
	if id != nil {
		p.settle(*id, message)
	}
}

func (p *Peer) notified(method string, params json.RawMessage) {
	if method == "$/doze" {
		// The runtime is about to freeze this box: wait for it to speak again
		// before judging silence (receive clears the flag on the next message).
		p.dozing.Store(true)
		return
	}
	if method != "$/cancel" {
		// The daemon listens to no other notification from the runtime; heartbeats only refresh lastHeard.
		return
	}
	var body struct {
		ID *float64 `json:"id"`
	}
	if json.Unmarshal(params, &body) != nil || body.ID == nil {
		return
	}
	p.mu.Lock()
	cancel := p.running[int64(*body.ID)]
	p.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (p *Peer) settle(id int64, message wireMessage) {
	p.mu.Lock()
	call := p.pending[id]
	delete(p.pending, id)
	p.mu.Unlock()
	if call == nil {
		return
	}
	if message.Error != nil {
		data := ErrorData{}
		if message.Error.Data != nil {
			data = *message.Error.Data
		}
		call.err = &Error{RPCCode: message.Error.Code, Message: message.Error.Message, Data: data}
	} else if len(message.Result) == 0 {
		call.result = json.RawMessage("null")
	} else {
		call.result = message.Result
	}
	close(call.done)
}

func toWireError(err error) *wireError {
	var rpcErr *Error
	if errors.As(err, &rpcErr) {
		data := rpcErr.Data
		return &wireError{Code: rpcErr.RPCCode, Message: rpcErr.Message, Data: &data}
	}
	return &wireError{Code: CallFailed, Message: err.Error(), Data: &ErrorData{Name: "Error"}}
}

// dispatch registers the call before its handler goroutine starts, so a
// `$/cancel` read right after the request always finds it.
func (p *Peer) dispatch(id int64, method string, params json.RawMessage) {
	if p.options.Handle == nil {
		_ = p.send(outError{JSONRPC: "2.0", ID: &id, Error: &wireError{Code: MethodNotFound, Message: "no handler for " + method}})
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		cancel()
		return
	}
	p.running[id] = cancel
	p.mu.Unlock()
	go p.answer(ctx, cancel, id, method, params)
}

func (p *Peer) answer(ctx context.Context, cancel context.CancelFunc, id int64, method string, params json.RawMessage) {
	defer func() {
		p.mu.Lock()
		delete(p.running, id)
		p.mu.Unlock()
		cancel()
	}()
	result, err := p.callHandler(ctx, id, method, params)
	if err != nil {
		if ctx.Err() != nil && p.Closed() {
			return
		}
		wire := toWireError(err)
		if ctx.Err() != nil {
			wire = &wireError{Code: RequestCancelled, Message: method + " cancelled", Data: &ErrorData{Name: "AbortError"}}
		}
		_ = p.send(outError{JSONRPC: "2.0", ID: &id, Error: wire})
		return
	}
	if p.Closed() {
		return
	}
	if result == nil {
		result = json.RawMessage("null")
	}
	if sendErr := p.send(outResult{JSONRPC: "2.0", ID: id, Result: result}); sendErr != nil && !p.Closed() {
		// A result over the size limit still answers the call, with a bounded error.
		_ = p.send(outError{JSONRPC: "2.0", ID: &id, Error: toWireError(sendErr)})
	}
}

func (p *Peer) callHandler(ctx context.Context, id int64, method string, params json.RawMessage) (result any, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = Errorf(InternalError, "%s failed: %v", method, recovered)
		}
	}()
	return p.options.Handle(ctx, id, method, params)
}

func (p *Peer) shutdown(reason string) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	p.closeReason = reason
	pending := p.pending
	running := p.running
	p.pending = map[int64]*pendingCall{}
	p.running = map[int64]context.CancelFunc{}
	p.mu.Unlock()
	lost := p.lost()
	for _, call := range pending {
		call.err = lost
		close(call.done)
	}
	for _, cancel := range running {
		cancel()
	}
	close(p.closedCh)
}
