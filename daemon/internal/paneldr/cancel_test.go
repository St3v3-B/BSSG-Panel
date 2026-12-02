package paneldr

import (
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"panel/daemon/internal/backup"
)

// Annuleren van een panelbackup naar S3 komt binnen enkele seconden door, ook als de S3-server niet (meer) antwoordt;
// een begonnen multipart-upload wordt afgebroken en er blijven geen goroutines hangen.

// fakeS3 is een minimale S3 (path-style) voor multipart-uploads. hangParts: een PUT van een deel antwoordt nooit.
type fakeS3 struct {
	srv       *httptest.Server
	hangParts bool
	stop      chan struct{}
	initiated atomic.Int32
	aborted   atomic.Int32
	completed atomic.Int32
	parts     atomic.Int32
}

func newFakeS3(t *testing.T, hangParts bool) *fakeS3 {
	f := &fakeS3{hangParts: hangParts, stop: make(chan struct{})}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(func() {
		close(f.stop)
		f.srv.CloseClientConnections()
		f.srv.Close()
	})
	return f
}

func (f *fakeS3) loc() backup.S3 {
	return backup.S3{Endpoint: f.srv.URL, Bucket: "panel-test", Region: "us-east-1", AccessKey: "a", SecretKey: "s", PathStyle: true}
}

func (f *fakeS3) serve(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	_, uploads := q["uploads"]
	switch {
	case r.Method == http.MethodPost && uploads:
		f.initiated.Add(1)
		fmt.Fprint(w, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>panel-test</Bucket><Key>k</Key><UploadId>up1</UploadId></InitiateMultipartUploadResult>`)
	case r.Method == http.MethodPut && q.Get("uploadId") != "":
		f.parts.Add(1)
		if f.hangParts {
			select {
			case <-r.Context().Done():
			case <-f.stop:
			}
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("ETag", `"0123456789abcdef0123456789abcdef"`)
	case r.Method == http.MethodDelete && q.Get("uploadId") != "":
		f.aborted.Add(1)
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodPost && q.Get("uploadId") != "":
		f.completed.Add(1)
		fmt.Fprint(w, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>panel-test</Bucket><Key>k</Key><ETag>"x-1"</ETag></CompleteMultipartUploadResult>`)
	case r.Method == http.MethodDelete:
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "unexpected", http.StatusNotImplemented)
	}
}

