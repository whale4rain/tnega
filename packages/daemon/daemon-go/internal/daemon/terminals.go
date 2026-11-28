package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// The person's terminals in the announced workspaces (`ctx.terminals` over
// the protocol), as `@tnega/terminal-local` and the daemon's terminals.ts
// serve them: real PTYs, a bounded scrollback replayed on attach, at most 12.

const (
	scrollbackBytes = 256 * 1024
	maxTerminals    = 12
)

// TerminalInfo is `@tnega/terminal`'s TerminalInfo.
type TerminalInfo struct {
	ID        string    `json:"id"`
	Workspace string    `json:"workspace"`
	Title     string    `json:"title"`
	Shell     string    `json:"shell"`
	Cols      int       `json:"cols"`
	Rows      int       `json:"rows"`
	CreatedAt int64     `json:"createdAt"`
	Exited    *exitInfo `json:"exited,omitempty"`
}

type exitInfo struct {
	Code int `json:"code"`
}

// Pty is the part of a pseudo-terminal the manager uses.
type Pty interface {
	Read(buffer []byte) (int, error)
	Write(data []byte) (int, error)
	Resize(cols, rows int) error
	Kill()
	// Wait blocks until the shell exits and returns its exit code.
	Wait() int
}

// PtySpawn starts a shell on a new PTY.
type PtySpawn func(shell string, args []string, cols, rows int, cwd string, env []string) (Pty, error)

type terminalEntry struct {
	info       TerminalInfo
	pty        Pty
	scrollback []byte
	listeners  map[int]func(event map[string]any)
	nextID     int
}

// TerminalManager holds this daemon's terminals.
type TerminalManager struct {
	mu      sync.Mutex
	entries map[string]*terminalEntry
	next    int
	// starting counts terminals being spawned, so the limit holds while the lock is let go.
	starting int
	disposed bool
	spawn    PtySpawn
	shell    string
	args     []string
}

// NewTerminalManager uses the platform PTY unless spawn is given.
func NewTerminalManager(spawn PtySpawn) *TerminalManager {
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "/bin/bash"
	}
	if spawn == nil {
		spawn = platformPty
	}
	return &TerminalManager{entries: map[string]*terminalEntry{}, next: 1, spawn: spawn, shell: shell, args: []string{"-l"}}
}

func terminalError(message string, status int) error {
	return &rpc.Error{RPCCode: rpc.CallFailed, Message: message, Data: rpc.ErrorData{Name: "TerminalError", Status: &status}}
}

func clamp(value *float64, min, max, fallback int) int {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) {
		return fallback
	}
	rounded := int(math.Round(*value))
	if rounded < min {
		return min
	}
	if rounded > max {
		return max
	}
	return rounded
}

func (m *TerminalManager) List(workspace string) []TerminalInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []TerminalInfo{}
	for index := 1; index < m.next; index++ {
		entry := m.entries[strconv.Itoa(index)]
		if entry == nil {
			continue
		}
		if workspace == "" || entry.info.Workspace == filepath.Clean(workspace) {
			out = append(out, entry.info)
		}
	}
	return out
}

func (m *TerminalManager) Create(cwd string, cols, rows *float64) (TerminalInfo, error) {
	m.mu.Lock()
	if m.disposed {
		m.mu.Unlock()
		return TerminalInfo{}, terminalError("terminals are closed", 503)
	}
	if len(m.entries)+m.starting >= maxTerminals {
		m.mu.Unlock()
		return TerminalInfo{}, terminalError(fmt.Sprintf("at most %d terminals can be open", maxTerminals), 429)
	}
	m.starting++
	m.mu.Unlock()
	width := clamp(cols, 20, 500, 100)
	height := clamp(rows, 5, 200, 30)
	env := environ(map[string]string{"TERM": "xterm-256color", "COLORTERM": "truecolor"})
	pty, err := m.spawn(m.shell, m.args, width, height, cwd, env)
	m.mu.Lock()
	m.starting--
	if err != nil {
		m.mu.Unlock()
		return TerminalInfo{}, terminalError("terminal is unavailable on this host: "+err.Error(), 501)
	}
	if m.disposed {
		m.mu.Unlock()
		pty.Kill()
		return TerminalInfo{}, terminalError("terminals are closed", 503)
	}
	id := strconv.Itoa(m.next)
	m.next++
	entry := &terminalEntry{
		info: TerminalInfo{
			ID: id, Workspace: filepath.Clean(cwd), Title: strings.TrimSuffix(filepath.Base(m.shell), ".exe"),
			Shell: m.shell, Cols: width, Rows: height, CreatedAt: time.Now().UnixMilli(),
		},
		pty:       pty,
		listeners: map[int]func(event map[string]any){},
	}
	m.entries[id] = entry
	info := entry.info
	m.mu.Unlock()
	go m.pump(entry)
	return info, nil
}

