package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"sync"
	"time"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// rememberedCalls is how many mutating calls are remembered by callId, for retries.
const rememberedCalls = 512

// tailInterval is how often a background process's output tail is pushed while it changes.
const tailInterval = 500 * time.Millisecond

type served struct {
	workspace rpc.Workspace
	fs        *WorkspaceFS
	realRoot  string
}

type rememberedCall struct {
	done   chan struct{}
	result any
	err    error
}

type backgroundEntry struct {
	process     *Background
	workspaceID string
}

// Service is what one daemon serves: its workspaces' files, commands
// confined by the local sandbox, background processes, HTTP and the exposed
// services. Built once per daemon and reused across reconnects, so a retried
// call finds its first answer and a background process survives a dropped
// connection.
type Service struct {
	workspaces []rpc.Workspace
	services   map[string]ExposedService
	order      []string
	sandbox    *Sandbox
	shell      SystemShell
	streams    *StreamHub
	onClose    func()

	mu         sync.Mutex
	peer       *rpc.Peer
	served     map[string]*served
	calls      map[string]*rememberedCall
	callOrder  []string
	background map[string]*backgroundEntry
	closed     bool
}

// NewService builds the daemon's service. order lists the exposed services as announced.
func NewService(workspaces []rpc.Workspace, services map[string]ExposedService, order []string, streams *StreamHub, onClose func()) *Service {
	if streams == nil {
		streams = NewStreamHub(0, 0)
	}
	return &Service{
		workspaces: workspaces,
		services:   services,
		order:      order,
		sandbox:    NewSandbox(),
		shell:      ResolveSystemShell(),
		streams:    streams,
		onClose:    onClose,
		served:     map[string]*served{},
		calls:      map[string]*rememberedCall{},
		background: map[string]*backgroundEntry{},
	}
}

// Services are the names of the exposed services, in announcement order.
func (s *Service) Services() []string { return append([]string(nil), s.order...) }

// Shell is the system shell commands run in.
func (s *Service) Shell() SystemShell { return s.shell }

// Attach serves on this peer; notifications go to the latest one.
func (s *Service) Attach(peer *rpc.Peer) {
	s.mu.Lock()
	s.peer = peer
	s.mu.Unlock()
	s.streams.Attach(peer)
}

func (s *Service) notify(method string, params any) {
	s.mu.Lock()
	peer := s.peer
	s.mu.Unlock()
	if peer != nil {
		peer.Notify(method, params)
	}
}

// Handle answers one request, remembering mutating calls by callId.
func (s *Service) Handle(ctx context.Context, id int64, method string, params json.RawMessage) (any, error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, rpc.Errorf(rpc.ConnectionLost, "daemon is closing")
	}
	s.mu.Unlock()
	var probe struct {
		CallID *string `json:"callId"`
	}
	_ = json.Unmarshal(params, &probe)
	if probe.CallID == nil {
		return s.dispatch(ctx, id, method, params, "")
	}
	callID := *probe.CallID
	s.mu.Lock()
	if remembered := s.calls[callID]; remembered != nil {
		s.mu.Unlock()
		<-remembered.done
		return remembered.result, remembered.err
	}
	entry := &rememberedCall{done: make(chan struct{})}
	s.calls[callID] = entry
	s.callOrder = append(s.callOrder, callID)
	for len(s.calls) > rememberedCalls && len(s.callOrder) > 0 {
		oldest := s.callOrder[0]
		s.callOrder = s.callOrder[1:]
		delete(s.calls, oldest)
	}
	s.mu.Unlock()
	entry.result, entry.err = s.dispatch(ctx, id, method, params, callID)
	if entry.err != nil {
		// A failed call may be retried for real; only answers are remembered.
		s.mu.Lock()
		if s.calls[callID] == entry {
			delete(s.calls, callID)
			// Keep the order in step with the map, so it stays bounded and a
			// later retry with this callId is not evicted early.
			for index, id := range s.callOrder {
				if id == callID {
					s.callOrder = append(s.callOrder[:index], s.callOrder[index+1:]...)
					break
				}
			}
		}
		s.mu.Unlock()
	}
	close(entry.done)
	return entry.result, entry.err
}

// Close kills background processes and drops streams and services.
func (s *Service) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	entries := make([]*backgroundEntry, 0, len(s.background))
	for _, entry := range s.background {
		entries = append(entries, entry)
	}
	s.background = map[string]*backgroundEntry{}
	s.calls = map[string]*rememberedCall{}
	s.callOrder = nil
	s.mu.Unlock()
	var wait sync.WaitGroup
	for _, entry := range entries {
		wait.Add(1)
		go func(entry *backgroundEntry) { defer wait.Done(); entry.process.Kill() }(entry)
	}
	wait.Wait()
	s.streams.Dispose()
	if s.onClose != nil {
		s.onClose()
	}
}