// noLeaks wacht tot er geen goroutines van de backup-pijplijn of de S3-client meer zijn.
func noLeaks(t *testing.T) {
	t.Helper()
	var stacks string
	for i := 0; i < 100; i++ {
		buf := make([]byte, 4<<20)
		stacks = string(buf[:runtime.Stack(buf, true)])
		leak := false
		for _, g := range strings.Split(stacks, "\n\n") {
			if strings.Contains(g, "panel/daemon/internal/backup.") || strings.Contains(g, "panel/daemon/internal/paneldr.(*Service)") ||
				strings.Contains(g, "paneldr.Pack") || strings.Contains(g, "minio-go") {
				leak = true
				break
			}
		}
		if !leak {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("goroutines left behind:\n%s", stacks)
}

func waitFor(t *testing.T, what string, d time.Duration, ok func() bool) {
	t.Helper()
	end := time.Now().Add(d)
	for !ok() {
		if time.Now().After(end) {
			t.Fatalf("timeout: %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// cancelWithin annuleert job id en eist binnen d de status cancelled met FinishedAt.
func cancelWithin(t *testing.T, s *Service, id int, d time.Duration) {
	t.Helper()
	start := time.Now()
	if err := s.Cancel(id); err != nil {
		t.Fatal(err)
	}
	var st Status
	waitFor(t, "cancelled", d, func() bool { st, _ = s.Get(id); return st.State != "running" })
	if st.State != "cancelled" || st.FinishedAt == nil || st.Error != "cancelled" {
		t.Fatalf("after cancel: %+v", st)
	}
	t.Logf("cancelled after %v", time.Since(start).Round(time.Millisecond))
}

func TestCancelDuringHangingUpload(t *testing.T) {
	f := newFakeS3(t, true)
	payload := make([]byte, 1<<20)
	rand.Read(payload)
	src := makeTar(t, map[string][]byte{"postgres.sql": payload})
	s := &Service{TmpDir: t.TempDir(), Run: func(ctx context.Context, stdout, stderr io.Writer, _ string, _ Request) error {
		_, err := stdout.Write(src)
		return err
	}}
	if err := s.Start(1, Request{S3: f.loc(), Key: "panel-backups/hang.tar.zst.age", Recipient: tsRecipient}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "part upload started", 10*time.Second, func() bool { return f.parts.Load() > 0 })
	cancelWithin(t, s, 1, 5*time.Second)
	// minio breekt de multipart-upload af (de server antwoordt daar wel op): geen half object.
	waitFor(t, "multipart upload aborted", 10*time.Second, func() bool { return f.aborted.Load() > 0 })
	if f.completed.Load() != 0 {
		t.Fatal("upload completed despite cancel")
	}
	f.srv.CloseClientConnections() // keep-alive-verbindingen van de client
	noLeaks(t)
}

func TestCancelWhileCollecting(t *testing.T) {
	f := newFakeS3(t, false)
	started := make(chan struct{})
	s := &Service{TmpDir: t.TempDir(), Run: func(ctx context.Context, stdout, stderr io.Writer, _ string, _ Request) error {
		close(started)
		<-ctx.Done() // het script verzamelt nog en heeft niets geschreven
		return ctx.Err()
	}}
	if err := s.Start(1, Request{S3: f.loc(), Key: "panel-backups/collect.tar.zst.age", Recipient: tsRecipient}); err != nil {
		t.Fatal(err)
	}
	<-started
	waitFor(t, "multipart upload initiated", 10*time.Second, func() bool { return f.initiated.Load() > 0 })
	cancelWithin(t, s, 1, 5*time.Second)
	waitFor(t, "multipart upload aborted", 10*time.Second, func() bool { return f.aborted.Load() > 0 })
	if f.completed.Load() != 0 || f.parts.Load() != 0 {
		t.Fatalf("parts %d, completed %d after a cancel while collecting", f.parts.Load(), f.completed.Load())
	}
	f.srv.CloseClientConnections()
	noLeaks(t)
}

// TestCancelDeadS3: de S3-server neemt verbindingen aan maar antwoordt nooit (ook niet op afbreken of verwijderen).
func TestCancelDeadS3(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var conns []net.Conn
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
		}
	}()
	s := &Service{TmpDir: t.TempDir(), Run: func(ctx context.Context, stdout, stderr io.Writer, _ string, _ Request) error {
		<-ctx.Done()
		return ctx.Err()
	}}
	loc := backup.S3{Endpoint: "http://" + ln.Addr().String(), Bucket: "panel-test", Region: "us-east-1", AccessKey: "a", SecretKey: "s", PathStyle: true}
	if err := s.Start(1, Request{S3: loc, Key: "panel-backups/dead.tar.zst.age", Recipient: tsRecipient}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "connection to S3", 10*time.Second, func() bool { mu.Lock(); defer mu.Unlock(); return len(conns) > 0 })
	cancelWithin(t, s, 1, 5*time.Second)
	// De opruimpoging op de achtergrond hangt op de dode server; die gaat nu weg, dan moet alles stoppen.
	ln.Close()
	mu.Lock()
	for _, c := range conns {
		c.Close()
	}
	mu.Unlock()
	noLeaks(t)
}

// TestUploadToS3Container: een gewone panelbackup naar een echte S3 (rclone serve s3 in Docker, alleen 127.0.0.1)
// komt af met kloppende sommen en sidecars; een geannuleerde laat geen object achter.
func TestUploadToS3Container(t *testing.T) {
	if os.Getenv("PANEL_SKIP_DOCKER_TESTS") == "1" {
		t.Skip("PANEL_SKIP_DOCKER_TESTS=1")
	}
	if err := exec.Command("docker", "info").Run(); err != nil {
		t.Skip("no Docker:", err)
	}
	if err := exec.Command("docker", "image", "inspect", "rclone/rclone:latest").Run(); err != nil {
		if out, err := exec.Command("docker", "pull", "rclone/rclone:latest").CombinedOutput(); err != nil {
			t.Skip("rclone image not available:", err, string(out))
		}
	}
	inst := fmt.Sprintf("backup-cancel-%d", os.Getpid())
	t.Cleanup(func() {
		ids, _ := exec.Command("docker", "ps", "-aq", "--filter", "label=panel.test=true", "--filter", "label=panel.instance="+inst).Output()
		for _, id := range strings.Fields(string(ids)) {
			_ = exec.Command("docker", "rm", "-f", "-v", id).Run()
		}
	})
	port := freePorts(t, 1)
	out, err := exec.Command("docker", "run", "-d", "--quiet", "--label", "panel.test=true", "--label", "panel.instance="+inst,
		"-p", "127.0.0.1:"+strconv.Itoa(port)+":9000", "rclone/rclone:latest",
		"serve", "s3", "/data", "--addr", ":9000", "--auth-key", "AKTEST,SKTEST-secret-1").CombinedOutput()
	if err != nil {
		t.Fatalf("docker run: %v %s", err, out)
	}
	loc := backup.S3{Endpoint: "http://127.0.0.1:" + strconv.Itoa(port), Bucket: "panel-test", Region: "us-east-1", AccessKey: "AKTEST", SecretKey: "SKTEST-secret-1", PathStyle: true}
	// rclone serve s3: een bucket is een map in /data.
	waitFor(t, "S3 up", 60*time.Second, func() bool {
		return exec.Command("docker", "exec", strings.TrimSpace(string(out)), "mkdir", "-p", "/data/panel-test").Run() == nil &&
			backup.TestLocation(context.Background(), loc).OK
	})

	payload := make([]byte, 20<<20) // meer dan één multipart-deel (16 MiB)
	rand.Read(payload)
	src := makeTar(t, map[string][]byte{"manifest.json": []byte(`{"format":1}`), "postgres.sql": payload})
	s := &Service{TmpDir: t.TempDir(), Run: func(ctx context.Context, stdout, stderr io.Writer, manifest string, _ Request) error {
		os.WriteFile(manifest, []byte(`{"format":1}`), 0o600)
		_, err := stdout.Write(src)
		return err
	}}
	key := "panel-backups/ok.tar.zst.age"
	if err := s.Start(1, Request{S3: loc, Key: key, Recipient: tsRecipient}); err != nil {
		t.Fatal(err)
	}
	st := waitDone(t, s, 1)
	if st.State != "completed" || st.Phase != "done" || st.Bytes != int64(len(src)) || len(st.SHA256) != 64 || st.FinishedAt == nil {
		t.Fatalf("status %+v", st)
	}
	rc, size, err := backup.OpenObject(context.Background(), loc, key)
	if err != nil {
		t.Fatal(err)
	}
	r, err := Unpack(AgeSealer{}, rc, tsIdentity)
	if err != nil {
		t.Fatal(err)
	}
	files := readTar(t, r)
	rc.Close()
	if size != st.Size || len(files["postgres.sql"]) != len(payload) {
		t.Fatalf("object: size %d (want %d), payload %d", size, st.Size, len(files["postgres.sql"]))
	}
	if rc, _, err := backup.OpenObject(context.Background(), loc, key+".sha256"); err != nil {
		t.Fatal(err)
	} else {
		b, _ := io.ReadAll(rc)
		rc.Close()
		if string(b) != st.SHA256+"  ok.tar.zst.age\n" {
			t.Fatalf(".sha256: %q", b)
		}
	}

	// Annuleren halverwege: geen object.
	s.Run = func(ctx context.Context, stdout, stderr io.Writer, _ string, _ Request) error {
		if _, err := stdout.Write(src); err != nil {
			return err
		}
		<-ctx.Done()
		return ctx.Err()
	}
	key2 := "panel-backups/cancelled.tar.zst.age"
	if err := s.Start(2, Request{S3: loc, Key: key2, Recipient: tsRecipient}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "archive streamed", 30*time.Second, func() bool { st, _ := s.Get(2); return st.Bytes == int64(len(src)) })
	cancelWithin(t, s, 2, 5*time.Second)
	noLeaks(t)
	if rc, _, err := backup.OpenObject(context.Background(), loc, key2); err == nil {
		rc.Close()
		t.Fatal("a cancelled backup left an object behind")
	}
}
