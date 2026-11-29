// Package pdns zet de eigen DNS-server van het panel (compose-profiel dns: PowerDNS + dnsdist, docs/dns.md) aan of uit
// via deploy/dns-primary.sh in de panel-checkout. Alleen op de lokale node (die heeft de checkout en de compose-stack). De
// daemon raakt de containers verder niet aan; het panel praat zelf met de PowerDNS-API.
package pdns

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

var (
	// ErrNotConfigured: PDNS_API_KEY of PDNS_DB_PASSWORD ontbreekt (exitcode 3).
	ErrNotConfigured = errors.New("dns_not_configured")
	// ErrPortInUse: iets anders luistert al op poort 53 (exitcode 4).
	ErrPortInUse = errors.New("port_53_in_use")
	// ErrNoScript: geen panel-checkout of deploy/dns-primary.sh ontbreekt.
	ErrNoScript = errors.New("dns-primary.sh not available")
)

// Runner voert een programma uit met extra omgeving (tests vervangen hem).
type Runner func(ctx context.Context, env []string, name string, args ...string) (stdout, stderr string, code int, err error)

// Exec is de echte Runner.
func Exec(ctx context.Context, env []string, name string, args ...string) (string, string, int, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), env...)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return out.String(), errb.String(), ee.ExitCode(), nil
	}
	if err != nil {
		return out.String(), errb.String(), -1, err
	}
	return out.String(), errb.String(), 0, nil
}

// Service draait deploy/dns-primary.sh.
type Service struct {
	RepoDir string
	EnvFile string
	Run     Runner
	mu      sync.Mutex
}

func (s *Service) script() (string, error) {
	if s.RepoDir == "" {
		return "", ErrNoScript
	}
	p := filepath.Join(s.RepoDir, "deploy", "dns-primary.sh")
	if st, err := os.Stat(p); err != nil || st.IsDir() {
		return "", fmt.Errorf("%w: %s missing", ErrNoScript, p)
	}
	return p, nil
}

func tail(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 500 {
		s = s[len(s)-500:]
	}
	return s
}

func (s *Service) run(ctx context.Context, action string, timeout time.Duration) error {
	p, err := s.script()
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// Los van de HTTP-aanvraag: een afgebroken verbinding laat het script niet halverwege stoppen.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeout)
	defer cancel()
	run := s.Run
	if run == nil {
		run = Exec
	}
	env := []string{}
	if s.EnvFile != "" {
		env = append(env, "PANEL_ENV_FILE="+s.EnvFile)
	}
	_, stderr, code, err := run(ctx, env, p, action)
	switch {
	case err != nil:
		return fmt.Errorf("dns-primary.sh %s: %w", action, err)
	case code == 3:
		return fmt.Errorf("%w: %s", ErrNotConfigured, tail(stderr))
	case code == 4:
		return fmt.Errorf("%w: %s", ErrPortInUse, tail(stderr))
	case code != 0:
		return fmt.Errorf("dns-primary.sh %s exited with %d: %s", action, code, tail(stderr))
	}
	return nil
}

// Enable: `deploy/dns-primary.sh enable` (profiel dns aan, pdns + dnsdist starten; kan minuten duren bij een pull).
func (s *Service) Enable(ctx context.Context) error { return s.run(ctx, "enable", 10*time.Minute) }

// Disable: `deploy/dns-primary.sh disable` (containers stoppen; de zones blijven in de database).
func (s *Service) Disable(ctx context.Context) error { return s.run(ctx, "disable", 3*time.Minute) }
