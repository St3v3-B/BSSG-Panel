package api

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"panel/daemon/internal/setupenv"
)

func TestPanelEnvEndpoints(t *testing.T) {
	a := New(Options{NodeToken: "tok"}, nil, nil, nil, func(context.Context) SystemInfo { return SystemInfo{} }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	h := a.Handler()
	// Zonder service (remote node): 404 not_local.
	if w := do(h, "PUT", "/api/panel-env", `{"values":{"MAIL_HOSTNAME":"mail.example.com"}}`, "tok"); w.Code != 404 || !strings.Contains(w.Body.String(), "not_local") {
		t.Fatalf("no service: %d %s", w.Code, w.Body)
	}

	dir := t.TempDir()
	env := filepath.Join(dir, "panel.env")
	_ = os.WriteFile(env, []byte("PANEL_DOMAIN=panel.test\nACME_EMAIL=a@panel.test\nNODE_TOKEN=tok\n"), 0o600)
	repo := filepath.Join(dir, "repo")
	_ = os.MkdirAll(filepath.Join(repo, "deploy"), 0o755)
	_ = os.WriteFile(filepath.Join(repo, "deploy", "panel-env-apply.sh"), []byte("#!/bin/sh\n"), 0o755)
	launched := 0
	a.SetPanelEnv(&setupenv.Service{EnvFile: env, RepoDir: repo, Launch: func(context.Context, string, ...string) error { launched++; return nil }})

	if w := do(h, "PUT", "/api/panel-env", `{"values":{"MAIL_HOSTNAME":"mail.example.com"}}`, "wrong"); w.Code != 401 {
		t.Fatalf("auth: %d", w.Code)
	}
	if w := do(h, "PUT", "/api/panel-env", `{"values":{"NODE_TOKEN":"x"}}`, "tok"); w.Code != 400 {
		t.Fatalf("allowlist: %d %s", w.Code, w.Body)
	}
	w := do(h, "PUT", "/api/panel-env", `{"values":{"MAIL_HOSTNAME":"mail.example.com"}}`, "tok")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"changed":["MAIL_HOSTNAME"]`) || !strings.Contains(w.Body.String(), `"applying":true`) || strings.Contains(w.Body.String(), "NODE_TOKEN") {
		t.Fatalf("put: %d %s", w.Code, w.Body)
	}
	if launched != 1 {
		t.Fatalf("launched %d", launched)
	}
	w = do(h, "GET", "/api/panel-env", "", "tok")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"MAIL_HOSTNAME":"mail.example.com"`) {
		t.Fatalf("get: %d %s", w.Code, w.Body)
	}
}
