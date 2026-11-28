package daemon

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"syscall"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// errnoCodes are the Node error codes a caller handles, by the errno Go reports.
var errnoCodes = []struct {
	errno   syscall.Errno
	code    string
	message string
}{
	{syscall.ENOENT, "ENOENT", "no such file or directory"},
	{syscall.ENOTDIR, "ENOTDIR", "not a directory"},
	{syscall.EEXIST, "EEXIST", "file already exists"},
	{syscall.EISDIR, "EISDIR", "illegal operation on a directory"},
	{syscall.EACCES, "EACCES", "permission denied"},
	{syscall.EPERM, "EPERM", "operation not permitted"},
	{syscall.ENOTEMPTY, "ENOTEMPTY", "directory not empty"},
	{syscall.EXDEV, "EXDEV", "cross-device link not permitted"},
	{syscall.EBUSY, "EBUSY", "resource busy or locked"},
	{syscall.ELOOP, "ELOOP", "too many symbolic links encountered"},
	{syscall.ENAMETOOLONG, "ENAMETOOLONG", "name too long"},
	{syscall.ENOSPC, "ENOSPC", "no space left on device"},
	{syscall.EROFS, "EROFS", "read-only file system"},
	{syscall.EMFILE, "EMFILE", "too many open files"},
	{syscall.EINVAL, "EINVAL", "invalid argument"},
}

// systemError turns a Go file error into what Node would have thrown: name
// `Error`, the errno's string code, and a message like
// `ENOENT: no such file or directory, open '/x'`.
func systemError(err error, syscallName, path string) error {
	if err == nil {
		return nil
	}
	var rpcErr *rpc.Error
	if errors.As(err, &rpcErr) {
		return err
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		for _, known := range errnoCodes {
			if errno == known.errno {
				return rpc.Failure("Error", known.code, fmt.Sprintf("%s: %s, %s '%s'", known.code, known.message, syscallName, path))
			}
		}
	}
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return rpc.Failure("Error", "ENOENT", fmt.Sprintf("ENOENT: no such file or directory, %s '%s'", syscallName, path))
	case errors.Is(err, fs.ErrExist):
		return rpc.Failure("Error", "EEXIST", fmt.Sprintf("EEXIST: file already exists, %s '%s'", syscallName, path))
	case errors.Is(err, fs.ErrPermission):
		return rpc.Failure("Error", "EACCES", fmt.Sprintf("EACCES: permission denied, %s '%s'", syscallName, path))
	}
	return rpc.Failure("Error", "", err.Error())
}

// isMissing is Node's ENOENT / ENOTDIR.
func isMissing(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		return true
	}
	var rpcErr *rpc.Error
	return errors.As(err, &rpcErr) && (rpcErr.Data.Code == "ENOENT" || rpcErr.Data.Code == "ENOTDIR")
}

func errnoIs(err error, target syscall.Errno) bool {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno == target
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		return errors.Is(linkErr.Err, target)
	}
	return false
}

func pathSandboxError(code, message string) error {
	return rpc.Failure("PathSandboxError", code, message)
}

func fsError(code, message string) error {
	return rpc.Failure("FsError", code, message)
}

func invalid(format string, args ...any) error {
	return rpc.Errorf(rpc.InvalidParams, format, args...)
}
