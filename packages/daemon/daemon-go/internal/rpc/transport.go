package rpc

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

var localHosts = map[string]bool{"localhost": true, "127.0.0.1": true, "::1": true, "[::1]": true}

// CheckServerURL refuses anything but `wss://`, or `ws://` to this machine
// (or anywhere with allowPlain), before a token is sent to it.
func CheckServerURL(raw string, allowPlain bool) (*url.URL, error) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return nil, fmt.Errorf("not a server URL: %s", raw)
	}
	if parsed.Scheme == "wss" {
		return parsed, nil
	}
	if parsed.Scheme == "ws" && (localHosts[parsed.Hostname()] || allowPlain) {
		return parsed, nil
	}
	return nil, fmt.Errorf("refusing %s://%s: a daemon connects only over wss:// (or ws://localhost for development)", parsed.Scheme, parsed.Host)
}

type webSocketTransport struct {
	conn      *websocket.Conn
	ctx       context.Context
	cancel    context.CancelFunc
	closeOnce sync.Once
	mu        sync.Mutex
	reason    string
}

// DialWebSocket dials a runtime. The token goes as a bearer header on the
// upgrade request. Cancelling ctx abandons the dial.
func DialWebSocket(ctx context.Context, serverURL, token string, allowPlain bool, timeout time.Duration) (Transport, error) {
	parsed, err := CheckServerURL(serverURL, allowPlain)
	if err != nil {
		return nil, err
	}
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	dialCtx, cancelDial := context.WithTimeout(ctx, timeout)
	defer cancelDial()
	header := http.Header{}
	if token != "" {
		header.Set("Authorization", "Bearer "+token)
	}
	conn, _, err := websocket.Dial(dialCtx, parsed.String(), &websocket.DialOptions{
		HTTPHeader: header,
		HTTPClient: &http.Client{Transport: &http.Transport{Proxy: noProxyForDaemon, DialContext: (&net.Dialer{Timeout: timeout}).DialContext}},
	})
	if err != nil {
		if errors.Is(dialCtx.Err(), context.DeadlineExceeded) {
			return nil, fmt.Errorf("could not reach %s in time", parsed.Host)
		}
		return nil, fmt.Errorf("could not connect to %s: %v", parsed.Host, err)
	}
	conn.SetReadLimit(MaxMessageBytes + 1024)
	connCtx, cancel := context.WithCancel(context.Background())
	return &webSocketTransport{conn: conn, ctx: connCtx, cancel: cancel}, nil
}

// The daemon's own link to the server never goes through HTTPS_PROXY: in a box
// that proxy is the egress proxy for the agent's commands, and the server is
// reached directly (as undici's WebSocket does in the TypeScript daemon).
func noProxyForDaemon(*http.Request) (*url.URL, error) { return nil, nil }

func (t *webSocketTransport) Send(message []byte) error {
	return t.conn.Write(t.ctx, websocket.MessageText, message)
}

func (t *webSocketTransport) Receive() ([]byte, error) {
	_, data, err := t.conn.Read(t.ctx)
	if err != nil {
		t.mu.Lock()
		reason := t.reason
		t.mu.Unlock()
		if reason == "" {
			var closeErr websocket.CloseError
			if errors.As(err, &closeErr) {
				reason = closeErr.Reason
				if reason == "" {
					reason = fmt.Sprintf("closed (%d)", closeErr.Code)
				}
			} else {
				reason = "socket error"
			}
		}
		return nil, &CloseError{Reason: reason}
	}
	return data, nil
}

func (t *webSocketTransport) Close(reason string) {
	t.closeOnce.Do(func() {
		t.mu.Lock()
		t.reason = reason
		t.mu.Unlock()
		if len(reason) > 120 {
			reason = reason[:120]
		}
		go func() {
			_ = t.conn.Close(websocket.StatusNormalClosure, reason)
			t.cancel()
		}()
		// A peer that never answers the close handshake must not hold the daemon.
		time.AfterFunc(2*time.Second, t.cancel)
	})
}

type streamTransport struct {
	reader    *bufio.Reader
	writer    io.Writer
	closer    func()
	writeMu   sync.Mutex
	closeOnce sync.Once
	closed    chan struct{}
	mu        sync.Mutex
	reason    string
}

// StreamTransport carries one message per line over a byte stream (the
// daemon's stdin and stdout with `--stdio`): JSON text never holds a raw newline.
func StreamTransport(reader io.Reader, writer io.Writer, closer func()) Transport {
	return &streamTransport{reader: bufio.NewReaderSize(reader, 1<<20), writer: writer, closer: closer, closed: make(chan struct{})}
}

func (t *streamTransport) Send(message []byte) error {
	select {
	case <-t.closed:
		return errors.New("transport is closed")
	default:
	}
	t.writeMu.Lock()
	defer t.writeMu.Unlock()
	buffer := make([]byte, 0, len(message)+1)
	buffer = append(append(buffer, message...), '\n')
	_, err := t.writer.Write(buffer)
	return err
}

func (t *streamTransport) Receive() ([]byte, error) {
	for {
		line, err := t.readLine()
		if err != nil {
			t.mu.Lock()
			reason := t.reason
			t.mu.Unlock()
			if reason == "" {
				reason = err.Error()
			}
			return nil, &CloseError{Reason: reason}
		}
		line = []byte(strings.TrimRight(string(line), "\r\n"))
		if len(line) > 0 {
			return line, nil
		}
	}
}

// readLine reads one line of at most MaxMessageBytes; a longer one ends the
// stream, since there is no way to find where the next message starts.
func (t *streamTransport) readLine() ([]byte, error) {
	var line []byte
	for {
		chunk, err := t.reader.ReadSlice('\n')
		if len(line)+len(chunk) > MaxMessageBytes+2 {
			t.Close("message exceeds the protocol limit")
			return nil, errors.New("message exceeds the protocol limit")
		}
		line = append(line, chunk...)
		if err == nil {
			return line, nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, errors.New("closed")
		}
	}
}

func (t *streamTransport) Close(reason string) {
	t.closeOnce.Do(func() {
		t.mu.Lock()
		t.reason = reason
		t.mu.Unlock()
		close(t.closed)
		if t.closer != nil {
			t.closer()
		}
	})
}
