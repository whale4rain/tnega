package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// The command sandbox, as `@tnega/sandbox-local` builds it for bwrap (Linux)
// and Seatbelt (macOS). It limits file writes, and the command's network when
// asked; with no mechanism that can enforce the policy it refuses
// (`SANDBOX_UNAVAILABLE`) and never runs the command unconfined.
//
// Not ported yet (each fails closed): landlock, the Windows runners, and the
// filtering proxy behind `network.mode: "allowlist"`.

// SandboxParams is the sandbox the runtime decided for one command.
type SandboxParams struct {
	Mode      string          `json:"mode"`
	SessionID string          `json:"sessionId,omitempty"`
	Network   json.RawMessage `json:"network,omitempty"`
}

type networkRequest struct {
	Mode           *string  `json:"mode"`
	AllowedDomains []string `json:"allowedDomains"`
	DeniedDomains  []string `json:"deniedDomains"`
}

// sandboxPolicy is a resolved policy for one command.
type sandboxPolicy struct {
	mode          string // read-only | workspace-write | bypass
	workspaceRoot string
	network       string // open | allowlist | off
}

func parseSandbox(raw json.RawMessage) (*SandboxParams, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var params SandboxParams
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, invalid("sandbox.mode must be read-only, workspace-write or bypass")
	}
	switch params.Mode {
	case "read-only", "workspace-write", "bypass":
	default:
		return nil, invalid("sandbox.mode must be read-only, workspace-write or bypass")
	}
	return &params, nil
}

func resolvePolicy(params *SandboxParams, workspaceRoot string) (sandboxPolicy, error) {
	policy := sandboxPolicy{mode: "read-only", workspaceRoot: workspaceRoot, network: "open"}
	if params == nil {
		return policy, nil
	}
	policy.mode = params.Mode
	if len(params.Network) > 0 && string(params.Network) != "null" {
		var request networkRequest
		if err := json.Unmarshal(params.Network, &request); err != nil {
			return policy, rpc.Failure("SandboxError", "SANDBOX_INVALID_POLICY", "sandbox network must be an object")
		}
		if request.Mode != nil {
			switch *request.Mode {
			case "open", "allowlist", "off":
				policy.network = *request.Mode
			default:
				return policy, rpc.Failure("SandboxError", "SANDBOX_INVALID_POLICY", fmt.Sprintf("unknown sandbox network mode: %q", *request.Mode))
			}
		}
	}
	return policy, nil
}

func sandboxUnavailable(mode, detail string) error {
	message := fmt.Sprintf("sandbox mode %q is requested but no sandbox backend is usable on this host; "+
		"refusing to run the command unconfined. Install bubblewrap or run a "+
		"Landlock-enforcing kernel (Linux), ensure sandbox-exec is usable (macOS), or ensure "+
		"MXC (wxc-exec.exe) or the ACL restricted-token runner can start (Windows) — otherwise run with bypass.", mode)
	if detail != "" {
		message += " Runner failure: " + detail
	}
	return rpc.Failure("SandboxUnavailableError", "SANDBOX_UNAVAILABLE", message)
}

// Sandbox wraps argv for a confined run, probing the mechanism once.
type Sandbox struct {
	mu     sync.Mutex
	probes map[string]string // probe key -> "" (usable) or the failure
}

// NewSandbox makes a sandbox for this machine.
func NewSandbox() *Sandbox { return &Sandbox{probes: map[string]string{}} }

// Mechanisms lists what this machine can enforce, for diagnostics.
func (s *Sandbox) runner() string {
	switch runtime.GOOS {
	case "linux":
		return "bwrap"
	case "darwin":
		return "seatbelt"
	}
	return ""
}

func bwrapPath() string {
	if path := os.Getenv("TNEGA_BWRAP"); path != "" {
		return path
	}
	return "bwrap"
}

