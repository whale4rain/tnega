//go:build !windows

package daemon

import (
	"errors"
	"os"
	"os/exec"
	"sync"

	"github.com/creack/pty"
)

type unixPty struct {
	file     *os.File
	cmd      *exec.Cmd
	waitOnce sync.Once
	code     int
}

func platformPty(shell string, args []string, cols, rows int, cwd string, env []string) (Pty, error) {
	cmd := exec.Command(shell, args...)
	cmd.Dir = cwd
	cmd.Env = env
	file, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	if err != nil {
		return nil, err
	}
	return &unixPty{file: file, cmd: cmd}, nil
}

func (p *unixPty) Read(buffer []byte) (int, error) { return p.file.Read(buffer) }

func (p *unixPty) Write(data []byte) (int, error) { return p.file.Write(data) }

func (p *unixPty) Resize(cols, rows int) error {
	return pty.Setsize(p.file, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
}

func (p *unixPty) Kill() {
	if p.cmd.Process != nil {
		// The shell leads its own session: its whole group goes with it.
		killGroup(p.cmd.Process)
	}
	_ = p.file.Close()
}

func (p *unixPty) Wait() int {
	p.waitOnce.Do(func() {
		err := p.cmd.Wait()
		var exitErr *exec.ExitError
		switch {
		case err == nil:
			p.code = 0
		case errors.As(err, &exitErr):
			p.code = exitErr.ExitCode()
			if p.code < 0 {
				p.code = 1
			}
		default:
			p.code = 1
		}
		_ = p.file.Close()
	})
	return p.code
}

// TerminalsSupported reports whether this platform can serve terminals.
const TerminalsSupported = true
