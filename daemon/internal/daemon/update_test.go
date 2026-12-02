package daemon

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/config"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/nodeupdate"
	"panel/daemon/internal/selfupdate"
)

func TestUpdateEndpoint(t *testing.T) {
	nw := []byte("nieuwe daemon")
	sum := sha256.Sum256(nw)
	hexSum := hex.EncodeToString(sum[:])
	mux := http.NewServeMux()
	mux.HandleFunc("/join/daemon/amd64.sha256", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(hexSum)) })
	mux.HandleFunc("/join/daemon/amd64", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(nw) })
	srv := httptest.NewServer(mux)
	defer srv.Close()
	exe := filepath.Join(t.TempDir(), "panel-daemon")
	_ = os.WriteFile(exe, []byte("oud"), 0o755)
	restarted := make(chan struct{}, 1)
	h := newHarnessWith(t, engine.NewFake(), nil, nil, "", nil, "", func(_ *config.Config, d *Deps) {
		d.Updater = &selfupdate.Updater{PanelURL: srv.URL, Exe: exe, Arch: "amd64"}
		d.Restart = func() { restarted <- struct{}{} }
	})
	// Zonder (of met een verkeerd) token: 401.
	if r := h.doTok("POST", "/api/update", nil, ""); r.Code != 401 {
		t.Fatal(r.Code)
	}
	if r := h.doTok("POST", "/api/update", nil, "fout"); r.Code != 401 {
		t.Fatal(r.Code)
	}
	h.expect("POST", "/api/update", nil, 202)
	if b, _ := os.ReadFile(exe); string(b) != "nieuwe daemon" {
		t.Fatal("binary niet vervangen:", string(b))
	}
	select {
	case <-restarted:
	case <-time.After(3 * time.Second):
		t.Fatal("geen herstart")
	}
	// Opnieuw: al bijgewerkt, geen herstart.
	h.expect("POST", "/api/update", nil, 204)
	select {
	case <-restarted:
		t.Fatal("onverwachte herstart")
	case <-time.After(800 * time.Millisecond):
	}
}

// POST /api/node-update: alleen met het node-token; haalt de node-bestanden van het panel en start de helper met
// systemd-run (nep). De servercontainers blijven onaangeroerd (de helper herstart alleen de daemon; zie
// TestRecoveryAfterRestart voor het adopteren na een herstart).
func TestNodeUpdateEndpoint(t *testing.T) {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(zw)
	body := "#!/bin/bash\n"
	_ = tw.WriteHeader(&tar.Header{Name: "node-update.sh", Mode: 0o755, Size: int64(len(body)), Typeflag: tar.TypeReg})
	_, _ = tw.Write([]byte(body))
	_ = tw.Close()
	_ = zw.Close()
	tgz := buf.Bytes()
	sum := sha256.Sum256(tgz)
	mux := http.NewServeMux()
	mux.HandleFunc("/join/files.tar.gz", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(tgz) })
	mux.HandleFunc("/join/files.tar.gz.sha256", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(hex.EncodeToString(sum[:]))) })
	srv := httptest.NewServer(mux)
	defer srv.Close()
	var calls []string
	h := newHarnessWith(t, engine.NewFake(), nil, nil, "", nil, "", func(_ *config.Config, d *Deps) {
		d.NodeUpdate = &nodeupdate.Service{PanelURL: srv.URL, StateDir: filepath.Join(t.TempDir(), "nu"), Run: func(_ context.Context, name string, args ...string) (string, error) {
			calls = append(calls, name+" "+strings.Join(args, " "))
			return "", nil
		}}
	})
	if r := h.doTok("POST", "/api/node-update", map[string]any{"version": "1.2.3"}, ""); r.Code != 401 {
		t.Fatal(r.Code)
	}
	if r := h.doTok("GET", "/api/node-update", nil, "fout"); r.Code != 401 {
		t.Fatal(r.Code)
	}
	if r := h.expect("GET", "/api/node-update", nil, 200); !strings.Contains(string(r.Body), `"state":"idle"`) {
		t.Fatal(string(r.Body))
	}
	h.expect("POST", "/api/node-update", map[string]any{"version": "x"}, 400)
	r := h.expect("POST", "/api/node-update", map[string]any{"version": "1.2.3", "commit": "abcdef1", "timeout_seconds": 90}, 202)
	if !strings.Contains(string(r.Body), "panel-node-update-") || len(calls) != 1 || !strings.HasPrefix(calls[0], "systemd-run ") || !strings.Contains(calls[0], "--to 1.2.3 ") {
		t.Fatal(string(r.Body), calls)
	}
	h.expect("POST", "/api/node-update", map[string]any{"version": "1.2.3"}, 409)
	if r := h.expect("GET", "/api/node-update", nil, 200); !strings.Contains(string(r.Body), `"state":"running"`) || !strings.Contains(string(r.Body), `"daemon_version"`) {
		t.Fatal(string(r.Body))
	}
}