func bwrapProfile(policy sandboxPolicy) []string {
	args := []string{"--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent"}
	if policy.mode == "workspace-write" {
		args = append(args, "--tmpfs", "/tmp", "--bind", policy.workspaceRoot, policy.workspaceRoot)
	}
	if policy.network == "off" {
		args = append(args, "--unshare-net")
	}
	return args
}

func sbplString(value string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(value, `\`, `\\`), `"`, `\"`) + `"`
}

func writableRoots(policy sandboxPolicy) []string {
	if policy.mode != "workspace-write" {
		return nil
	}
	seen := map[string]bool{}
	var roots []string
	for _, root := range []string{policy.workspaceRoot, "/tmp", os.TempDir()} {
		if real, err := realpath(root); err == nil {
			root = real
		}
		if !seen[root] {
			seen[root] = true
			roots = append(roots, root)
		}
	}
	return roots
}

func seatbeltProfile(policy sandboxPolicy) []string {
	forms := []string{"(version 1)", "(allow default)", "(deny file-write*)", "(allow file-write* (literal " + sbplString("/dev/null") + "))"}
	if roots := writableRoots(policy); len(roots) > 0 {
		subpaths := make([]string, 0, len(roots))
		for _, root := range roots {
			subpaths = append(subpaths, "(subpath "+sbplString(root)+")")
		}
		forms = append(forms, "(allow file-write* "+strings.Join(subpaths, " ")+")")
	}
	if policy.network == "off" {
		forms = append(forms, "(deny network*)")
	}
	return []string{"-p", strings.Join(forms, " ")}
}

func (s *Sandbox) probe(key string, argv []string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if failure, done := s.probes[key]; done {
		return failure
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	output, err := exec.CommandContext(ctx, argv[0], argv[1:]...).CombinedOutput()
	failure := ""
	if err != nil {
		failure = strings.TrimSpace(string(output))
		if failure == "" {
			failure = err.Error()
		}
	}
	s.probes[key] = failure
	return failure
}

// Confine returns the argv that runs argv under policy, or SANDBOX_UNAVAILABLE.
func (s *Sandbox) Confine(policy sandboxPolicy, argv []string) ([]string, error) {
	if len(argv) == 0 || argv[0] == "" {
		return nil, rpc.Failure("SandboxError", "SANDBOX_INVALID_ARGV", "argv must name an executable")
	}
	if !filepath.IsAbs(policy.workspaceRoot) {
		return nil, rpc.Failure("SandboxError", "SANDBOX_INVALID_POLICY", "workspaceRoot must be absolute")
	}
	if policy.network == "allowlist" {
		return nil, sandboxUnavailable(policy.mode, "the Go daemon has no network filtering proxy yet (network allowlist)")
	}
	switch s.runner() {
	case "bwrap":
		probePolicy := sandboxPolicy{mode: "read-only", workspaceRoot: policy.workspaceRoot, network: policy.network}
		probe := append(append([]string{bwrapPath()}, bwrapProfile(probePolicy)...), "--", "true")
		if failure := s.probe("bwrap:"+policy.network, probe); failure != "" {
			return nil, sandboxUnavailable(policy.mode, "bwrap: "+failure)
		}
		return append(append(append([]string{bwrapPath()}, bwrapProfile(policy)...), "--"), argv...), nil
	case "seatbelt":
		probePolicy := sandboxPolicy{mode: "read-only", workspaceRoot: policy.workspaceRoot, network: policy.network}
		probe := append(append([]string{"sandbox-exec"}, seatbeltProfile(probePolicy)...), "--", "true")
		if failure := s.probe("seatbelt:"+policy.network, probe); failure != "" {
			return nil, sandboxUnavailable(policy.mode, "seatbelt: "+failure)
		}
		return append(append(append([]string{"sandbox-exec"}, seatbeltProfile(policy)...), "--"), argv...), nil
	}
	return nil, sandboxUnavailable(policy.mode, fmt.Sprintf("the Go daemon has no sandbox mechanism for platform %q yet", NodePlatform()))
}
