package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// WorkspaceID stays the same for one path on one machine (as `workspaceId` in index.ts).
func WorkspaceID(path string) string {
	absolute, err := filepath.Abs(path)
	if err != nil {
		absolute = path
	}
	sum := sha256.Sum256([]byte(absolute))
	return "ws_" + hex.EncodeToString(sum[:])[:16]
}

// DefaultDeviceID is derived from the host name, as the TypeScript daemon does.
func DefaultDeviceID() string {
	host, _ := os.Hostname()
	sum := sha256.Sum256([]byte(host))
	return "dev_" + hex.EncodeToString(sum[:])[:12]
}

// Options configures a daemon.
type Options struct {
	// Connect opens a fresh connection; called again for every reconnect.
	Connect    func() (rpc.Transport, error)
	Workspaces []string
	DeviceID   string
	// Reconnect with exponential backoff between MinDelay and MaxDelay; NoReconnect stops after one connection.
	NoReconnect bool
	MinDelay    time.Duration
	MaxDelay    time.Duration
	NoHeartbeat bool
	// Terminals are served unless NoTerminals; Pty replaces the platform PTY (tests).
	NoTerminals bool
	Pty         PtySpawn
	// Pipes serves stdio processes with no inner sandbox: only for a daemon that is itself the sandbox.
	Pipes bool
	// ProtocolVersion sent in initialize; only tests change it.
	ProtocolVersion int
	OnState         func(state, detail string)
}

// Daemon is a running daemon.
type Daemon struct {
	DeviceID   string
	Workspaces []rpc.Workspace

	options  Options
	service  *Service
	ready    chan struct{}
	readyErr error
	stopped  chan struct{}

	mu       sync.Mutex
	state    string
	stopping bool
	peer     *rpc.Peer
	wake     chan struct{}
	first    bool
}

// Capabilities is what this daemon announces.
func (d *Daemon) Capabilities() rpc.Capabilities {
	return rpc.Capabilities{
		FS: true, Process: true, HTTP: true,
		Shell:    DescribeShell(d.service.Shell()),
		Platform: NodePlatform(),
		Services: d.service.Services(),
	}
}

// Start runs a daemon: dial the runtime, announce the workspaces, serve until
// closed. A dropped connection is dialled again with backoff; a refused
// handshake (wrong version, unknown device) stops the daemon.
func Start(options Options) *Daemon {
	workspaces := make([]rpc.Workspace, 0, len(options.Workspaces))
	for _, path := range options.Workspaces {
		absolute, err := filepath.Abs(path)
		if err != nil {
			absolute = path
		}
		workspaces = append(workspaces, rpc.Workspace{ID: WorkspaceID(absolute), Path: absolute})
	}
	deviceID := options.DeviceID
	if deviceID == "" {
		deviceID = DefaultDeviceID()
	}
	services := map[string]ExposedService{}
	var order []string
	var terminals *TerminalManager
	if !options.NoTerminals && (TerminalsSupported || options.Pty != nil) {
		terminals = NewTerminalManager(options.Pty)
		services["terminals"] = ExposeTerminals(terminals, workspaces)
		order = append(order, "terminals")
	}
	var pipes *Pipes
	if options.Pipes {
		pipes = ExposePipes(workspaces, 0)
		services["pipes"] = pipes.Service
		order = append(order, "pipes")
	}
	service := NewService(workspaces, services, order, nil, func() {
		if pipes != nil {
			pipes.Dispose()
		}
		if terminals != nil {
			terminals.Dispose()
		}
	})
	if options.MinDelay <= 0 {
		options.MinDelay = 500 * time.Millisecond
	}
	if options.MaxDelay <= 0 {
		options.MaxDelay = 30 * time.Second
	}
	d := &Daemon{
		DeviceID:   deviceID,
		Workspaces: workspaces,
		options:    options,
		service:    service,
		ready:      make(chan struct{}),
		stopped:    make(chan struct{}),
		state:      "connecting",
		first:      true,
	}
	go d.loop()
	return d
}