// pump reads the PTY, keeps the scrollback and tells the listeners, then reports the exit.
func (m *TerminalManager) pump(entry *terminalEntry) {
	buffer := make([]byte, 32*1024)
	var pending []byte
	for {
		n, err := entry.pty.Read(buffer)
		if n > 0 {
			pending = append(pending, buffer[:n]...)
			// Hand on whole characters only; a split one waits for its rest.
			cut := len(pending)
			for back := 1; back <= 3 && back <= len(pending); back++ {
				if utf8.RuneStart(pending[len(pending)-back]) {
					if !utf8.FullRune(pending[len(pending)-back:]) {
						cut = len(pending) - back
					}
					break
				}
			}
			if cut > 0 {
				data := strings.ToValidUTF8(string(pending[:cut]), "�")
				pending = append([]byte(nil), pending[cut:]...)
				m.emit(entry, data)
			}
		}
		if err != nil {
			break
		}
	}
	if len(pending) > 0 {
		m.emit(entry, strings.ToValidUTF8(string(pending), "�"))
	}
	code := entry.pty.Wait()
	m.mu.Lock()
	entry.info.Exited = &exitInfo{Code: code}
	listeners := make([]func(map[string]any), 0, len(entry.listeners))
	for _, listener := range entry.listeners {
		listeners = append(listeners, listener)
	}
	m.mu.Unlock()
	for _, listener := range listeners {
		listener(map[string]any{"type": "exit", "code": code})
	}
}

func (m *TerminalManager) emit(entry *terminalEntry, data string) {
	m.mu.Lock()
	entry.scrollback = append(entry.scrollback, data...)
	if len(entry.scrollback) > scrollbackBytes {
		cut := len(entry.scrollback) - scrollbackBytes
		for cut < len(entry.scrollback) && !utf8.RuneStart(entry.scrollback[cut]) {
			cut++
		}
		entry.scrollback = append([]byte(nil), entry.scrollback[cut:]...)
	}
	listeners := make([]func(map[string]any), 0, len(entry.listeners))
	for _, listener := range entry.listeners {
		listeners = append(listeners, listener)
	}
	m.mu.Unlock()
	for _, listener := range listeners {
		listener(map[string]any{"type": "data", "data": data})
	}
}

func (m *TerminalManager) require(id string) (*terminalEntry, error) {
	entry := m.entries[id]
	if entry == nil {
		return nil, terminalError("terminal not found: "+id, 404)
	}
	return entry, nil
}

// Attach replays the scrollback, then streams; returns the unsubscribe.
func (m *TerminalManager) Attach(id string, listener func(map[string]any)) (func(), error) {
	m.mu.Lock()
	entry, err := m.require(id)
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	// The replay is sent under the lock so no live chunk can overtake it.
	if len(entry.scrollback) > 0 {
		listener(map[string]any{"type": "data", "data": string(entry.scrollback)})
	}
	if entry.info.Exited != nil {
		listener(map[string]any{"type": "exit", "code": entry.info.Exited.Code})
	}
	key := entry.nextID
	entry.nextID++
	entry.listeners[key] = listener
	m.mu.Unlock()
	return func() {
		m.mu.Lock()
		delete(entry.listeners, key)
		m.mu.Unlock()
	}, nil
}

func (m *TerminalManager) Write(id, data string) error {
	m.mu.Lock()
	entry, err := m.require(id)
	exited := entry != nil && entry.info.Exited != nil
	m.mu.Unlock()
	if err != nil {
		return err
	}
	if !exited {
		_, _ = entry.pty.Write([]byte(data))
	}
	return nil
}

func (m *TerminalManager) Resize(id string, cols, rows float64) error {
	m.mu.Lock()
	entry, err := m.require(id)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	entry.info.Cols = clamp(&cols, 20, 500, entry.info.Cols)
	entry.info.Rows = clamp(&rows, 5, 200, entry.info.Rows)
	exited := entry.info.Exited != nil
	width, height := entry.info.Cols, entry.info.Rows
	m.mu.Unlock()
	if !exited {
		_ = entry.pty.Resize(width, height)
	}
	return nil
}

