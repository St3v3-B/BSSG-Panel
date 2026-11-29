package backup

import (
	"archive/tar"
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Een FIFO in de serverdata mag backup en herstel niet laten hangen.
func TestFIFODoesNotBlock(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(filepath.Join(dir, "pijp"), 0o644); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	done := make(chan error, 1)
	var buf bytes.Buffer
	go func() {
		tw := tar.NewWriter(&buf)
		var n atomic.Int64
		err := writeTar(context.Background(), tw, root, NewIgnore(nil), "", &n)
		if err == nil {
			err = tw.Close()
		}
		if err == nil {
			// Herstel over de FIFO heen: weigeren in plaats van blokkeren.
			if werr := writeFile(root, "pijp", strings.NewReader("x"), 0o644, os.Getuid(), os.Getgid()); werr == nil {
				err = io.ErrUnexpectedEOF
			}
		}
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("backup of herstel blokkeert op een FIFO")
	}
	tr := tar.NewReader(&buf)
	var names []string
	for {
		h, err := tr.Next()
		if err != nil {
			break
		}
		names = append(names, h.Name)
	}
	if strings.Join(names, ",") != "a.txt" {
		t.Fatalf("inhoud: %v", names)
	}
}
