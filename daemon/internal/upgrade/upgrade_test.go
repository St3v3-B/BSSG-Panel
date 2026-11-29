package upgrade

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type call struct {
	name string
	args []string
}

func newSvc(t *testing.T, run Runner) (*Service, string, string) {
	t.Helper()
	repo, up := t.TempDir(), t.TempDir()
	if err := os.MkdirAll(filepath.Join(repo, "deploy"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "deploy", "upgrade.sh"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return &Service{RepoDir: repo, UpgradeDir: up, Run: run, Now: func() time.Time { return time.Date(2026, 11, 27, 10, 0, 0, 0, time.UTC) }}, repo, up
}

func TestValidRef(t *testing.T) {
	for ref, want := range map[string]bool{
		"origin/main": true, "abcdef1": true, "0123456789abcdef0123456789abcdef01234567": true,
		"": false, "abcdef": false, "ABCDEF1": false, "main": false, "origin/main; reboot": false, "origin/other": false,
		"abcdef1 --foo": false, "-abcdef1": false, "0123456789abcdef0123456789abcdef012345678": false, "abcdef1\n": false,
	} {
		if got := ValidRef(ref); got != want {
			t.Errorf("ValidRef(%q) = %v, want %v", ref, got, want)
		}
	}
}

func TestStartInvokesSystemdRun(t *testing.T) {
	var calls []call
	s, repo, up := newSvc(t, func(_ context.Context, name string, args ...string) (string, error) {
		calls = append(calls, call{name, args})
		return "", nil
	})
	st, err := s.Start(context.Background(), "abcdef12")
	if err != nil {
		t.Fatal(err)
	}
	if st.Unit != "panel-upgrade-20261127T100000Z" {
		t.Fatalf("unit %q", st.Unit)
	}
	if len(calls) != 1 || calls[0].name != "systemd-run" {
		t.Fatalf("calls %+v", calls)
	}
	joined := strings.Join(calls[0].args, " ")
	for _, want := range []string{"--unit panel-upgrade-20261127T100000Z", "--collect", "--working-directory=" + repo, "PANEL_UPGRADE_DIR=" + up, repo + "/deploy/upgrade.sh --ref abcdef12"} {
		if !strings.Contains(joined, want) {
			t.Errorf("missing %q in %q", want, joined)
		}
	}
	// default ref
	calls = nil
	if _, err := s.Start(context.Background(), ""); err != nil || !strings.HasSuffix(strings.Join(calls[0].args, " "), "--ref origin/main") {
		t.Fatalf("default ref: %v %+v", err, calls)
	}
}

func TestStartRefusals(t *testing.T) {
	ran := false
	s, _, up := newSvc(t, func(context.Context, string, ...string) (string, error) { ran = true; return "", nil })
	if _, err := s.Start(context.Background(), "main; rm -rf /"); !errors.Is(err, ErrBadRef) {
		t.Fatalf("bad ref: %v", err)
	}
	// running with a live pid
	os.WriteFile(filepath.Join(up, "status.json"), []byte(`{"state":"running","pid":4242}`), 0o644)
	s.PidAlive = func(int) bool { return true }
	if _, err := s.Start(context.Background(), ""); !errors.Is(err, ErrRunning) {
		t.Fatalf("running: %v", err)
	}
	// stale status (process gone) does not block
	s.PidAlive = func(int) bool { return false }
	if _, err := s.Start(context.Background(), ""); err != nil {
		t.Fatalf("stale: %v", err)
	}
	// not local
	if _, err := (&Service{}).Start(context.Background(), ""); !errors.Is(err, ErrNotLocal) {
		t.Fatalf("not local: %v", err)
	}
	if !ran {
		t.Fatal("systemd-run should have run for the stale case")
	}
}

func TestStatus(t *testing.T) {
	var fetched bool
	s, repo, up := newSvc(t, func(_ context.Context, name string, args ...string) (string, error) {
		j := strings.Join(args, " ")
		switch {
		case strings.Contains(j, "fetch"):
			fetched = true
			return "", nil
		case strings.Contains(j, "rev-list --count HEAD..origin/main"):
			return "73\n", nil
		case strings.Contains(j, "rev-list --count origin/main"):
			return "577\n", nil
		case strings.Contains(j, "rev-list --count HEAD"):
			return "504\n", nil
		case strings.Contains(j, "rev-parse --git-path FETCH_HEAD"):
			return ".git/FETCH_HEAD\n", nil
		case strings.HasSuffix(j, "HEAD..origin/main"):
			return "bbb\x1f2026-11-27T10:00:00+01:00\x1fsecond\x1fSanne\naaa\x1f\x1ffirst\x1f\n", nil
		default:
			return "ccc\x1f2026-11-26T10:00:00+01:00\x1fcurrent\x1fSanne\n", nil
		}
	})
	os.MkdirAll(filepath.Join(repo, ".git"), 0o755)
	os.WriteFile(filepath.Join(repo, ".git", "FETCH_HEAD"), []byte("x"), 0o644)
	fetchAt := time.Date(2026, 11, 27, 9, 30, 0, 0, time.UTC)
	os.Chtimes(filepath.Join(repo, ".git", "FETCH_HEAD"), fetchAt, fetchAt)
	os.WriteFile(filepath.Join(up, "status.json"), []byte(`{"state":"success","from":"a","to":"b"}`), 0o644)
	os.WriteFile(filepath.Join(up, "upgrade-20261126T000000Z.log"), []byte("old\n"), 0o644)
	os.WriteFile(filepath.Join(up, "upgrade-20261127T000000Z.log"), []byte("l1\nl2\n"), 0o644)
	st, err := s.Status(context.Background(), true)
	if err != nil || !fetched {
		t.Fatalf("%v fetched=%v", err, fetched)
	}
	if st.Current.SHA != "ccc" || len(st.Commits) != 2 || st.Commits[0].Message != "second" || st.Commits[1].Date != nil {
		t.Fatalf("%+v", st)
	}
	if !strings.Contains(string(st.Upgrade), `"success"`) || st.LogTail != "l1\nl2" || st.FetchError != nil {
		t.Fatalf("%+v", st)
	}
	if st.CurrentNumber == nil || *st.CurrentNumber != 504 || st.LatestNumber == nil || *st.LatestNumber != 577 || st.Behind == nil || *st.Behind != 73 {
		t.Fatalf("numbers: %v %v %v", st.CurrentNumber, st.LatestNumber, st.Behind)
	}
	if st.LastFetch == nil || *st.LastFetch != "2026-11-27T09:30:00Z" {
		t.Fatalf("last fetch: %v", st.LastFetch)
	}
	fetched = false
	if _, err := s.Status(context.Background(), false); err != nil || fetched {
		t.Fatal("fetch=0 must not fetch")
	}
}

func TestStatusFetchError(t *testing.T) {
	s, _, _ := newSvc(t, func(_ context.Context, _ string, args ...string) (string, error) {
		if strings.Contains(strings.Join(args, " "), "fetch") {
			return "", errors.New("network down")
		}
		return "ccc\x1f\x1fcur\x1f\n", nil
	})
	st, err := s.Status(context.Background(), true)
	if err != nil || st.FetchError == nil || !strings.Contains(*st.FetchError, "network down") || st.Current.SHA != "ccc" {
		t.Fatalf("%v %+v", err, st)
	}
	// Onbekende getallen (geen geldige rev-list-uitvoer) en nooit gefetcht: nil, geen fout.
	if st.CurrentNumber != nil || st.Behind != nil || st.LastFetch != nil {
		t.Fatalf("expected nil numbers: %+v", st)
	}
}

func TestParseAndCompareVersions(t *testing.T) {
	if v := ParseVersion("# Version\n\n0.2.0\n\nText 1.2.3 in a sentence.\n"); v != "0.2.0" {
		t.Fatalf("parse: %q", v)
	}
	if v := ParseVersion("  v1.10.3 \n"); v != "1.10.3" {
		t.Fatalf("parse v-prefix: %q", v)
	}
	if v := ParseVersion("# Version\nnone here\n"); v != "" {
		t.Fatalf("parse none: %q", v)
	}
	for _, c := range []struct {
		a, b string
		want int
	}{{"0.10.0", "0.9.9", 1}, {"1.0.0", "1.0.0", 0}, {"0.2.0", "0.2.1", -1}, {"2.0.0", "10.0.0", -1}} {
		if got := CompareVersions(c.a, c.b); got != c.want {
			t.Fatalf("compare %s %s = %d", c.a, c.b, got)
		}
	}
}

// Met VERSION.md: alleen een hogere versie is een update; het doel is de release-commit, niet de tip van main.
func TestStatusVersions(t *testing.T) {
	versions := map[string]string{"HEAD": "0.2.0", "origin/main": "0.3.0"}
	s, _, _ := newSvc(t, func(_ context.Context, _ string, args ...string) (string, error) {
		j := strings.Join(args, " ")
		switch {
		case strings.Contains(j, "show HEAD:VERSION.md"):
			return "# Version\n\n" + versions["HEAD"] + "\n", nil
		case strings.Contains(j, "show origin/main:VERSION.md"):
			return "# Version\n\n" + versions["origin/main"] + "\n", nil
		case strings.Contains(j, "--first-parent --format=%H origin/main -- VERSION.md"):
			return "rel\n", nil
		case strings.Contains(j, "rev-list --count HEAD..rel"):
			return "4\n", nil
		case strings.Contains(j, "rev-list"):
			return "1\n", nil
		case strings.HasSuffix(j, "HEAD..rel"):
			return "rel\x1f\x1frelease 0.3.0\x1f\n", nil
		case strings.Contains(j, "HEAD..origin/main"):
			t.Fatalf("must use the release, not origin/main: %s", j)
		}
		return "ccc\x1f\x1fcur\x1f\n", nil
	})
	st, err := s.Status(context.Background(), false)
	if err != nil {
		t.Fatal(err)
	}
	if st.CurrentVersion == nil || *st.CurrentVersion != "0.2.0" || st.LatestVersion == nil || *st.LatestVersion != "0.3.0" || st.Release == nil || *st.Release != "rel" {
		t.Fatalf("versions: %+v", st)
	}
	if st.Behind == nil || *st.Behind != 4 || len(st.Commits) != 1 || st.Commits[0].Message != "release 0.3.0" {
		t.Fatalf("update: %+v", st)
	}
	// Zelfde versie op main (alleen pushes, geen nieuwe versie): geen update.
	versions["origin/main"] = "0.2.0"
	st, err = s.Status(context.Background(), false)
	if err != nil || st.Behind == nil || *st.Behind != 0 || len(st.Commits) != 0 {
		t.Fatalf("no update expected: %v %+v", err, st)
	}
}
