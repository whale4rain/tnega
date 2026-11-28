// Command tnega-daemon is the tnega daemon in Go: it serves this machine's
// workspace files and commands to a tnega server over the daemon protocol.
// It takes the flags of `tnega daemon` (packages/cli/src/daemon-command.ts).
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/daemon"
	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// version is set at build time with -ldflags "-X main.version=…".
var version = "dev"

const (
	tokenEnv   = "TNEGA_DAEMON_TOKEN"
	allowWSEnv = "TNEGA_DAEMON_ALLOW_WS"
)

type args struct {
	server     string
	token      string
	pair       string
	allowPlain bool
	workspaces []string
	deviceID   string
	pipes      bool
	stdio      bool
}

const usage = `usage: tnega-daemon --server <url> [options]

Serve this machine's files and commands to a tnega server (the Go build of
tnega daemon).

  --server <url>       wss://host/daemon (ws:// only to localhost)
  --token <token>      device token (or TNEGA_DAEMON_TOKEN, or the saved token file)
  --pair <code>        trade a code from tnega server pair --daemon for a token
  --workspace <path>   a folder to serve (repeatable; default: the current folder)
  --device-id <id>     the device id to announce
  --pipes              serve stdio processes with no sandbox (only in a box)
  --stdio              one connection on stdin and stdout instead of --server (tests)
  --version            print the version

Not in the Go build yet: --browser, --computer (use tnega daemon).
`

type cliError struct{ message string }

func (e *cliError) Error() string { return e.message }

func parseArgs(argv []string) (*args, error) {
	parsed := &args{token: os.Getenv(tokenEnv)}
	for index := 0; index < len(argv); index++ {
		arg := argv[index]
		flag, inline, hasInline := arg, "", false
		if strings.HasPrefix(arg, "--") && strings.Contains(arg, "=") {
			flag, inline, _ = strings.Cut(arg, "=")
			hasInline = true
		}
		value := func() (string, error) {
			if hasInline {
				if inline == "" {
					return "", &cliError{flag + " needs a value"}
				}
				return inline, nil
			}
			index++
			if index >= len(argv) || argv[index] == "" {
				return "", &cliError{flag + " needs a value"}
			}
			return argv[index], nil
		}
		noValue := func() error {
			if hasInline {
				return &cliError{flag + " takes no value"}
			}
			return nil
		}
		var err error
		switch flag {
		case "--server":
			parsed.server, err = value()
		case "--token":
			parsed.token, err = value()
		case "--pair":
			parsed.pair, err = value()
		case "--device-id":
			parsed.deviceID, err = value()
		case "--workspace":
			var path string
			if path, err = value(); err == nil {
				path, _ = filepath.Abs(path)
				parsed.workspaces = append(parsed.workspaces, path)
			}
		case "--pipes":
			err = noValue()
			parsed.pipes = true
		case "--stdio":
			err = noValue()
			parsed.stdio = true
		case "--browser", "--computer":
			err = &cliError{flag + " is not in the Go daemon yet; run tnega daemon for it"}
		default:
			err = &cliError{"unknown option for tnega daemon: " + arg}
		}
		if err != nil {
			return nil, err
		}
	}
	if parsed.server == "" && !parsed.stdio {
		return nil, &cliError{"tnega daemon needs --server <url>"}
	}
	if parsed.pair != "" && parsed.token != "" {
		return nil, &cliError{"--pair or a token, not both"}
	}
	if os.Getenv(allowWSEnv) == "1" {
		parsed.allowPlain = true
	}
	if len(parsed.workspaces) == 0 {
		cwd, _ := os.Getwd()
		parsed.workspaces = []string{cwd}
	}
	return parsed, nil
}

func tokenFile() string {
	home := os.Getenv("TNEGA_HOME")
	if home == "" {
		user, _ := os.UserHomeDir()
		home = filepath.Join(user, ".tnega")
	}
	return filepath.Join(home, "daemon.token")
}

func httpOrigin(server *url.URL) string {
	scheme := "http"
	if server.Scheme == "wss" {
		scheme = "https"
	}
	return scheme + "://" + server.Host
}

