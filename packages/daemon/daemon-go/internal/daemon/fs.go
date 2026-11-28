package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

// The workspace fence and the file calls, as `@tnega/fs-sandbox`
// (resolveInside, isPathUnder) and `@tnega/fs-local` (LocalWorkspaceFs,
// writeFileAtomic, canonicalPath) define them.

const maxLinkHops = 40

func caseSensitivePaths() bool { return runtime.GOOS != "windows" }

func isLexicallyUnder(path, root string) bool {
	target, base := path, root
	if !caseSensitivePaths() {
		target, base = strings.ToLower(path), strings.ToLower(root)
	}
	if target == base {
		return true
	}
	prefix := base
	if !strings.HasSuffix(prefix, string(filepath.Separator)) {
		prefix += string(filepath.Separator)
	}
	return strings.HasPrefix(target, prefix)
}

// isPathUnder: lexical first, then file identity (dev + ino), so another
// spelling of the same directory still counts as inside. A root that cannot
// be read means not inside (fail closed).
func isPathUnder(path, root string) bool {
	if isLexicallyUnder(path, root) {
		return true
	}
	rootInfo, err := os.Stat(root)
	if err != nil {
		return false
	}
	current := path
	for {
		if info, err := os.Stat(current); err == nil && os.SameFile(info, rootInfo) {
			return true
		}
		parent := filepath.Dir(current)
		if parent == current {
			return false
		}
		current = parent
	}
}

func realpath(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	return filepath.Abs(resolved)
}

func resolvePath(base, input string) string {
	if filepath.IsAbs(input) {
		return filepath.Clean(input)
	}
	return filepath.Join(base, input)
}

// resolveInside makes a possibly relative input an absolute path inside the
// workspace: the lexical target, checked by spelling and then by following
// the deepest existing ancestor, so a symlinked parent cannot lead out.
func resolveInside(cwd, input string) (string, error) {
	if strings.TrimSpace(input) == "" {
		return "", pathSandboxError("FS_PATH_INVALID", "path must be a non-empty string")
	}
	root, err := realpath(cwd)
	if err != nil {
		return "", pathSandboxError("FS_PATH_INVALID", "workspace directory is not accessible: "+cwd)
	}
	target := resolvePath(cwd, input)
	if !isPathUnder(target, root) {
		return "", pathSandboxError("FS_PATH_ESCAPES_WORKSPACE", "path escapes the workspace: "+input)
	}
	current := target
	for {
		real, err := realpath(current)
		if err == nil {
			if !isPathUnder(real, root) {
				return "", pathSandboxError("FS_PATH_ESCAPES_WORKSPACE", "path escapes the workspace through a symlink: "+input)
			}
			return target, nil
		}
		if !isMissing(err) {
			return "", systemError(err, "realpath", current)
		}
		parent := filepath.Dir(current)
		if parent == current {
			return "", pathSandboxError("FS_PATH_ESCAPES_WORKSPACE", "path escapes the workspace: "+input)
		}
		current = parent
	}
}

// canonicalPath follows every symlink, also for a path that does not exist
// yet or a link whose target is missing.
func canonicalPath(target string, hops int) (string, error) {
	real, err := realpath(target)
	if err == nil {
		return real, nil
	}
	if !isMissing(err) {
		return "", systemError(err, "realpath", target)
	}
	if info, lerr := os.Lstat(target); lerr == nil && info.Mode()&fs.ModeSymlink != 0 {
		if hops >= maxLinkHops {
			return "", fmt.Errorf("too many symbolic links: %s", target)
		}
		to, rerr := os.Readlink(target)
		if rerr != nil {
			return "", systemError(rerr, "readlink", target)
		}
		return canonicalPath(resolvePath(filepath.Dir(target), to), hops+1)
	}
	parent := filepath.Dir(target)
	if parent == target {
		return target, nil
	}
	resolvedParent, err := canonicalPath(parent, hops)
	if err != nil {
		return "", err
	}
	return filepath.Join(resolvedParent, filepath.Base(target)), nil
}

// FsStat is `FsStatResult`.
type FsStat struct {
	Kind    string  `json:"kind"`
	Size    int64   `json:"size"`
	MtimeMs float64 `json:"mtimeMs"`
	Mode    uint32  `json:"mode"`
}

// FsEntry is one directory entry.
type FsEntry struct {
	Name string `json:"name"`
	Kind string `json:"kind"`
}

func kindOf(mode fs.FileMode) string {
	switch {
	case mode.IsRegular():
		return "file"
	case mode.IsDir():
		return "dir"
	case mode&fs.ModeSymlink != 0:
		return "symlink"
	default:
		return "other"
	}
}

// posixMode is `stats.mode & 0o7777`.
func posixMode(mode fs.FileMode) uint32 {
	bits := uint32(mode.Perm())
	if mode&fs.ModeSetuid != 0 {
		bits |= 0o4000
	}
	if mode&fs.ModeSetgid != 0 {
		bits |= 0o2000
	}
	if mode&fs.ModeSticky != 0 {
		bits |= 0o1000
	}
	return bits
}