func (m *TerminalManager) Close(id string) error {
	m.mu.Lock()
	entry, err := m.require(id)
	if err != nil {
		m.mu.Unlock()
		return err
	}
	delete(m.entries, id)
	entry.listeners = map[int]func(map[string]any){}
	exited := entry.info.Exited != nil
	m.mu.Unlock()
	if !exited {
		entry.pty.Kill()
	}
	return nil
}

// Dispose closes every terminal.
func (m *TerminalManager) Dispose() {
	m.mu.Lock()
	m.disposed = true
	ids := make([]string, 0, len(m.entries))
	for id := range m.entries {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	for _, id := range ids {
		_ = m.Close(id)
	}
}

func stringArg(args []json.RawMessage, index int, field string) (string, error) {
	if index >= len(args) {
		return "", invalid("%s must be a string", field)
	}
	var value string
	if json.Unmarshal(args[index], &value) != nil {
		return "", invalid("%s must be a string", field)
	}
	return value, nil
}

func numberArg(args []json.RawMessage, index int, field string) (float64, error) {
	if index >= len(args) {
		return 0, invalid("%s must be a number", field)
	}
	var value float64
	if json.Unmarshal(args[index], &value) != nil {
		return 0, invalid("%s must be a number", field)
	}
	return value, nil
}

func isNullArg(args []json.RawMessage, index int) bool {
	return index >= len(args) || string(args[index]) == "null"
}

// insideAny fences a path into one of the announced workspaces.
func insideAny(workspaces []rpc.Workspace, path string) (string, error) {
	for _, workspace := range workspaces {
		if resolved, err := resolveInside(workspace.Path, path); err == nil {
			return resolved, nil
		}
	}
	return "", &rpc.Error{RPCCode: rpc.WorkspaceDenied, Message: path + " is not inside a workspace this daemon serves", Data: rpc.ErrorData{Name: "WorkspaceDeniedError", Code: "WORKSPACE_DENIED"}}
}

func isDirectory(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// ExposeTerminals serves the manager: a terminal opens only in a folder
// inside an announced workspace; the id-based calls reach only its own terminals.
func ExposeTerminals(manager *TerminalManager, workspaces []rpc.Workspace) ExposedService {
	return ExposedService{
		Calls: map[string]CallFunc{
			"list": func(_ context.Context, args []json.RawMessage) (any, error) {
				if isNullArg(args, 0) {
					return manager.List(""), nil
				}
				workspace, err := stringArg(args, 0, "workspace")
				if err != nil {
					return nil, err
				}
				inside, err := insideAny(workspaces, workspace)
				if err != nil {
					return nil, err
				}
				return manager.List(inside), nil
			},
			"create": func(_ context.Context, args []json.RawMessage) (any, error) {
				workspace, err := stringArg(args, 0, "workspace")
				if err != nil {
					return nil, err
				}
				cwd, err := insideAny(workspaces, workspace)
				if err != nil {
					return nil, err
				}
				if !isDirectory(cwd) {
					return nil, invalid("%s is not a folder", workspace)
				}
				var size struct {
					Cols *float64 `json:"cols"`
					Rows *float64 `json:"rows"`
				}
				if len(args) > 1 {
					_ = json.Unmarshal(args[1], &size)
				}
				return manager.Create(cwd, size.Cols, size.Rows)
			},
			"write": func(_ context.Context, args []json.RawMessage) (any, error) {
				id, err := stringArg(args, 0, "id")
				if err != nil {
					return nil, err
				}
				data, err := stringArg(args, 1, "data")
				if err != nil {
					return nil, err
				}
				return nil, manager.Write(id, data)
			},
			"resize": func(_ context.Context, args []json.RawMessage) (any, error) {
				id, err := stringArg(args, 0, "id")
				if err != nil {
					return nil, err
				}
				cols, err := numberArg(args, 1, "cols")
				if err != nil {
					return nil, err
				}
				rows, err := numberArg(args, 2, "rows")
				if err != nil {
					return nil, err
				}
				return nil, manager.Resize(id, cols, rows)
			},
			"close": func(_ context.Context, args []json.RawMessage) (any, error) {
				id, err := stringArg(args, 0, "id")
				if err != nil {
					return nil, err
				}
				return nil, manager.Close(id)
			},
		},
		Streams: map[string]StreamFunc{
			"attach": func(args []json.RawMessage, emit func(any), _ func(string)) (func(), error) {
				id, err := stringArg(args, 0, "id")
				if err != nil {
					return nil, err
				}
				return manager.Attach(id, func(event map[string]any) { emit(event) })
			},
		},
	}
}
