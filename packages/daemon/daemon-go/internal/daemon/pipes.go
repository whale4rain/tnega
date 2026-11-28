package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"strconv"
	"sync"
	"time"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// Long-lived processes the runtime talks to over stdin and stdout, such as a
// coding session's MCP servers (`pipes`, as the daemon's pipes.ts serves it).
// Only a daemon that is itself the sandbox (a box) serves these: they run with
// no inner sandbox, in a folder inside an announced workspace.

const earlyOutputLimit = 1024 * 1024

// AttachGrace is how long a started process waits for its follower before it is killed and forgotten.
const AttachGrace = 30 * time.Second

type pipeEvent struct {
	Type string `json:"type"`
	Data string `json:"data"`
}

type piped struct {
	mu    sync.Mutex
	cmd   *exec.Cmd
	stdin io.WriteCloser
	// writeMu keeps each write whole: calls run on their own goroutines, and a
	// write over PIPE_BUF could interleave with another and break the framing.
	writeMu    sync.Mutex
	early      []pipeEvent
	earlyBytes int
	follower   func(any)
	exit       *string
	onExit     map[int]func(string)
	nextExit   int
	unattached *time.Timer
}

// Pipes is the `pipes` service and its teardown.
type Pipes struct {
	Service ExposedService
	mu      sync.Mutex
	pipes   map[string]*piped
	grace   time.Duration
}

func (p *Pipes) forget(id string, entry *piped) {
	entry.mu.Lock()
	if entry.unattached != nil {
		entry.unattached.Stop()
		entry.unattached = nil
	}
	entry.mu.Unlock()
	p.mu.Lock()
	if p.pipes[id] == entry {
		delete(p.pipes, id)
	}
	p.mu.Unlock()
}

func (entry *piped) kill() {
	entry.mu.Lock()
	gone := entry.exit != nil
	entry.mu.Unlock()
	if !gone {
		killTree(entry.cmd)
	}
}

// Dispose kills every piped process.
func (p *Pipes) Dispose() {
	p.mu.Lock()
	all := map[string]*piped{}
	for id, entry := range p.pipes {
		all[id] = entry
	}
	p.mu.Unlock()
	for id, entry := range all {
		p.forget(id, entry)
		entry.kill()
	}
}

func (p *Pipes) lookup(args []json.RawMessage) (string, *piped, error) {
	id, err := stringArg(args, 0, "id")
	if err != nil {
		return "", nil, err
	}
	p.mu.Lock()
	entry := p.pipes[id]
	p.mu.Unlock()
	if entry == nil {
		return id, nil, invalid("no process %s", id)
	}
	return id, entry, nil
}

