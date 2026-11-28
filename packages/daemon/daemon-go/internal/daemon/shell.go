package daemon

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf16"
)

// The system shell, as `@tnega/process-local` (shell.ts) picks and describes it.

// SystemShell is the interpreter the shell tool runs commands with.
type SystemShell struct {
	Kind  string
	Path  string
	Label string
}

func shellKind(path string) string {
	name := strings.ToLower(filepath.Base(strings.ReplaceAll(path, "\\", "/")))
	name = strings.TrimSuffix(name, ".exe")
	switch name {
	case "pwsh", "powershell", "cmd", "zsh", "fish", "bash":
		return name
	}
	return "sh"
}

func shellLabel(kind, path string) string {
	if kind == "bash" && (strings.Contains(strings.ToLower(path), "\\git\\") || strings.Contains(strings.ToLower(path), "/git/")) {
		return "Git Bash"
	}
	switch kind {
	case "pwsh":
		return "PowerShell 7"
	case "powershell":
		return "Windows PowerShell"
	case "cmd":
		return "cmd.exe"
	}
	return kind
}

func shellAt(path string) SystemShell {
	kind := shellKind(path)
	return SystemShell{Kind: kind, Path: path, Label: shellLabel(kind, path)}
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func onPath(name string) string {
	separator := ":"
	if runtime.GOOS == "windows" {
		separator = ";"
	}
	raw := os.Getenv("PATH")
	if raw == "" {
		raw = os.Getenv("Path")
	}
	for _, dir := range strings.Split(raw, separator) {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, name)
		if exists(candidate) {
			return candidate
		}
	}
	return ""
}

// ResolveSystemShell picks the user's shell: `TNEGA_SHELL` when it can be
// found; on Windows PowerShell 7, then Windows PowerShell, then cmd; elsewhere
// `$SHELL`, then /bin/sh.
func ResolveSystemShell() SystemShell {
	if preferred := strings.TrimSpace(os.Getenv("TNEGA_SHELL")); preferred != "" {
		if exists(preferred) {
			return shellAt(preferred)
		}
		named := preferred
		if runtime.GOOS == "windows" && !strings.HasSuffix(strings.ToLower(named), ".exe") {
			named += ".exe"
		}
		if !strings.ContainsAny(named, "/\\") {
			if found := onPath(named); found != "" {
				return shellAt(found)
			}
		}
	}
	if runtime.GOOS == "windows" {
		if pwsh := onPath("pwsh.exe"); pwsh != "" {
			return shellAt(pwsh)
		}
		root := os.Getenv("SystemRoot")
		if root == "" {
			root = `C:\Windows`
		}
		powershell := filepath.Join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		if exists(powershell) {
			return shellAt(powershell)
		}
		if comspec := os.Getenv("ComSpec"); comspec != "" {
			return shellAt(comspec)
		}
		return shellAt("cmd.exe")
	}
	if shell := os.Getenv("SHELL"); shell != "" && exists(shell) {
		return shellAt(shell)
	}
	return shellAt("/bin/sh")
}

// ShellCommandArgv runs command in shell as one argv element (PowerShell gets
// it as -EncodedCommand), so no second layer of quoting exists.
func ShellCommandArgv(shell SystemShell, command string) []string {
	switch shell.Kind {
	case "pwsh", "powershell":
		prelude := "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}; " +
			"$OutputEncoding=[System.Text.Encoding]::UTF8; try { $PSStyle.OutputRendering='PlainText' } catch {}; " +
			"$ProgressPreference='SilentlyContinue'; "
		script := prelude + command + "\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }"
		units := utf16.Encode([]rune(script))
		bytes := make([]byte, 0, len(units)*2)
		for _, unit := range units {
			bytes = append(bytes, byte(unit), byte(unit>>8))
		}
		return []string{shell.Path, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
			"-OutputFormat", "Text", "-EncodedCommand", base64.StdEncoding.EncodeToString(bytes)}
	case "cmd":
		return []string{shell.Path, "/d", "/s", "/c", command}
	}
	return []string{shell.Path, "-c", command}
}

// DescribeShell is the shell tool's sentence about this machine's shell syntax.
func DescribeShell(shell SystemShell) string {
	switch shell.Kind {
	case "pwsh", "powershell":
		return "Commands run in " + shell.Label + "; use PowerShell syntax (e.g. `Get-ChildItem`, `;` to chain, `$env:NAME`)."
	case "cmd":
		return "Commands run in " + shell.Label + "; use cmd syntax (`dir`, `&&`, `%NAME%`)."
	}
	extra := ""
	if shell.Label == "Git Bash" {
		extra = "; Windows paths can be written as /c/Users/..."
	}
	return "Commands run in " + shell.Label + " (POSIX syntax" + extra + ")."
}

// NodePlatform is `process.platform` for this machine.
func NodePlatform() string {
	switch runtime.GOOS {
	case "windows":
		return "win32"
	default:
		return runtime.GOOS
	}
}
