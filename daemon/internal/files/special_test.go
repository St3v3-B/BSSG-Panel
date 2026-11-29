package files

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// within faalt de test als fn niet binnen 5 s terugkomt (een FIFO laat open/read anders hangen).
func within(t *testing.T, what string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() { defer close(done); fn() }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s blokkeert (FIFO?)", what)
	}
}

func TestSpecialFilesNeverOpened(t *testing.T) {
	r, _ := setup(t)
	must(t, unix.Mkfifo(filepath.Join(r.Dir, "fifo"), 0o644))
	must(t, unix.Mkfifo(filepath.Join(r.Dir, "sub", "pijp"), 0o644))
	must(t, os.Symlink("fifo", filepath.Join(r.Dir, "naar-fifo")))
	// Een apparaat (zoals een install-script als root met mknod kan maken); alleen als root.
	dev := unix.Mknod(filepath.Join(r.Dir, "null"), unix.S_IFCHR|0o666, int(unix.Mkdev(1, 3))) == nil

	for _, p := range []string{"/fifo", "/naar-fifo", "/sub/pijp"} {
		within(t, "OpenRead "+p, func() {
			if _, _, err := r.OpenRead(p); !errors.Is(err, ErrNotFile) {
				t.Errorf("OpenRead %s: %v", p, err)
			}
		})
		for _, fl := range []int{os.O_WRONLY, os.O_RDWR, os.O_WRONLY | os.O_CREATE | os.O_TRUNC, os.O_RDWR | os.O_CREATE | os.O_APPEND} {
			within(t, "Open "+p, func() {
				if _, err := r.Open(p, fl, 0o644); !errors.Is(err, ErrNotFile) {
					t.Errorf("Open %s %#o: %v", p, fl, err)
				}
			})
		}
		within(t, "Truncate "+p, func() {
			if err := r.Truncate(p, 0); !errors.Is(err, ErrNotFile) {
				t.Errorf("Truncate %s: %v", p, err)
			}
		})
	}
	if dev {
		if _, _, err := r.OpenRead("/null"); !errors.Is(err, ErrNotFile) {
			t.Errorf("OpenRead apparaat: %v", err)
		}
		if _, err := r.Open("/null", os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644); !errors.Is(err, ErrNotFile) {
			t.Errorf("Open apparaat: %v", err)
		}
	}
	// Metadata mag wel, zonder de FIFO te openen.
	within(t, "Chmod/Chtimes", func() {
		must(t, r.Chmod("/fifo", 0o600))
		ts := time.Unix(1_700_000_000, 0)
		must(t, r.Chtimes("/naar-fifo", ts, ts))
	})
	var st unix.Stat_t
	must(t, unix.Stat(filepath.Join(r.Dir, "fifo"), &st))
	if st.Mode&0o777 != 0o600 || st.Mtim.Sec != 1_700_000_000 {
		t.Fatalf("chmod/chtimes op FIFO: mode %o mtime %d", st.Mode&0o777, st.Mtim.Sec)
	}

	// Inpakken en inhoud doorzoeken slaan de FIFO's over in plaats van te hangen.
	within(t, "Compress", func() {
		if _, err := r.Compress("/", []string{"readme.txt", "fifo", "sub"}, Unlimited); err != nil {
			t.Errorf("Compress: %v", err)
		}
	})
	within(t, "Search", func() {
		if _, err := r.Search(context.Background(), SearchOptions{Dir: "/", Query: "hallo", Content: true}); err != nil {
			t.Errorf("Search: %v", err)
		}
	})
	within(t, "StreamArchive", func() {
		for _, format := range []string{FormatTarGz, FormatZip} {
			sel, err := r.PrepareArchive("/", []string{"fifo", "sub", "readme.txt"})
			must(t, err)
			if err := r.StreamArchive(io.Discard, sel, format); err != nil {
				t.Errorf("StreamArchive %s: %v", format, err)
			}
		}
	})
}

func TestOpenCreateSemantics(t *testing.T) {
	r, _ := setup(t)
	// Nieuw bestand, ook via een symlink-map binnen de root.
	f, err := r.Open("/nieuw.txt", os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o640)
	must(t, err)
	_, _ = f.WriteString("abc")
	f.Close()
	// Bestaand bestand: O_TRUNC zonder O_EXCL werkt, O_APPEND voegt toe.
	f, err = r.Open("/nieuw.txt", os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o644)
	must(t, err)
	_, _ = f.WriteString("de")
	f.Close()
	b, _ := os.ReadFile(filepath.Join(r.Dir, "nieuw.txt"))
	if string(b) != "abcde" {
		t.Fatalf("append: %q", b)
	}
	if fi, _ := os.Stat(filepath.Join(r.Dir, "nieuw.txt")); fi.Mode().Perm() != 0o640 {
		t.Fatalf("mode: %v", fi.Mode())
	}
	if _, err := r.Open("/nieuw.txt", os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644); !errors.Is(err, ErrExists) {
		t.Fatalf("O_EXCL op bestaand: %v", err)
	}
	f, err = r.Open("/nieuw.txt", os.O_WRONLY|os.O_TRUNC, 0)
	must(t, err)
	f.Close()
	if fi, _ := os.Stat(filepath.Join(r.Dir, "nieuw.txt")); fi.Size() != 0 {
		t.Fatal("O_TRUNC")
	}
	if _, err := r.Open("/sub", os.O_RDONLY, 0); !errors.Is(err, ErrIsDir) {
		t.Fatalf("map: %v", err)
	}
	if _, err := r.Open("/sub", os.O_WRONLY|os.O_CREATE, 0o644); !errors.Is(err, ErrIsDir) {
		t.Fatalf("map met O_CREATE: %v", err)
	}
	// Schrijven via een symlink binnen de root naar een bestaand bestand werkt.
	f, err = r.Open("/sub/binnen", os.O_WRONLY|os.O_TRUNC|os.O_CREATE, 0o644)
	must(t, err)
	_, _ = f.WriteString("nieuw\n")
	f.Close()
	b, _ = os.ReadFile(filepath.Join(r.Dir, "readme.txt"))
	if string(b) != "nieuw\n" {
		t.Fatalf("via symlink: %q", b)
	}
	must(t, r.Chmod("/sub", 0o750))
}
