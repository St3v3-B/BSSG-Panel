package pdns

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func setup(t *testing.T) (*Service, *[]string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "deploy"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "deploy", "dns-primary.sh"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	var calls []string
	return &Service{RepoDir: dir, EnvFile: "/tmp/x.env"}, &calls
}

func TestEnableDisable(t *testing.T) {
	s, calls := setup(t)
	s.Run = func(_ context.Context, env []string, name string, args ...string) (string, string, int, error) {
		*calls = append(*calls, strings.Join(env, ",")+" "+filepath.Base(name)+" "+strings.Join(args, " "))
		return "", "", 0, nil
	}
	if err := s.Enable(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := s.Disable(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(*calls) != 2 || *calls == nil || (*calls)[0] != "PANEL_ENV_FILE=/tmp/x.env dns-primary.sh enable" || (*calls)[1] != "PANEL_ENV_FILE=/tmp/x.env dns-primary.sh disable" {
		t.Fatalf("calls: %v", *calls)
	}
}

func TestExitCodes(t *testing.T) {
	s, _ := setup(t)
	for code, want := range map[int]error{3: ErrNotConfigured, 4: ErrPortInUse} {
		s.Run = func(context.Context, []string, string, ...string) (string, string, int, error) {
			return "", "dns-primary.sh: boom", code, nil
		}
		if err := s.Enable(context.Background()); !errors.Is(err, want) || !strings.Contains(err.Error(), "boom") {
			t.Fatalf("code %d: %v", code, err)
		}
	}
	s.Run = func(context.Context, []string, string, ...string) (string, string, int, error) {
		return "", "x", 1, nil
	}
	if err := s.Enable(context.Background()); err == nil || errors.Is(err, ErrNotConfigured) {
		t.Fatalf("code 1: %v", err)
	}
}

func TestNoScript(t *testing.T) {
	s := &Service{RepoDir: t.TempDir()}
	if err := s.Enable(context.Background()); !errors.Is(err, ErrNoScript) {
		t.Fatal(err)
	}
	s = &Service{}
	if err := s.Disable(context.Background()); !errors.Is(err, ErrNoScript) {
		t.Fatal(err)
	}
}
