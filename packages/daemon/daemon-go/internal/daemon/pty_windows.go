//go:build windows

package daemon

import "errors"

// Windows terminals need ConPTY; the Go daemon does not serve terminals there yet.
func platformPty(string, []string, int, int, string, []string) (Pty, error) {
	return nil, errors.New("the Go daemon has no terminals on Windows yet")
}

// TerminalsSupported reports whether this platform can serve terminals.
const TerminalsSupported = false
