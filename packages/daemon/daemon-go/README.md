# `@tnega/daemon-go` (`tnega-daemon`)

The tnega daemon in Go. It is the same daemon as `@tnega/daemon`
(`tnega daemon`): it dials a tnega server, announces its workspaces and serves
their files and commands over the daemon protocol
(`@tnega/daemon-protocol`, JSON-RPC 2.0 over WebSocket). The server cannot tell
the two apart: same handshake, same workspace and device ids, same methods,
same error names and codes.

Why Go: one static binary of about 6 MB per platform, no Node.js in the box
image, a start in milliseconds, and goroutines for many concurrent commands
and streams.

```sh
node packages/daemon/daemon-go/scripts/build.mjs          # bin/tnega-daemon for this machine
node packages/daemon/daemon-go/scripts/build.mjs --all    # linux / darwin / windows × amd64 / arm64
tnega-daemon --server wss://tnega.example.com/daemon --pair <code> --workspace ~/project
```

It takes the flags of `tnega daemon` (`--server`, `--token` or
`TNEGA_DAEMON_TOKEN`, `--pair`, `--workspace`, `--device-id`, `--pipes`,
`TNEGA_DAEMON_ALLOW_WS`), keeps the paired token in the same file
(`~/.tnega/daemon.token`), and refuses `ws://` to another host before it sends
the token.

## Choosing it

- **A person's machine**: `tnega daemon --go …` (or `TNEGA_DAEMON_IMPL=go`)
  hands over to `tnega-daemon` from `TNEGA_DAEMON_GO_BIN` or the PATH, with the
  same flags.
- **Boxes**: the server setting `TNEGA_BOX_DAEMON=go` makes the pool set
  `TNEGA_DAEMON_IMPL=go` in each box; the box start script
  (`deploy/e2b/template/start.sh`) then runs `tnega-daemon`, or falls back to
  `tnega daemon` when the template has none. `deploy/gvisor/build-rootfs.sh`
  installs it with `TNEGA_DAEMON_GO=<binary>`; `pnpm try:boxes template`
  builds it in when Go is installed.

## Ported and pending

| Area | State |
| --- | --- |
| Protocol: handshake, version N/N-1, heartbeat, `$/cancel`, size limits, error codes | ported |
| Reconnect with backoff; a refused handshake stops the daemon | ported |
| `callId` retries answered once (last 512 calls) | ported |
| `fs/*`: workspace fence (lexical, file identity, symlinked parents), atomic writes keeping permission bits, `create` never overwrites (`FS_EXISTS`), Node error codes | ported |
| `process/shell`, `process/run`: system shell, timeout, cancel, stdout cap, output notifications, process-group kill | ported |
| `process/start`, `process/kill`: background processes, output tail every 500 ms, exit, killed when the daemon stops | ported |
| `http/fetch`: public destinations only (unless allowed), redirects checked per hop, `HTTPS_PROXY` | ported (no `allowedHosts` setting yet, only the default list) |
| `service/call`, `stream/*`: numbered events, 512-event buffer, resume, 30 s grace | ported |
| `terminals` (PTY, scrollback replay, at most 12) | ported on Linux and macOS; not on Windows (needs ConPTY) |
| `pipes` (MCP servers in a box) | ported |
| Sandbox `bypass` (what boxes use: the box is the sandbox) | ported |
| Sandbox `read-only` / `workspace-write` on Linux (bwrap) and macOS (Seatbelt), network `off` | ported; fails closed (`SANDBOX_UNAVAILABLE`) when the mechanism does not start |
| Sandbox landlock, Windows (MXC, ACL), network `allowlist` (filtering proxy) | pending: refused with `SANDBOX_UNAVAILABLE`, never run unconfined |
| `--browser` (`browser` service), `--computer` (`computer` service) | pending: the flags are refused; use `tnega daemon` |

The fence and the atomic write are a Go port of `@tnega/fs-sandbox` and
`@tnega/fs-local`, the one place the repository keeps two copies of them,
because the daemon is another language. The contract tests below hold the two
to the same behaviour.

## Tests

Host layer (needs the Go toolchain; `pnpm test -- --host`):

- `test/contract-fs.e2e.test.ts` runs the whole `@tnega/tool-fs` suite with
  `ctx.fs` served by `tnega-daemon`;
- `test/contract-shell.e2e.test.ts` runs the builtin tool suite with every
  command going through it;
- `test/go-daemon.e2e.test.ts` checks the handshake, files, commands, sandbox
  refusal, HTTP, terminals, pipes and shutdown.

They run the binary with `--stdio` (one JSON message per line on stdin and
stdout), the same JSON the WebSocket carries. `go test ./...` covers the
stream hub and the fence. `pnpm try:v2 --go` runs it for real behind
`tnega daemon --go`, with an agent on DeepSeek.