func redeemPairing(server *url.URL, code, device string) (string, error) {
	body, _ := json.Marshal(map[string]string{"code": code, "purpose": "daemon", "device": device})
	request, err := http.NewRequest(http.MethodPost, httpOrigin(server)+"/api/auth/pair", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	request.Header.Set("content-type", "application/json")
	request.Header.Set("x-tnega-client", "1")
	response, err := (&http.Client{Timeout: 30 * time.Second}).Do(request)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	var record map[string]any
	_ = json.Unmarshal(raw, &record)
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		message := fmt.Sprintf("HTTP %d", response.StatusCode)
		if text, ok := record["error"].(string); ok {
			message = text
		}
		return "", &cliError{"the server refused the pairing code: " + message}
	}
	token, ok := record["token"].(string)
	if !ok {
		return "", &cliError{"the server answered the pairing without a token"}
	}
	return token, nil
}

func daemonToken(parsed *args, server *url.URL) (string, error) {
	if parsed.token != "" {
		return parsed.token, nil
	}
	file := tokenFile()
	if parsed.pair != "" {
		host, _ := os.Hostname()
		token, err := redeemPairing(server, parsed.pair, host)
		if err != nil {
			return "", err
		}
		if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
			return "", err
		}
		if err := os.WriteFile(file, []byte(token+"\n"), 0o600); err != nil {
			return "", err
		}
		fmt.Fprintf(os.Stderr, "tnega daemon: paired; the token is saved in %s\n", file)
		return token, nil
	}
	if saved, err := os.ReadFile(file); err == nil && strings.TrimSpace(string(saved)) != "" {
		return strings.TrimSpace(string(saved)), nil
	}
	return "", &cliError{"tnega daemon needs --pair <code>, --token <token> or " + tokenEnv}
}

func run(argv []string) int {
	for _, arg := range argv {
		switch arg {
		case "--help", "-h":
			fmt.Print(usage)
			return 0
		case "--version":
			fmt.Println(version)
			return 0
		}
	}
	parsed, err := parseArgs(argv)
	if err != nil {
		fmt.Fprintf(os.Stderr, "tnega daemon: %s\n", err)
		return 2
	}
	// Commands the daemon runs inherit its environment; the token is not theirs.
	os.Unsetenv(tokenEnv)
	os.Unsetenv(allowWSEnv)

	var connect func(context.Context) (rpc.Transport, error)
	if parsed.stdio {
		// One connection on stdin and stdout, for tests and for a runtime that spawns the daemon itself.
		used := false
		connect = func(context.Context) (rpc.Transport, error) {
			if used {
				return nil, errors.New("stdin is closed")
			}
			used = true
			return rpc.StreamTransport(os.Stdin, os.Stdout, func() { _ = os.Stdin.Close() }), nil
		}
	} else {
		// A refused address is a mistake to report, not a connection to retry.
		serverURL, err := rpc.CheckServerURL(parsed.server, parsed.allowPlain)
		if err != nil {
			fmt.Fprintf(os.Stderr, "tnega daemon: %s\n", err)
			return 2
		}
		token, err := daemonToken(parsed, serverURL)
		if err != nil {
			fmt.Fprintf(os.Stderr, "tnega daemon: %s\n", err)
			return 2
		}
		connect = func(ctx context.Context) (rpc.Transport, error) {
			return rpc.DialWebSocket(ctx, parsed.server, token, parsed.allowPlain, 15*time.Second)
		}
	}

	interrupted := false
	d := daemon.Start(daemon.Options{
		Connect:     connect,
		Workspaces:  parsed.workspaces,
		DeviceID:    parsed.deviceID,
		Pipes:       parsed.pipes,
		NoReconnect: parsed.stdio,
		OnState: func(state, detail string) {
			if detail != "" {
				fmt.Fprintf(os.Stderr, "tnega daemon: %s (%s)\n", state, detail)
			} else {
				fmt.Fprintf(os.Stderr, "tnega daemon: %s\n", state)
			}
		},
	})
	for _, workspace := range d.Workspaces {
		fmt.Fprintf(os.Stderr, "tnega daemon: serving %s as %s\n", workspace.Path, workspace.ID)
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	select {
	case <-signals:
		interrupted = true
		d.Close()
	case <-d.Stopped():
	}
	if interrupted {
		return 0
	}
	return 1
}

func main() {
	os.Exit(run(os.Args[1:]))
}
