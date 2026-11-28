package daemon

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/whale4rain/tnega/packages/daemon/daemon-go/internal/rpc"
)

func code(err error) string {
	if rpcErr, ok := err.(*rpc.Error); ok {
		return rpcErr.Data.Code
	}
	return ""
}

func TestResolveInsideFencesTheWorkspace(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if _, err := resolveInside(root, "a/b"); err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{"../x", outside, filepath.Join(root, "..", "x")} {
		if _, err := resolveInside(root, input); code(err) != "FS_PATH_ESCAPES_WORKSPACE" {
			t.Fatalf("%s: expected an escape, got %v", input, err)
		}
	}
	if _, err := resolveInside(root, " "); code(err) != "FS_PATH_INVALID" {
		t.Fatalf("expected an invalid path, got %v", err)
	}
	if runtime.GOOS == "windows" {
		return
	}
	if err := os.Symlink(outside, filepath.Join(root, "out")); err != nil {
		t.Fatal(err)
	}
	if _, err := resolveInside(root, "out/new.txt"); code(err) != "FS_PATH_ESCAPES_WORKSPACE" {
		t.Fatalf("a symlinked parent must not lead out, got %v", err)
	}
}

func TestWorkspaceWritesAtomicallyAndRefusesToCreateOverAFile(t *testing.T) {
	root := t.TempDir()
	fs := &WorkspaceFS{Root: root}
	ctx := t.Context()
	if err := fs.WriteFile(ctx, "dir/f.txt", []byte("one"), "create"); err != nil {
		t.Fatal(err)
	}
	if err := fs.WriteFile(ctx, "dir/f.txt", []byte("two"), "create"); code(err) != "FS_EXISTS" {
		t.Fatalf("expected FS_EXISTS, got %v", err)
	}
	if err := fs.WriteFile(ctx, "dir/f.txt", []byte("three"), "replace"); err != nil {
		t.Fatal(err)
	}
	data, _ := os.ReadFile(filepath.Join(root, "dir", "f.txt"))
	if string(data) != "three" {
		t.Fatalf("got %q", data)
	}
	entries, _ := os.ReadDir(filepath.Join(root, "dir"))
	if len(entries) != 1 {
		t.Fatalf("staging left behind: %v", entries)
	}
}