// Ready is closed on the first accepted handshake, or when the daemon gives up before one.
func (d *Daemon) Ready() <-chan struct{} { return d.ready }

// ReadyErr is why the daemon never became ready, once Ready is closed.
func (d *Daemon) ReadyErr() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.readyErr
}

// Stopped is closed when the daemon stops for good (closed, or refused).
func (d *Daemon) Stopped() <-chan struct{} { return d.stopped }

// State is connecting, ready, reconnecting or stopped.
func (d *Daemon) State() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.state
}

func (d *Daemon) setState(state, detail string) {
	d.mu.Lock()
	d.state = state
	d.mu.Unlock()
	if d.options.OnState != nil {
		d.options.OnState(state, detail)
	}
}

func (d *Daemon) markReady(err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if !d.first {
		return
	}
	d.first = false
	d.readyErr = err
	close(d.ready)
}

func (d *Daemon) isStopping() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.stopping
}

// session runs one connection: "closed" when it ended, "refused" when the runtime refused the handshake.
func (d *Daemon) session() (string, error) {
	transport, err := d.options.Connect()
	if err != nil {
		return "", err
	}
	peer := rpc.NewPeer(transport, rpc.PeerOptions{Handle: d.service.Handle, NoHeartbeat: d.options.NoHeartbeat})
	d.mu.Lock()
	if d.stopping {
		d.mu.Unlock()
		peer.Close("daemon stopped")
		return "closed", nil
	}
	d.peer = peer
	d.mu.Unlock()
	d.service.Attach(peer)
	version := d.options.ProtocolVersion
	if version == 0 {
		version = rpc.ProtocolVersion
	}
	_, err = peer.Request(context.Background(), "initialize", rpc.InitializeParams{
		ProtocolVersion: version,
		DeviceID:        d.DeviceID,
		Capabilities:    d.Capabilities(),
		Workspaces:      d.Workspaces,
	})
	if err != nil {
		var rpcErr *rpc.Error
		if errors.As(err, &rpcErr) && rpcErr.RPCCode != rpc.ConnectionLost {
			peer.Close("refused")
			d.markReady(err)
			return "refused", err
		}
		return "", err
	}
	d.setState("ready", "")
	d.markReady(nil)
	<-peer.Done()
	return "closed", nil
}

func (d *Daemon) loop() {
	delay := d.options.MinDelay
	for !d.isStopping() {
		outcome, err := d.session()
		if outcome == "refused" {
			if err != nil {
				d.setState("stopped", err.Error())
			}
			break
		}
		if outcome == "closed" {
			delay = d.options.MinDelay
		} else if err != nil && d.options.NoReconnect {
			d.markReady(err)
		}
		if d.isStopping() || d.options.NoReconnect {
			break
		}
		detail := ""
		if err != nil {
			detail = err.Error()
		}
		d.setState("reconnecting", detail)
		wake := make(chan struct{})
		d.mu.Lock()
		d.wake = wake
		d.mu.Unlock()
		select {
		case <-time.After(delay):
		case <-wake:
		}
		delay *= 2
		if delay > d.options.MaxDelay {
			delay = d.options.MaxDelay
		}
		if delay < d.options.MinDelay {
			delay = d.options.MinDelay
		}
	}
	if !d.isStopping() {
		if d.State() != "stopped" {
			d.setState("stopped", "")
		}
		d.service.Close()
		d.markReady(errors.New("daemon stopped before it connected"))
		close(d.stopped)
	}
}

// Close stops: no more reconnects, cancel in-flight calls, kill the
// background processes this daemon started, close the connection.
func (d *Daemon) Close() {
	d.mu.Lock()
	if d.stopping {
		d.mu.Unlock()
		return
	}
	d.stopping = true
	peer := d.peer
	wake := d.wake
	d.mu.Unlock()
	if wake != nil {
		select {
		case <-wake:
		default:
			close(wake)
		}
	}
	if peer != nil {
		peer.Close("daemon stopped")
	}
	d.service.Close()
	d.markReady(errors.New("daemon stopped before it connected"))
	d.setState("stopped", "")
	close(d.stopped)
}