// WorkspaceFS is one workspace's files, every call fenced inside it.
type WorkspaceFS struct {
	Root     string
	realOnce sync.Once
	real     string
}

func (w *WorkspaceFS) RealRoot() string {
	w.realOnce.Do(func() {
		if real, err := realpath(w.Root); err == nil {
			w.real = real
		} else {
			w.real = w.Root
		}
	})
	return w.real
}

func (w *WorkspaceFS) fence(path string) (string, error) {
	if path == "" {
		path = "."
	}
	return resolveInside(w.Root, path)
}

// Resolve is the name a path really has, fenced again after following links.
func (w *WorkspaceFS) Resolve(path string) (string, error) {
	fenced, err := w.fence(path)
	if err != nil {
		return "", err
	}
	target, err := canonicalPath(fenced, 0)
	if err != nil {
		return "", err
	}
	return resolveInside(w.RealRoot(), target)
}

func (w *WorkspaceFS) Stat(path string) (*FsStat, error) {
	target, err := w.fence(path)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(target)
	if err != nil {
		if isMissing(err) {
			return nil, nil
		}
		return nil, systemError(err, "stat", target)
	}
	return &FsStat{
		Kind:    kindOf(info.Mode()),
		Size:    info.Size(),
		MtimeMs: float64(info.ModTime().UnixNano()) / 1e6,
		Mode:    posixMode(info.Mode()),
	}, nil
}

func (w *WorkspaceFS) ReadFile(path string, start, end *int64) ([]byte, error) {
	target, err := w.fence(path)
	if err != nil {
		return nil, err
	}
	file, err := os.Open(target)
	if err != nil {
		return nil, systemError(err, "open", target)
	}
	defer file.Close()
	if start == nil || end == nil {
		// Never hold more than one answer can carry: a bigger file is refused
		// with its size, before it is read into memory.
		if info, err := file.Stat(); err == nil && info.Mode().IsRegular() && info.Size() > rpc.MaxPayloadBytes {
			return nil, payloadTooLarge(info.Size())
		}
		data, err := io.ReadAll(io.LimitReader(file, rpc.MaxPayloadBytes+1))
		if err != nil {
			return nil, systemError(err, "read", target)
		}
		if len(data) > rpc.MaxPayloadBytes {
			return nil, payloadTooLarge(int64(len(data)))
		}
		return data, nil
	}
	if *start < 0 || *end < 0 {
		return nil, invalid("fs/read range must not be negative")
	}
	length := *end - *start
	if length < 0 {
		length = 0
	}
	if length > rpc.MaxPayloadBytes {
		return nil, payloadTooLarge(length)
	}
	buffer := make([]byte, length)
	read, err := file.ReadAt(buffer, *start)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, systemError(err, "read", target)
	}
	return buffer[:read], nil
}

func payloadTooLarge(size int64) error {
	return invalid("payload of %d bytes exceeds the protocol limit of %d", size, rpc.MaxPayloadBytes)
}

func (w *WorkspaceFS) WriteFile(ctx context.Context, path string, data []byte, mode string) error {
	target, err := w.Resolve(path)
	if err != nil {
		return err
	}
	switch mode {
	case "append":
		if ctx.Err() != nil {
			return abortError()
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o777); err != nil {
			return systemError(err, "mkdir", filepath.Dir(target))
		}
		file, err := os.OpenFile(target, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o666)
		if err != nil {
			return systemError(err, "open", target)
		}
		defer file.Close()
		if _, err := file.Write(data); err != nil {
			return systemError(err, "write", target)
		}
		return nil
	case "create":
		return writeFileAtomic(ctx, target, data, true)
	default:
		return writeFileAtomic(ctx, target, data, false)
	}
}

func (w *WorkspaceFS) List(path string) ([]FsEntry, error) {
	target, err := w.fence(path)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(target)
	if err != nil {
		return nil, systemError(err, "scandir", target)
	}
	out := make([]FsEntry, 0, len(entries))
	for _, entry := range entries {
		out = append(out, FsEntry{Name: entry.Name(), Kind: kindOf(entry.Type())})
	}
	return out, nil
}

func (w *WorkspaceFS) Mkdir(path string) error {
	target, err := w.fence(path)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(target, 0o777); err != nil {
		return systemError(err, "mkdir", target)
	}
	return nil
}

func (w *WorkspaceFS) Remove(path string, recursive bool) error {
	target, err := w.fence(path)
	if err != nil {
		return err
	}
	info, err := os.Lstat(target)
	if err != nil {
		if isMissing(err) {
			return nil
		}
		return systemError(err, "lstat", target)
	}
	if recursive {
		if err := os.RemoveAll(target); err != nil {
			return systemError(err, "rm", target)
		}
		return nil
	}
	if info.IsDir() {
		return rpc.Failure("SystemError", "ERR_FS_EISDIR", fmt.Sprintf("Path is a directory: rm returned EISDIR (is a directory) %s", target))
	}
	if err := os.Remove(target); err != nil && !isMissing(err) {
		return systemError(err, "unlink", target)
	}
	return nil
}