// ExposePipes serves pipes in the announced workspaces. grace 0 uses AttachGrace.
func ExposePipes(workspaces []rpc.Workspace, grace time.Duration) *Pipes {
	if grace <= 0 {
		grace = AttachGrace
	}
	pipes := &Pipes{pipes: map[string]*piped{}, grace: grace}
	pipes.Service = ExposedService{
		Calls: map[string]CallFunc{
			"start": func(_ context.Context, args []json.RawMessage) (any, error) {
				cwdArg, err := stringArg(args, 0, "cwd")
				if err != nil {
					return nil, err
				}
				cwd, err := insideAny(workspaces, cwdArg)
				if err != nil {
					return nil, err
				}
				if !isDirectory(cwd) {
					return nil, invalid("%s is not a folder", cwdArg)
				}
				var argv []string
				if len(args) < 2 || json.Unmarshal(args[1], &argv) != nil || len(argv) == 0 || argv[0] == "" {
					return nil, invalid("argv must be a non-empty list of strings")
				}
				var env map[string]any
				if len(args) > 2 && string(args[2]) != "null" {
					if json.Unmarshal(args[2], &env) != nil {
						return nil, invalid("env must be an object of strings")
					}
				}
				extra, err := envOf(env)
				if err != nil {
					return nil, err
				}
				cmd := command(argv, cwd, extra)
				stdin, err := cmd.StdinPipe()
				if err != nil {
					return nil, err
				}
				stdout, err := cmd.StdoutPipe()
				if err != nil {
					return nil, err
				}
				stderr, err := cmd.StderrPipe()
				if err != nil {
					return nil, err
				}
				if err := cmd.Start(); err != nil {
					return nil, invalid("could not start %s: %s", argv[0], spawnError(argv[0], err))
				}
				id := randomID()
				entry := &piped{cmd: cmd, stdin: stdin, onExit: map[int]func(string){}}
				deliver := func(event pipeEvent) {
					entry.mu.Lock()
					if follower := entry.follower; follower != nil {
						entry.mu.Unlock()
						follower(event)
						return
					}
					entry.early = append(entry.early, event)
					entry.earlyBytes += len(event.Data)
					for entry.earlyBytes > earlyOutputLimit && len(entry.early) > 1 {
						entry.earlyBytes -= len(entry.early[0].Data)
						entry.early = entry.early[1:]
					}
					entry.mu.Unlock()
				}
				var readers sync.WaitGroup
				read := func(source io.Reader, kind string) {
					defer readers.Done()
					buffer := make([]byte, 32*1024)
					var pending []byte
					for {
						n, err := source.Read(buffer)
						if n > 0 {
							pending = append(pending, buffer[:n]...)
							cut := completeUTF8(pending)
							if cut > 0 {
								deliver(pipeEvent{Type: kind, Data: string(pending[:cut])})
								pending = append([]byte(nil), pending[cut:]...)
							}
						}
						if err != nil {
							if len(pending) > 0 {
								deliver(pipeEvent{Type: kind, Data: string(pending)})
							}
							return
						}
					}
				}
				readers.Add(2)
				go read(stdout, "stdout")
				go read(stderr, "stderr")
				go func() {
					readers.Wait()
					err := cmd.Wait()
					reason := "exited with 0"
					if err != nil {
						var exitErr *exec.ExitError
						if errors.As(err, &exitErr) {
							if signal := signalName(exitErr.ProcessState); signal != "" {
								reason = "killed by " + signal
							} else {
								reason = "exited with " + strconv.Itoa(exitErr.ExitCode())
							}
						} else {
							reason = "failed: " + err.Error()
						}
					}
					entry.mu.Lock()
					entry.exit = &reason
					listeners := make([]func(string), 0, len(entry.onExit))
					for _, listener := range entry.onExit {
						listeners = append(listeners, listener)
					}
					entry.mu.Unlock()
					for _, listener := range listeners {
						listener(reason)
					}
				}()
				pipes.mu.Lock()
				pipes.pipes[id] = entry
				pipes.mu.Unlock()
				entry.mu.Lock()
				entry.unattached = time.AfterFunc(pipes.grace, func() {
					pipes.forget(id, entry)
					entry.kill()
				})
				entry.mu.Unlock()
				return id, nil
			},
			"write": func(_ context.Context, args []json.RawMessage) (any, error) {
				_, entry, err := pipes.lookup(args)
				if err != nil {
					return nil, err
				}
				data, err := stringArg(args, 1, "data")
				if err != nil {
					return nil, err
				}
				entry.mu.Lock()
				alive := entry.exit == nil
				entry.mu.Unlock()
				if alive {
					// A write after the process died is reported by its exit, not as a failure here.
					entry.writeMu.Lock()
					_, _ = io.WriteString(entry.stdin, data)
					entry.writeMu.Unlock()
				}
				return nil, nil
			},
			"close": func(_ context.Context, args []json.RawMessage) (any, error) {
				id, err := stringArg(args, 0, "id")
				if err != nil {
					return nil, err
				}
				pipes.mu.Lock()
				entry := pipes.pipes[id]
				pipes.mu.Unlock()
				if entry != nil {
					pipes.forget(id, entry)
					entry.kill()
				}
				return nil, nil
			},
		},
		Streams: map[string]StreamFunc{
			"attach": func(args []json.RawMessage, emit func(any), end func(string)) (func(), error) {
				id, entry, err := pipes.lookup(args)
				if err != nil {
					return nil, err
				}
				entry.mu.Lock()
				if entry.follower != nil {
					entry.mu.Unlock()
					return nil, invalid("process %s already has a follower", id)
				}
				if entry.unattached != nil {
					entry.unattached.Stop()
					entry.unattached = nil
				}
				early := entry.early
				entry.early = nil
				entry.earlyBytes = 0
				for _, event := range early {
					emit(event)
				}
				entry.follower = emit
				ended := func(reason string) {
					pipes.forget(id, entry)
					end(reason)
				}
				if entry.exit != nil {
					reason := *entry.exit
					entry.mu.Unlock()
					ended(reason)
					return func() {}, nil
				}
				key := entry.nextExit
				entry.nextExit++
				entry.onExit[key] = ended
				entry.mu.Unlock()
				// Nobody reads it any more (closed, or the connection never came back): the process goes too.
				return func() {
					entry.mu.Lock()
					delete(entry.onExit, key)
					entry.mu.Unlock()
					pipes.forget(id, entry)
					entry.kill()
				}, nil
			},
		},
	}
	return pipes
}

// completeUTF8 is how many leading bytes hold whole characters.
func completeUTF8(data []byte) int {
	for back := 1; back <= 3 && back <= len(data); back++ {
		b := data[len(data)-back]
		if b&0xC0 != 0x80 {
			// b starts a character: is it complete?
			need := 1
			switch {
			case b >= 0xF0:
				need = 4
			case b >= 0xE0:
				need = 3
			case b >= 0xC0:
				need = 2
			}
			if back < need {
				return len(data) - back
			}
			return len(data)
		}
	}
	return len(data)
}
