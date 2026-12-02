// Package rpc is the daemon side of the tnega daemon protocol: JSON-RPC 2.0
// over a message transport, with heartbeats, cancellation and the error
// shapes of `@tnega/daemon-protocol` (packages/daemon/protocol/src).
package rpc

import (
	"encoding/base64"
	"fmt"
	"time"
)

// ProtocolVersion is the version this build speaks; a runtime accepts it and the one before.
const ProtocolVersion = 1

// MaxMessageBytes is the largest single message either side sends or accepts.
const MaxMessageBytes = 32 * 1024 * 1024

// MaxPayloadBytes is the largest byte payload in one message, before base64.
const MaxPayloadBytes = 16 * 1024 * 1024

// Heartbeat timing, as in methods.ts.
const (
	HeartbeatInterval = 10 * time.Second
	HeartbeatTimeout  = 30 * time.Second
)

// JSON-RPC error codes: the standard ones, then the protocol's own.
const (
	ParseError       = -32700
	InvalidRequest   = -32600
	MethodNotFound   = -32601
	InvalidParams    = -32602
	InternalError    = -32603
	CallFailed       = -32000
	VersionRefused   = -32001
	WorkspaceDenied  = -32002
	ConnectionLost   = -32003
	NotInitialized   = -32004
	StreamLost       = -32005
	RequestCancelled = -32800
)

// ErrorData is what the caller needs to rebuild the error it would have seen locally.
type ErrorData struct {
	Name   string `json:"name,omitempty"`
	Code   string `json:"code,omitempty"`
	Status *int   `json:"status,omitempty"`
}

// Error is an error with a protocol code. Handlers return it to answer with
// that code; any other error answers CALL_FAILED with the name `Error`.
type Error struct {
	RPCCode int
	Message string
	Data    ErrorData
}

func (e *Error) Error() string { return e.Message }

// Errorf builds an *Error with a protocol code and no name or code.
func Errorf(code int, format string, args ...any) *Error {
	return &Error{RPCCode: code, Message: fmt.Sprintf(format, args...)}
}

// Failure is a call that ran and failed: CALL_FAILED with the given name and
// string code, like a thrown Error with a `code` property.
func Failure(name, code, message string) *Error {
	return &Error{RPCCode: CallFailed, Message: message, Data: ErrorData{Name: name, Code: code}}
}

// IsConnectionLost reports whether err means the connection went away.
func IsConnectionLost(err error) bool {
	e, ok := err.(*Error)
	return ok && e.RPCCode == ConnectionLost
}

// EncodeBytes is base64 with the protocol's payload limit.
func EncodeBytes(data []byte) (string, error) {
	if len(data) > MaxPayloadBytes {
		return "", Errorf(InvalidParams, "payload of %d bytes exceeds the protocol limit of %d", len(data), MaxPayloadBytes)
	}
	return base64.StdEncoding.EncodeToString(data), nil
}

// DecodeBytes reverses EncodeBytes. Like Node's Buffer.from(…, 'base64') it
// tolerates missing padding.
func DecodeBytes(text string) ([]byte, error) {
	if out, err := base64.StdEncoding.DecodeString(text); err == nil {
		return out, nil
	}
	return base64.RawStdEncoding.DecodeString(text)
}

// Capabilities is what a daemon announces it can do.
type Capabilities struct {
	FS       bool     `json:"fs,omitempty"`
	Process  bool     `json:"process,omitempty"`
	HTTP     bool     `json:"http,omitempty"`
	Shell    string   `json:"shell,omitempty"`
	Platform string   `json:"platform,omitempty"`
	Sandbox  []string `json:"sandbox,omitempty"`
	Services []string `json:"services,omitempty"`
	// Doze: this daemon understands $/doze, so the runtime may freeze it between calls.
	Doze bool `json:"doze,omitempty"`
}

// Workspace is one announced workspace.
type Workspace struct {
	ID   string `json:"id"`
	Path string `json:"path"`
}

// InitializeParams is the daemon's handshake.
type InitializeParams struct {
	ProtocolVersion int          `json:"protocolVersion"`
	DeviceID        string       `json:"deviceId"`
	Capabilities    Capabilities `json:"capabilities"`
	Workspaces      []Workspace  `json:"workspaces"`
}

// InitializeResult is the runtime's answer to the handshake.
type InitializeResult struct {
	ProtocolVersion int    `json:"protocolVersion"`
	ServerTime      string `json:"serverTime"`
}
