package api

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"panel/daemon/internal/hostcheck"
)

func TestHostCheckEndpoints(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "etc"), 0o755)
	os.WriteFile(filepath.Join(root, "etc", "resolv.conf"), []byte("nameserver 9.9.9.9\n"), 0o644)
	os.WriteFile(filepath.Join(root, "etc", "hostname"), []byte("node1.test\n"), 0o644)
	var ran []string
	chk := &hostcheck.Checker{
		Root:   root,
		Lookup: func(context.Context, string) ([]string, error) { return []string{"192.0.2.1"}, nil },
		Run: func(_ context.Context, name string, args ...string) (string, error) {
			ran = append(ran, name+" "+strings.Join(args, " "))
			if name == "timedatectl" && args[0] == "show" {
				return "NTP=no\nNTPSynchronized=no\n", nil
			}
			return "", nil
		},
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	sys := func(context.Context) SystemInfo { return SystemInfo{} }

	// zonder service: 404
	bare := New(Options{NodeToken: "tok"}, nil, nil, nil, sys, logger).Handler()
	if w := do(bare, "GET", "/api/system/host-checks", "", "tok"); w.Code != 404 {
		t.Fatalf("without service: %d", w.Code)
	}

	a := New(Options{NodeToken: "tok"}, nil, nil, nil, sys, logger)
	a.SetHostChecks(chk)
	h := a.Handler()
	if w := do(h, "GET", "/api/system/host-checks", "", ""); w.Code != 401 {
		t.Fatalf("no token: %d", w.Code)
	}
	w := do(h, "GET", "/api/system/host-checks", "", "tok")
	var rep hostcheck.Report
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &rep) != nil || rep.Hostname != "node1.test" || len(rep.Checks) != 7 {
		t.Fatalf("report %d %s", w.Code, w.Body)
	}
	if w := do(h, "POST", "/api/system/host-fix", `{"action":"disable_password_auth"}`, "tok"); w.Code != 400 {
		t.Fatalf("unknown action: %d", w.Code)
	}
	if w := do(h, "POST", "/api/system/host-fix", `{"action":"enable_ntp"}`, "tok"); w.Code != 200 {
		t.Fatalf("fix: %d %s", w.Code, w.Body)
	}
	found := false
	for _, r := range ran {
		found = found || r == "timedatectl set-ntp true"
	}
	if !found {
		t.Fatalf("ran = %v", ran)
	}

	// Ook op een DNS-only node beschikbaar (valt onder /api/system).
	d := New(Options{NodeToken: "tok", DNSOnly: true}, nil, nil, nil, sys, logger)
	d.SetHostChecks(chk)
	if w := do(d.Handler(), "GET", "/api/system/host-checks", "", "tok"); w.Code != 200 {
		t.Fatalf("dns-only: %d", w.Code)
	}
}