func (s *Service) workspace(id string) (*served, error) {
	if id == "" {
		return nil, invalid("workspaceId is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if known := s.served[id]; known != nil {
		return known, nil
	}
	for _, workspace := range s.workspaces {
		if workspace.ID == id {
			fs := &WorkspaceFS{Root: workspace.Path}
			entry := &served{workspace: workspace, fs: fs, realRoot: fs.RealRoot()}
			s.served[id] = entry
			return entry, nil
		}
	}
	return nil, &rpc.Error{RPCCode: rpc.WorkspaceDenied, Message: fmt.Sprintf("workspace %s is not served by this daemon", id), Data: rpc.ErrorData{Name: "WorkspaceDeniedError", Code: "WORKSPACE_DENIED"}}
}

func (s *Service) cwd(workspace *served, cwd *string) (string, error) {
	if cwd == nil {
		return "", invalid("cwd is required")
	}
	return resolveInside(workspace.workspace.Path, *cwd)
}

func decode[T any](raw json.RawMessage) (T, error) {
	var value T
	if len(raw) == 0 {
		return value, nil
	}
	if err := json.Unmarshal(raw, &value); err != nil {
		return value, invalid("invalid params: %v", err)
	}
	return value, nil
}

func required(value *string, name string) (string, error) {
	if value == nil {
		return "", invalid("%s must be a string", name)
	}
	return *value, nil
}

type fsParams struct {
	WorkspaceID string  `json:"workspaceId"`
	Path        *string `json:"path"`
	Start       *int64  `json:"start"`
	End         *int64  `json:"end"`
	Data        *string `json:"data"`
	Mode        string  `json:"mode"`
	Recursive   bool    `json:"recursive"`
	From        *string `json:"from"`
	To          *string `json:"to"`
}

type processParams struct {
	WorkspaceID string            `json:"workspaceId"`
	CallID      string            `json:"callId"`
	Cwd         *string           `json:"cwd"`
	Env         map[string]any    `json:"env"`
	TimeoutMs   *int64            `json:"timeoutMs"`
	MaxBuffer   *int              `json:"maxBuffer"`
	Sandbox     json.RawMessage   `json:"sandbox"`
	Stream      bool              `json:"stream"`
	Command     *string           `json:"command"`
	Argv        []json.RawMessage `json:"argv"`
	Unsandboxed bool              `json:"unsandboxed"`
}

func envOf(raw map[string]any) (map[string]string, error) {
	if raw == nil {
		return nil, nil
	}
	env := map[string]string{}
	for key, value := range raw {
		text, ok := value.(string)
		if !ok {
			return nil, invalid("env.%s must be a string", key)
		}
		env[key] = text
	}
	return env, nil
}

func argvOf(raw []json.RawMessage) ([]string, error) {
	argv := make([]string, 0, len(raw))
	for _, item := range raw {
		var text string
		if json.Unmarshal(item, &text) != nil {
			return nil, invalid("argv must be a list of strings")
		}
		argv = append(argv, text)
	}
	return argv, nil
}

type serviceParams struct {
	Service *string           `json:"service"`
	Method  *string           `json:"method"`
	Args    json.RawMessage   `json:"args"`
	Stream  *string           `json:"stream"`
	After   *float64          `json:"after"`
	_       []json.RawMessage `json:"-"`
}

func argsOf(raw json.RawMessage) ([]json.RawMessage, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var args []json.RawMessage
	if json.Unmarshal(raw, &args) != nil {
		return nil, invalid("args must be an array")
	}
	return args, nil
}

func (s *Service) dispatch(ctx context.Context, id int64, method string, raw json.RawMessage, callID string) (any, error) {
	switch method {
	case "fs/realRoot", "fs/resolve", "fs/stat", "fs/read", "fs/write", "fs/list", "fs/mkdir", "fs/remove", "fs/rename":
		return s.fsCall(ctx, method, raw)
	case "process/shell", "process/run":
		return s.run(ctx, id, method, raw, callID)
	case "process/start":
		return s.start(raw)
	case "process/kill":
		params, err := decode[struct {
			Handle string `json:"handle"`
		}](raw)
		if err != nil {
			return nil, err
		}
		s.mu.Lock()
		entry := s.background[params.Handle]
		s.mu.Unlock()
		if entry != nil {
			entry.process.Kill()
		}
		return nil, nil
	case "http/fetch":
		params, err := decode[HTTPFetchParams](raw)
		if err != nil {
			return nil, err
		}
		return fetchHTTP(ctx, params)
	case "service/call":
		params, err := decode[serviceParams](raw)
		if err != nil {
			return nil, err
		}
		service, err := s.exposed(params.Service)
		if err != nil {
			return nil, err
		}
		name, err := required(params.Method, "method")
		if err != nil {
			return nil, err
		}
		call := service.Calls[name]
		if call == nil {
			return nil, rpc.Errorf(rpc.MethodNotFound, "%s has no method %s", *params.Service, name)
		}
		args, err := argsOf(params.Args)
		if err != nil {
			return nil, err
		}
		return call(ctx, args)
	case "stream/open":
		params, err := decode[serviceParams](raw)
		if err != nil {
			return nil, err
		}
		service, err := s.exposed(params.Service)
		if err != nil {
			return nil, err
		}
		name, err := required(params.Method, "method")
		if err != nil {
			return nil, err
		}
		source := service.Streams[name]
		if source == nil {
			return nil, rpc.Errorf(rpc.MethodNotFound, "%s has no stream %s", *params.Service, name)
		}
		streamID, err := required(params.Stream, "stream")
		if err != nil {
			return nil, err
		}
		args, err := argsOf(params.Args)
		if err != nil {
			return nil, err
		}
		return nil, s.streams.Open(streamID, source, args)
	case "stream/resume":
		params, err := decode[serviceParams](raw)
		if err != nil {
			return nil, err
		}
		streamID, err := required(params.Stream, "stream")
		if err != nil {
			return nil, err
		}
		after := 0
		if params.After != nil {
			after = int(*params.After)
		}
		replayed, err := s.streams.Resume(streamID, after)
		if err != nil {
			return nil, err
		}
		return map[string]int{"replayed": replayed}, nil
	case "stream/close":
		params, err := decode[serviceParams](raw)
		if err != nil {
			return nil, err
		}
		streamID, err := required(params.Stream, "stream")
		if err != nil {
			return nil, err
		}
		s.streams.Close(streamID)
		return nil, nil
	case "initialize":
		return nil, rpc.Errorf(rpc.InvalidRequest, "the daemon sends initialize, it does not answer it")
	}
	return nil, rpc.Errorf(rpc.MethodNotFound, "unknown method %s", method)
}

func (s *Service) exposed(name *string) (ExposedService, error) {
	if name != nil {
		if service, ok := s.services[*name]; ok {
			return service, nil
		}
	}
	label := "undefined"
	if name != nil {
		label = *name
	}
	return ExposedService{}, rpc.Errorf(rpc.MethodNotFound, "this daemon does not serve %s", label)
}

func (s *Service) fsCall(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	params, err := decode[fsParams](raw)
	if err != nil {
		return nil, err
	}
	workspace, err := s.workspace(params.WorkspaceID)
	if err != nil {
		return nil, err
	}
	fs := workspace.fs
	if method == "fs/realRoot" {
		return fs.RealRoot(), nil
	}
	if method == "fs/rename" {
		from, err := required(params.From, "from")
		if err != nil {
			return nil, err
		}
		to, err := required(params.To, "to")
		if err != nil {
			return nil, err
		}
		return nil, fs.Rename(from, to)
	}
	path, err := required(params.Path, "path")
	if err != nil {
		return nil, err
	}
	switch method {
	case "fs/resolve":
		return fs.Resolve(path)
	case "fs/stat":
		stat, err := fs.Stat(path)
		if err != nil || stat == nil {
			return nil, err
		}
		return stat, nil
	case "fs/read":
		data, err := fs.ReadFile(path, params.Start, params.End)
		if err != nil {
			return nil, err
		}
		return rpc.EncodeBytes(data)
	case "fs/write":
		text, err := required(params.Data, "data")
		if err != nil {
			return nil, err
		}
		data, err := rpc.DecodeBytes(text)
		if err != nil {
			return nil, invalid("data must be base64")
		}
		mode := params.Mode
		if mode != "create" && mode != "append" {
			mode = "replace"
		}
		return nil, fs.WriteFile(ctx, path, data, mode)
	case "fs/list":
		return fs.List(path)
	case "fs/mkdir":
		return nil, fs.Mkdir(path)
	case "fs/remove":
		return nil, fs.Remove(path, params.Recursive)
	}
	return nil, rpc.Errorf(rpc.MethodNotFound, "unknown method %s", method)
}

// boundary turns argv into the argv to run, confined as the call asked
// (read-only when it asked nothing). It reports whether it is confined.
func (s *Service) boundary(workspace *served, sandbox json.RawMessage, argv []string, unsandboxed bool) ([]string, bool, error) {
	params, err := parseSandbox(sandbox)
	if err != nil {
		return nil, false, err
	}
	policy, err := resolvePolicy(params, workspace.realRoot)
	if err != nil {
		return nil, false, err
	}
	// An approved escalation runs as the user would; the approval was the gate.
	if policy.mode == "bypass" || unsandboxed {
		return argv, false, nil
	}
	confined, err := s.sandbox.Confine(policy, argv)
	if err != nil {
		return nil, false, err
	}
	return confined, true, nil
}

func (s *Service) run(ctx context.Context, id int64, method string, raw json.RawMessage, callID string) (any, error) {
	params, err := decode[processParams](raw)
	if err != nil {
		return nil, err
	}
	var argv []string
	label := "process"
	shell := method == "process/shell"
	if shell {
		command, err := required(params.Command, "command")
		if err != nil {
			return nil, err
		}
		argv = ShellCommandArgv(s.shell, command)
		label = "shell command"
	} else {
		if params.Argv == nil {
			return nil, invalid("argv must be a list of strings")
		}
		if argv, err = argvOf(params.Argv); err != nil {
			return nil, err
		}
		if len(argv) == 0 || argv[0] == "" {
			return nil, fmt.Errorf("process argv must name an executable")
		}
	}
	workspace, err := s.workspace(params.WorkspaceID)
	if err != nil {
		return nil, err
	}
	env, err := envOf(params.Env)
	if err != nil {
		return nil, err
	}
	runArgv, confined, err := s.boundary(workspace, params.Sandbox, argv, shell && params.Unsandboxed)
	if err != nil {
		return nil, err
	}
	if confined && shell {
		// The sandbox runs the shell as a plain process, as `sandboxedExecution` does.
		label = "process"
	}
	cwd, err := s.cwd(workspace, params.Cwd)
	if err != nil {
		return nil, err
	}
	request := runRequest{argv: runArgv, cwd: cwd, env: env, timeoutMs: 15_000, maxBuffer: 1024 * 1024, label: label}
	if params.TimeoutMs != nil {
		request.timeoutMs = *params.TimeoutMs
	}
	if params.MaxBuffer != nil {
		request.maxBuffer = *params.MaxBuffer
	}
	if params.Stream {
		streamID := callID
		if streamID == "" {
			streamID = strconv.FormatInt(id, 10)
		}
		request.onOutput = func(chunk []byte, stream string) {
			data, err := rpc.EncodeBytes(chunk)
			if err == nil {
				s.notify("process/output", map[string]string{"id": streamID, "stream": stream, "data": data})
			}
		}
	}
	result, err := runChild(ctx, request)
	if err != nil {
		return nil, err
	}
	if shell {
		return map[string]any{"exitCode": result.ExitCode, "stdout": result.Stdout, "stderr": result.Stderr}, nil
	}
	return result, nil
}

func (s *Service) start(raw json.RawMessage) (any, error) {
	params, err := decode[processParams](raw)
	if err != nil {
		return nil, err
	}
	workspace, err := s.workspace(params.WorkspaceID)
	if err != nil {
		return nil, err
	}
	var argv []string
	unsandboxed := false
	switch {
	case params.Command != nil:
		argv = ShellCommandArgv(s.shell, *params.Command)
		unsandboxed = params.Unsandboxed
	case params.Argv != nil:
		if argv, err = argvOf(params.Argv); err != nil {
			return nil, err
		}
		if len(argv) == 0 || argv[0] == "" {
			return nil, fmt.Errorf("process argv must name an executable")
		}
	default:
		return nil, invalid("process/start needs command or argv")
	}
	runArgv, confined, err := s.boundary(workspace, params.Sandbox, argv, unsandboxed)
	if err != nil {
		return nil, err
	}
	cwd, err := s.cwd(workspace, params.Cwd)
	if err != nil {
		return nil, err
	}
	env, err := envOf(params.Env)
	if err != nil {
		return nil, err
	}
	process := startBackground(runArgv, cwd, env)
	process.Sandboxed = confined
	handle := randomID()
	s.mu.Lock()
	s.background[handle] = &backgroundEntry{process: process, workspaceID: workspace.workspace.ID}
	s.mu.Unlock()
	go func() {
		last := ""
		push := func() {
			output := process.Output()
			if output == last {
				return
			}
			last = output
			s.notify("process/tail", map[string]string{"handle": handle, "output": output})
		}
		ticker := time.NewTicker(tailInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				push()
			case <-process.Done():
				push()
				s.notify("process/exit", map[string]any{"handle": handle, "exitCode": process.Code()})
				s.mu.Lock()
				delete(s.background, handle)
				s.mu.Unlock()
				return
			}
		}
	}()
	result := map[string]any{"handle": handle}
	if pid := process.PID(); pid != 0 {
		result["pid"] = pid
	}
	if confined {
		result["sandboxed"] = true
	}
	return result, nil
}
