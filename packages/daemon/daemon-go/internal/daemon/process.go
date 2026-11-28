package daemon

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Commands on this machine, as `@tnega/process-local` runs them: a process
// group per command so a kill takes its children, a timeout, a stdout byte
// cap, and output chunks reported as they come.

// BackgroundOutputLimit is how much of a background process's output is kept.
const BackgroundOutputLimit = 64 * 1024

const killSettle = time.Second

type outputListener func(chunk []byte, stream string)

type runRequest struct {
	argv      []string
	cwd       string
	env       map[string]string
	timeoutMs int64
	maxBuffer int
	label     string
	onOutput  outputListener
}

// RunResult is `ProcessCallResult`.
type RunResult struct {
	ExitCode        int    `json:"exitCode"`
	Stdout          string `json:"stdout"`
	Stderr          string `json:"stderr"`
	StdoutTruncated bool   `json:"stdoutTruncated,omitempty"`
}

type byteCapture struct {
	mu        sync.Mutex
	limit     int
	data      []byte
	truncated bool
	stream    string
	report    outputListener
}

func (c *byteCapture) Write(chunk []byte) (int, error) {
	c.mu.Lock()
	room := c.limit - len(c.data)
	if len(chunk) > room {
		c.truncated = true
	}
	if room > 0 {
		kept := chunk
		if len(kept) > room {
			kept = kept[:room]
		}
		c.data = append(c.data, kept...)
	}
	c.mu.Unlock()
	if c.report != nil {
		copied := append([]byte(nil), chunk...)
		func() {
			defer func() { _ = recover() }()
			c.report(copied, c.stream)
		}()
	}
	return len(chunk), nil
}

func (c *byteCapture) text() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return decodeOutput(c.data)
}

// decodeOutput is UTF-8; a capped capture may end inside a character.
func decodeOutput(data []byte) string {
	for trim := 0; trim <= 3 && trim <= len(data); trim++ {
		if utf8.Valid(data[:len(data)-trim]) {
			return string(data[:len(data)-trim])
		}
	}
	return strings.ToValidUTF8(string(data), "�")
}

func environ(extra map[string]string) []string {
	if len(extra) == 0 {
		return os.Environ()
	}
	merged := map[string]string{}
	order := []string{}
	for _, pair := range os.Environ() {
		key, value, _ := strings.Cut(pair, "=")
		if _, seen := merged[key]; !seen {
			order = append(order, key)
		}
		merged[key] = value
	}
	for key, value := range extra {
		if _, seen := merged[key]; !seen {
			order = append(order, key)
		}
		merged[key] = value
	}
	out := make([]string, 0, len(order))
	for _, key := range order {
		out = append(out, key+"="+merged[key])
	}
	return out
}

func command(argv []string, cwd string, env map[string]string) *exec.Cmd {
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = cwd
	cmd.Env = environ(env)
	setProcessGroup(cmd)
	return cmd
}

// spawnError is the message Node's spawn gives for a program or folder that is not there.
func spawnError(argv0 string, err error) string {
	if errors.Is(err, exec.ErrNotFound) || errors.Is(err, fs.ErrNotExist) {
		return fmt.Sprintf("spawn %s ENOENT", argv0)
	}
	if errors.Is(err, fs.ErrPermission) {
		return fmt.Sprintf("spawn %s EACCES", argv0)
	}
	return err.Error()
}

// runChild drives one process to completion. An error means the run was cut
// short (timeout or cancellation); anything the child did is a result.
func runChild(ctx context.Context, request runRequest) (RunResult, error) {
	stdout := &byteCapture{limit: request.maxBuffer, stream: "stdout", report: request.onOutput}
	stderr := &byteCapture{limit: request.maxBuffer, stream: "stderr", report: request.onOutput}
	cmd := command(request.argv, request.cwd, request.env)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return RunResult{ExitCode: 1, Stdout: "", Stderr: spawnError(request.argv[0], err)}, nil
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	var timeout <-chan time.Time
	if request.timeoutMs > 0 {
		timer := time.NewTimer(time.Duration(request.timeoutMs) * time.Millisecond)
		defer timer.Stop()
		timeout = timer.C
	}
	cutShort := func(message string) (RunResult, error) {
		killed := make(chan struct{})
		go func() { killTree(cmd); close(killed) }()
		select {
		case <-killed:
		case <-time.After(killSettle):
		}
		return RunResult{}, errors.New(message)
	}
	select {
	case err := <-done:
		result := RunResult{Stdout: stdout.text(), Stderr: stderr.text(), StdoutTruncated: stdout.truncated}
		result.ExitCode = 0
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				if signal := signalName(exitErr.ProcessState); signal != "" {
					result.ExitCode = 1
					result.Stderr = "killed by " + signal
				} else {
					result.ExitCode = exitErr.ExitCode()
				}
			} else {
				result.ExitCode = 1
				result.Stderr = err.Error()
			}
		}
		return result, nil
	case <-ctx.Done():
		return cutShort(request.label + " cancelled")
	case <-timeout:
		return cutShort(fmt.Sprintf("%s timed out after %dms", request.label, request.timeoutMs))
	}
}

// Background is a process started to run on after the call that started it.
type Background struct {
	cmd       *exec.Cmd
	mu        sync.Mutex
	output    []byte
	exitCode  *int
	exited    chan struct{}
	Sandboxed bool
}

func (b *Background) Write(chunk []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.output = append(b.output, chunk...)
	if len(b.output) > BackgroundOutputLimit {
		cut := len(b.output) - BackgroundOutputLimit
		for cut < len(b.output) && !utf8.RuneStart(b.output[cut]) {
			cut++
		}
		b.output = append([]byte(nil), b.output[cut:]...)
	}
	return len(chunk), nil
}

// Output is the latest tail of combined output.
func (b *Background) Output() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return strings.ToValidUTF8(string(b.output), "�")
}

// ExitCode is nil until the process ends; a process killed by a signal ends with nil inside.
func (b *Background) Done() <-chan struct{} { return b.exited }

// Code is the exit code once the process ended (-1 for none).
func (b *Background) Code() *int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.exitCode
}

// PID is the process id.
func (b *Background) PID() int {
	if b.cmd.Process == nil {
		return 0
	}
	return b.cmd.Process.Pid
}

// Kill ends the process tree and waits briefly for it.
func (b *Background) Kill() {
	select {
	case <-b.exited:
		return
	default:
	}
	killTree(b.cmd)
	select {
	case <-b.exited:
	case <-time.After(2 * time.Second):
	}
}

func startBackground(argv []string, cwd string, env map[string]string) *Background {
	background := &Background{exited: make(chan struct{})}
	cmd := command(argv, cwd, env)
	cmd.Stdout = background
	cmd.Stderr = background
	background.cmd = cmd
	if err := cmd.Start(); err != nil {
		_, _ = background.Write([]byte("\n" + spawnError(argv[0], err)))
		one := 1
		background.exitCode = &one
		close(background.exited)
		return background
	}
	go func() {
		err := cmd.Wait()
		background.mu.Lock()
		var exitErr *exec.ExitError
		switch {
		case err == nil:
			zero := 0
			background.exitCode = &zero
		case errors.As(err, &exitErr) && signalName(exitErr.ProcessState) == "":
			code := exitErr.ExitCode()
			background.exitCode = &code
		default:
			background.exitCode = nil
		}
		background.mu.Unlock()
		close(background.exited)
	}()
	return background
}
