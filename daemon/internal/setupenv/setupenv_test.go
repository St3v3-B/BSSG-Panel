package setupenv

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const sample = `# /etc/panel/panel.env — test
# --- verplicht ---
PANEL_DOMAIN=panel.test
NODE_DOMAIN=node1.test
ACME_EMAIL=admin@panel.test

# mail
MAIL_HOSTNAME=
MAIL_PUBLIC_IPV4=
NODE_TOKEN=secret-token-value
`

type launchCall struct {
	name string
	args []string
}

func setup(t *testing.T) (*Service, string, *[]launchCall) {
	t.Helper()
	dir := t.TempDir()
	repo := filepath.Join(dir, "repo")
	if err := os.MkdirAll(filepath.Join(repo, "deploy"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, "deploy", "panel-env-apply.sh"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	env := filepath.Join(dir, "etc", "panel.env")
	if err := os.MkdirAll(filepath.Dir(env), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(env, []byte(sample), 0o644); err != nil {
		t.Fatal(err)
	}
	var calls []launchCall
	s := &Service{EnvFile: env, RepoDir: repo, Now: func() time.Time { return time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC) },
		Launch: func(_ context.Context, name string, args ...string) error {
			calls = append(calls, launchCall{name, args})
			return nil
		}}
	return s, env, &calls
}

func TestSetWritesAndKeepsComments(t *testing.T) {
	s, env, calls := setup(t)
	var seen map[string]string
	s.OnChange = func(m map[string]string) { seen = m }
	res, err := s.Set(context.Background(), map[string]string{"MAIL_HOSTNAME": "Mail.Example.COM", "MAIL_PUBLIC_IPV6": "2001:db8::1"})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(env)
	got := string(b)
	for _, want := range []string{"# /etc/panel/panel.env — test\n", "# --- verplicht ---\n", "\n\n# mail\n", "MAIL_HOSTNAME=mail.example.com\n", "NODE_TOKEN=secret-token-value\n", "MAIL_PUBLIC_IPV6=2001:db8::1\n"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}
	// volgorde: MAIL_HOSTNAME blijft op zijn plek, de nieuwe sleutel komt achteraan
	if strings.Index(got, "MAIL_HOSTNAME=") > strings.Index(got, "NODE_TOKEN=") || !strings.HasSuffix(got, "MAIL_PUBLIC_IPV6=2001:db8::1\n") {
		t.Errorf("order changed:\n%s", got)
	}
	st, _ := os.Stat(env)
	if st.Mode().Perm() != 0o600 {
		t.Errorf("mode = %v, want 600", st.Mode().Perm())
	}
	if len(res.Changed) != 2 || !res.Applying || res.Values["MAIL_HOSTNAME"] != "mail.example.com" || res.Values["ACME_EMAIL"] != "admin@panel.test" {
		t.Errorf("result = %+v", res)
	}
	if _, ok := res.Values["NODE_TOKEN"]; ok {
		t.Error("secrets must never be returned")
	}
	if seen["MAIL_HOSTNAME"] != "mail.example.com" {
		t.Errorf("OnChange = %v", seen)
	}
	if len(*calls) != 1 || (*calls)[0].name != "systemd-run" {
		t.Fatalf("launch = %+v", *calls)
	}
	args := strings.Join((*calls)[0].args, " ")
	for _, want := range []string{"--unit panel-env-apply-20261128T120000Z", "--setenv=PANEL_ENV_FILE=" + env, "panel-env-apply.sh MAIL_HOSTNAME MAIL_PUBLIC_IPV6"} {
		if !strings.Contains(args, want) {
			t.Errorf("args %q missing %q", args, want)
		}
	}
	// geen tijdelijke bestanden achtergelaten
	ents, _ := os.ReadDir(filepath.Dir(env))
	if len(ents) != 1 {
		t.Errorf("dir has %d entries", len(ents))
	}
}

func TestUnchangedDoesNotApply(t *testing.T) {
	s, env, calls := setup(t)
	before, _ := os.ReadFile(env)
	res, err := s.Set(context.Background(), map[string]string{"ACME_EMAIL": "admin@panel.test"})
	if err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(env)
	if res.Applying || len(res.Changed) != 0 || len(*calls) != 0 || string(before) != string(after) {
		t.Errorf("res=%+v calls=%v", res, *calls)
	}
}

func TestAllowlistAndValidation(t *testing.T) {
	s, env, calls := setup(t)
	before, _ := os.ReadFile(env)
	bad := []map[string]string{
		{"NODE_TOKEN": "x"},
		{"PANEL_DOMAIN": "evil.test"},
		{"MAIL_HOSTNAME": "panel.test"},
		{"MAIL_HOSTNAME": "not a host"},
		{"MAIL_HOSTNAME": "mail.example.com\nNODE_TOKEN=x"},
		{"MAIL_HOSTNAME": "mail.example.com$(id)"},
		{"MAIL_PUBLIC_IPV4": "2001:db8::1"},
		{"MAIL_PUBLIC_IPV4": "300.1.1.1"},
		{"MAIL_PUBLIC_IPV6": "1.2.3.4"},
		{"ACME_EMAIL": ""},
		{"ACME_EMAIL": "no-at-sign"},
		{"ACME_EMAIL": "a@b.test", "COMPOSE_PROFILES": "mail"},
		{},
	}
	for _, v := range bad {
		if _, err := s.Set(context.Background(), v); !errors.Is(err, ErrInvalid) {
			t.Errorf("%v: err = %v, want ErrInvalid", v, err)
		}
	}
	after, _ := os.ReadFile(env)
	if string(before) != string(after) || len(*calls) != 0 {
		t.Error("an invalid request changed the file")
	}
}

func TestEmptyClearsAndNotLocal(t *testing.T) {
	s, env, _ := setup(t)
	if _, err := s.Set(context.Background(), map[string]string{"MAIL_HOSTNAME": "mail.example.com"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Set(context.Background(), map[string]string{"MAIL_HOSTNAME": ""}); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(env)
	if Parse(b)["MAIL_HOSTNAME"] != "" || !strings.Contains(string(b), "MAIL_HOSTNAME=\n") {
		t.Errorf("not cleared:\n%s", b)
	}
	v, err := s.Values()
	if err != nil || v["ACME_EMAIL"] != "admin@panel.test" || len(v) != len(Allowed) {
		t.Errorf("values = %v, %v", v, err)
	}
	remote := &Service{EnvFile: env}
	if _, err := remote.Set(context.Background(), map[string]string{"MAIL_HOSTNAME": "x.example.com"}); !errors.Is(err, ErrNotLocal) {
		t.Errorf("remote: %v", err)
	}
}

func TestMissingApplyScript(t *testing.T) {
	s, _, _ := setup(t)
	_ = os.Remove(filepath.Join(s.RepoDir, "deploy", "panel-env-apply.sh"))
	if _, err := s.Set(context.Background(), map[string]string{"MAIL_HOSTNAME": "mail.example.com"}); err == nil || !strings.Contains(err.Error(), "applying failed") {
		t.Errorf("err = %v", err)
	}
}

func TestParseAndUpdate(t *testing.T) {
	in := "A=1\nexport B=\"two\"\n# C=3\nA=4\n"
	m := Parse([]byte(in))
	if m["A"] != "4" || m["B"] != "two" || m["C"] != "" {
		t.Errorf("parse = %v", m)
	}
	out := string(Update([]byte(in), map[string]string{"A": "5", "D": "6"}))
	if out != "A=1\nexport B=\"two\"\n# C=3\nA=5\nD=6\n" {
		t.Errorf("update = %q", out)
	}
	// zonder afsluitende newline
	if got := string(Update([]byte("X=1"), map[string]string{"X": "2"})); got != "X=2\n" {
		t.Errorf("got %q", got)
	}
}
