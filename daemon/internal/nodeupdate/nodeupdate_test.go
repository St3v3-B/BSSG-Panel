package nodeupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func tarGz(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(zw)
	for name, body := range files {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		_, _ = tw.Write([]byte(body))
	}
	_ = tw.Close()
	_ = zw.Close()
	return buf.Bytes()
}

func panel(t *testing.T, tgz []byte, sum string) *httptest.Server {
	t.Helper()
	if sum == "" {
		h := sha256.Sum256(tgz)
		sum = hex.EncodeToString(h[:])
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/join/files.tar.gz", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(tgz) })
	mux.HandleFunc("/join/files.tar.gz.sha256", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(sum + "\n")) })
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

type fakeRun struct {
	calls [][]string
	err   error
}

func (f *fakeRun) run(_ context.Context, name string, args ...string) (string, error) {
	f.calls = append(f.calls, append([]string{name}, args...))
	return "", f.err
}

func newSvc(t *testing.T, url string, f *fakeRun) *Service {
	t.Helper()
	now := time.Date(2026, 12, 2, 3, 0, 0, 0, time.UTC)
	return &Service{PanelURL: url, StateDir: filepath.Join(t.TempDir(), "node-update"), EnvFile: "/etc/panel/panel.env", Run: f.run,
		Now: func() time.Time { return now }, PidAlive: func(int) bool { return false }}
}

func TestStartRunsHelperDetached(t *testing.T) {
	srv := panel(t, tarGz(t, map[string]string{"node-update.sh": "#!/bin/bash\n", "lib/release-verify.sh": "x", "docker-compose.node.yml": "y"}), "")
	f := &fakeRun{}
	s := newSvc(t, srv.URL, f)
	if st := s.Status(); st.State != "idle" {
		t.Fatal(st.State)
	}
	got, err := s.Start(context.Background(), Request{Version: "0.9.9", Commit: "abcdef1234"}, "1234567")
	if err != nil {
		t.Fatal(err)
	}
	if got.Unit != "panel-node-update-20261202T030000Z" {
		t.Fatal(got.Unit)
	}
	if len(f.calls) != 1 || f.calls[0][0] != "systemd-run" {
		t.Fatal(f.calls)
	}
	cmd := strings.Join(f.calls[0], " ")
	dir := filepath.Join(s.StateDir, "files-20261202T030000Z")
	for _, want := range []string{"--unit panel-node-update-20261202T030000Z", "--collect", "--setenv=PANEL_ENV_FILE=/etc/panel/panel.env",
		"/bin/bash " + dir + "/node-update.sh", "--to 0.9.9", "--commit abcdef1234", "--from 1234567", "--timeout 120", "--files " + dir, "--panel-url " + srv.URL} {
		if !strings.Contains(cmd, want) {
			t.Errorf("missing %q in %s", want, cmd)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "lib", "release-verify.sh")); err != nil {
		t.Fatal("node files not extracted:", err)
	}
	// Direct na de start: "running" (queued), ook zonder pid; een tweede start weigert.
	st := s.Status()
	if st.State != "running" || st.Step != "queued" || st.To != "0.9.9" || st.From != "1234567" {
		t.Fatalf("%+v", st)
	}
	if _, err := s.Start(context.Background(), Request{Version: "0.9.9"}, ""); !errors.Is(err, ErrRunning) {
		t.Fatal(err)
	}
	// De helper schrijft zijn eigen status met pid; is dat proces weg, dan is de run mislukt.
	_ = os.WriteFile(filepath.Join(s.StateDir, "status.json"), []byte(`{"state":"running","to":"0.9.9","step":"health","pid":4242}`), 0o600)
	_ = os.WriteFile(filepath.Join(s.StateDir, "node-update-20261202T030000Z.log"), []byte("a\nb\n== health\n"), 0o600)
	st = s.Status()
	if st.State != "failed" || st.Error == nil || !strings.Contains(*st.Error, "health") || !strings.HasSuffix(st.LogTail, "== health") {
		t.Fatalf("%+v", st)
	}
	s.PidAlive = func(pid int) bool { return pid == 4242 }
	if st := s.Status(); st.State != "running" {
		t.Fatal(st.State)
	}
}

func TestStartRefuses(t *testing.T) {
	good := tarGz(t, map[string]string{"node-update.sh": "#!/bin/bash\n"})
	cases := []struct {
		name string
		tgz  []byte
		sum  string
		req  Request
		want string
	}{
		{"versie", good, "", Request{Version: "latest"}, "MAJOR.MINOR.PATCH"},
		{"commit", good, "", Request{Version: "1.0.0", Commit: "xyz"}, "MAJOR.MINOR.PATCH"},
		{"timeout", good, "", Request{Version: "1.0.0", TimeoutSeconds: 5}, "timeout"},
		{"sha256", good, strings.Repeat("0", 64), Request{Version: "1.0.0"}, "sha256 mismatch"},
		{"oud panel zonder helper", tarGz(t, map[string]string{"docker-compose.node.yml": "x"}), "", Request{Version: "1.0.0"}, "node-update.sh is missing"},
		{"pad buiten de map", tarGz(t, map[string]string{"../evil": "x"}), "", Request{Version: "1.0.0"}, "unsafe path"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := &fakeRun{}
			s := newSvc(t, panel(t, c.tgz, c.sum).URL, f)
			_, err := s.Start(context.Background(), c.req, "")
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("err = %v, want %q", err, c.want)
			}
			if len(f.calls) != 0 {
				t.Fatal("helper started")
			}
		})
	}
}

func TestSystemdRunFailureIsRecorded(t *testing.T) {
	f := &fakeRun{err: errors.New("no systemd")}
	s := newSvc(t, panel(t, tarGz(t, map[string]string{"node-update.sh": "#!/bin/bash\n"}), "").URL, f)
	if _, err := s.Start(context.Background(), Request{Version: "1.0.0"}, ""); err == nil {
		t.Fatal("expected error")
	}
	if st := s.Status(); st.State != "failed" || st.Error == nil {
		t.Fatalf("%+v", st)
	}
	// Daarna mag een nieuwe poging.
	f.err = nil
	if _, err := s.Start(context.Background(), Request{Version: "1.0.0"}, ""); err != nil {
		t.Fatal(err)
	}
}