func (w *WorkspaceFS) Rename(from, to string) error {
	source, err := w.fence(from)
	if err != nil {
		return err
	}
	destination, err := w.fence(to)
	if err != nil {
		return err
	}
	if err := os.Rename(source, destination); err != nil {
		return systemError(err, "rename", source+"' -> '"+destination)
	}
	return nil
}

func randomID() string {
	var buffer [16]byte
	_, _ = rand.Read(buffer[:])
	text := hex.EncodeToString(buffer[:])
	return text[0:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:]
}

// noLinkErrors are what a hard link raises on file systems that have none.
var noLinkErrors = []syscall.Errno{syscall.EPERM, syscall.ENOTSUP, syscall.EOPNOTSUPP, syscall.ENOSYS, syscall.EXDEV, syscall.EINVAL}

// writeFileAtomic publishes a file atomically: a private staging directory
// next to the target, an exclusively created temp file with the target's
// permission bits, written and synced, then a rename (replace) or a hard link
// (create, which never overwrites).
func writeFileAtomic(ctx context.Context, target string, content []byte, createOnly bool) error {
	if ctx.Err() != nil {
		return abortError()
	}
	directory := filepath.Dir(target)
	if err := os.MkdirAll(directory, 0o777); err != nil {
		return systemError(err, "mkdir", directory)
	}
	var keepMode *fs.FileMode
	if !createOnly {
		if info, err := os.Stat(target); err == nil {
			mode := info.Mode() & (fs.ModePerm | fs.ModeSetuid | fs.ModeSetgid | fs.ModeSticky)
			keepMode = &mode
		}
	}
	base := filepath.Base(target)
	staging := filepath.Join(directory, fmt.Sprintf(".%s.%d.%s.tmpdir", base, os.Getpid(), randomID()))
	temp := filepath.Join(staging, base+".tmp")
	if ctx.Err() != nil {
		return abortError()
	}
	if err := os.Mkdir(staging, 0o700); err != nil {
		return systemError(err, "mkdir", staging)
	}
	defer os.RemoveAll(staging)
	_ = os.Chmod(staging, 0o700)
	openMode := fs.FileMode(0o666)
	if keepMode != nil {
		openMode = *keepMode
	}
	file, err := os.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, openMode)
	if err != nil {
		return systemError(err, "open", temp)
	}
	if keepMode != nil {
		_ = file.Chmod(*keepMode)
	}
	if _, err := file.Write(content); err != nil {
		file.Close()
		return systemError(err, "write", temp)
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return systemError(err, "fsync", temp)
	}
	if err := file.Close(); err != nil {
		return systemError(err, "close", temp)
	}
	if ctx.Err() != nil {
		return abortError()
	}
	if createOnly {
		return publishNew(temp, target)
	}
	return replaceFile(temp, target)
}

func publishNew(temp, target string) error {
	err := os.Link(temp, target)
	if err == nil {
		return nil
	}
	if errnoIs(err, syscall.EEXIST) || errors.Is(err, fs.ErrExist) {
		return fsError("FS_EXISTS", filepath.Base(target)+" appeared while it was being created; read it, then retry")
	}
	noLink := false
	for _, errno := range noLinkErrors {
		if errnoIs(err, errno) {
			noLink = true
		}
	}
	if !noLink {
		return systemError(err, "link", temp+"' -> '"+target)
	}
	if _, statErr := os.Stat(target); statErr == nil {
		return fsError("FS_EXISTS", filepath.Base(target)+" appeared while it was being created; read it, then retry")
	}
	if err := os.Rename(temp, target); err != nil {
		return systemError(err, "rename", temp+"' -> '"+target)
	}
	return nil
}

var busyRetries = []time.Duration{10 * time.Millisecond, 50 * time.Millisecond, 150 * time.Millisecond}

func replaceFile(temp, target string) error {
	for attempt := 0; ; attempt++ {
		err := os.Rename(temp, target)
		if err == nil {
			return nil
		}
		busy := runtime.GOOS == "windows" && (errnoIs(err, syscall.EPERM) || errnoIs(err, syscall.EBUSY) || errnoIs(err, syscall.EACCES) || errors.Is(err, fs.ErrPermission))
		if !busy {
			return systemError(err, "rename", temp+"' -> '"+target)
		}
		if attempt >= len(busyRetries) {
			break
		}
		time.Sleep(busyRetries[attempt])
	}
	return fsError("FS_BUSY", filepath.Base(target)+" is open in another program or not writable; close it and retry")
}

func abortError() error {
	return rpc.Failure("AbortError", "ABORT_ERR", "This operation was aborted")
}
