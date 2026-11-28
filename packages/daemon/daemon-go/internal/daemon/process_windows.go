//go:build windows

package daemon

import (
	"os"
	"os/exec"
	"strconv"
	"syscall"
)

func setProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}

func killTree(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	killGroup(cmd.Process)
}

// killGroup asks taskkill for the whole tree; Windows has no process groups to signal.
func killGroup(process *os.Process) {
	if process == nil {
		return
	}
	killer := exec.Command("taskkill", "/pid", strconv.Itoa(process.Pid), "/t", "/f")
	killer.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	_ = killer.Run()
	_ = process.Kill()
}

func signalName(*os.ProcessState) string { return "" }
