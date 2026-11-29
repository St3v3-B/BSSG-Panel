package dnsnode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"panel/daemon/internal/engine"
)

// Panel is het deel van de panel-client dat de secundaire gebruikt.
type Panel interface {
	DNSConfig(ctx context.Context, out any) (found bool, err error)
	DNSEnroll(ctx context.Context, body, out any) error
	ReportDNS(ctx context.Context, st any) error
}

// ScriptRunner voert deploy/dns.sh uit (tests vervangen hem).
type ScriptRunner func(ctx context.Context, env []string, name string, args ...string) (stdout, stderr string, code int, err error)

// ExecScript is de echte ScriptRunner.
func ExecScript(ctx context.Context, env []string, name string, args ...string) (string, string, int, error) {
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

// Options van de dienst (uit de daemonconfig).
type Options struct {
	// ConfDir: map met knot.conf, in de container /config (standaard $DATA_DIR/dns).
	ConfDir string
	// StateFile: serial-historie per zone ($DATA_DIR/state/dns.json), voor "laatste transfer".
	StateFile string
	// Container: naam van de Knot-container (DNS_CONTAINER, standaard panel-knot).
	Container string
	// Script: pad naar deploy/dns.sh (leeg = geen compose op deze machine; aan/uit kan dan niet).
	Script  string
	EnvFile string
	// Enroll (DNS_SECONDARY=1): bij de start aanmelden als secundaire als het panel deze node nog niet kent.
	Enroll     bool
	PublicIPv4 string
	PublicIPv6 string
	// ConfGID: groep van knot.conf (uid/gid van knotd in de container, 53). -1 = niet chownen (tests).
	ConfGID int
}

// ZoneState is één zone in de statusmelding (openapi.yaml, DnsZoneState).
type ZoneState struct {
	Name           string     `json:"name"`
	Serial         *int64     `json:"serial"`
	Catalog        bool       `json:"catalog,omitempty"`
	LastTransferAt *time.Time `json:"last_transfer_at"`
	LastRefreshAt  *time.Time `json:"last_refresh_at"`
	ExpiresInS     *int64     `json:"expires_in_s"`
	Error          *string    `json:"error"`
}

// State is GET /api/dns en de body van POST /api/remote/dns/status.
type State struct {
	Enabled    bool        `json:"enabled"`
	Configured bool        `json:"configured"`
	Running    bool        `json:"running"`
	TSIGKey    string      `json:"tsig_key_name,omitempty"`
	Catalog    string      `json:"catalog,omitempty"`
	Primaries  []string    `json:"primaries,omitempty"`
	Error      *string     `json:"error"`
	Zones      []ZoneState `json:"zones"`
	Errors     []string    `json:"errors"`
	CheckedAt  time.Time   `json:"checked_at"`
}

type seen struct {
	Serial int64     `json:"serial"`
	At     time.Time `json:"at"`
}

// Service is de secundaire nameserver van deze node.
type Service struct {
	Opt    Options
	Eng    engine.Engine
	Panel  Panel
	Script ScriptRunner
	Log    *slog.Logger
	Now    func() time.Time

	opMu     sync.Mutex // één Apply tegelijk
	mu       sync.Mutex
	cfg      RemoteConfig // laatst toegepaste (genormaliseerde) configuratie
	applyErr string
	enrolled bool
	seen     map[string]seen
	soa      map[string]SOA // SOA-timers per zone, per serial gecachet
	logErrs  []string
	logAt    time.Time
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Service) confPath() string { return filepath.Join(s.Opt.ConfDir, "knot.conf") }

const sock = "/rundir/knot.sock"

func (s *Service) knotc(ctx context.Context, args ...string) (string, error) {
	r, err := s.Eng.Exec(ctx, s.Opt.Container, engine.ExecOptions{Cmd: append([]string{"knotc", "-s", sock}, args...), User: "53:53", MaxOutput: 8 << 20})
	if err != nil {
		return "", err
	}
	if r.ExitCode != 0 {
		return r.Output, fmt.Errorf("knotc %s: %s", strings.Join(args, " "), trim(r.Output))
	}
	return r.Output, nil
}

func trim(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 400 {
		s = s[len(s)-400:]
	}
	return s
}

// running: de container bestaat, draait en knotd antwoordt.
func (s *Service) running(ctx context.Context) bool {
	c, err := s.Eng.Inspect(ctx, s.Opt.Container)
	if err != nil || !c.Running {
		return false
	}
	_, err = s.knotc(ctx, "status")
	return err == nil
}

func (s *Service) exists(ctx context.Context) bool {
	_, err := s.Eng.Inspect(ctx, s.Opt.Container)
	return err == nil
}

func (s *Service) script(ctx context.Context, action string) error {
	if s.Opt.Script == "" {
		return errors.New("deploy/dns.sh not found on this node (NODE_COMPOSE_DIR)")
	}
	run := s.Script
	if run == nil {
		run = ExecScript
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Minute)
	defer cancel()
	env := []string{"PANEL_ENV_FILE=" + s.Opt.EnvFile, "DNS_CONF_DIR=" + s.Opt.ConfDir, "DNS_CONTAINER=" + s.Opt.Container}
	_, stderr, code, err := run(ctx, env, s.Opt.Script, action)
	if err != nil {
		return fmt.Errorf("dns.sh %s: %w", action, err)
	}
	if code != 0 {
		return fmt.Errorf("dns.sh %s exited with %d: %s", action, code, trim(stderr))
	}
	return nil
}

// writeConf schrijft knot.conf atomisch (0640, groep ConfGID); true als de inhoud wijzigde.
func (s *Service) writeConf(content string) (bool, error) {
	p := s.confPath()
	if old, err := os.ReadFile(p); err == nil && string(old) == content {
		return false, nil
	}
	if err := os.MkdirAll(s.Opt.ConfDir, 0o750); err != nil {
		return false, err
	}
	tmp, err := os.CreateTemp(s.Opt.ConfDir, ".knot.conf.*")
	if err != nil {
		return false, err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.WriteString(content); err != nil {
		tmp.Close()
		return false, err
	}
	if err := tmp.Close(); err != nil {
		return false, err
	}
	if err := os.Chmod(tmp.Name(), 0o640); err != nil {
		return false, err
	}
	if s.Opt.ConfGID >= 0 {
		if err := os.Chown(tmp.Name(), 0, s.Opt.ConfGID); err != nil {
			return false, err
		}
		_ = os.Chown(s.Opt.ConfDir, 0, s.Opt.ConfGID)
	}
	return true, os.Rename(tmp.Name(), p)
}

// ErrPanel: de configuratie kon niet bij het panel opgehaald worden.
var ErrPanel = errors.New("dns config from panel")

// Refresh haalt de configuratie bij het panel (en meldt zich aan bij DNS_SECONDARY=1) en past hem toe.
func (s *Service) Refresh(ctx context.Context) error {
	var c RemoteConfig
	found, err := s.Panel.DNSConfig(ctx, &c)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrPanel, err)
	}
	if !found {
		return nil // ouder panel zonder DNS: niets aanraken
	}
	s.mu.Lock()
	enroll := s.Opt.Enroll && !c.Known && !s.enrolled
	s.mu.Unlock()
	if enroll {
		var e RemoteConfig
		body := map[string]string{}
		if s.Opt.PublicIPv4 != "" {
			body["ipv4"] = s.Opt.PublicIPv4
		}
		if s.Opt.PublicIPv6 != "" {
			body["ipv6"] = s.Opt.PublicIPv6
		}
		if err := s.Panel.DNSEnroll(ctx, body, &e); err != nil {
			s.Log.Warn("dns: enrolling as secondary nameserver failed", "err", err)
		} else {
			s.mu.Lock()
			s.enrolled = true
			s.mu.Unlock()
			c = e
			s.Log.Info("dns: enrolled as secondary nameserver", "hostname", c.Hostname)
		}
	}
	return s.Apply(ctx, c)
}

// Apply zet de dienst in de toestand van c.
func (s *Service) Apply(ctx context.Context, c RemoteConfig) error {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	err := s.apply(ctx, c)
	s.mu.Lock()
	if err != nil {
		s.applyErr = trim(err.Error())
	} else {
		s.applyErr = ""
	}
	s.mu.Unlock()
	return err
}

func (s *Service) apply(ctx context.Context, c RemoteConfig) error {
	if !c.Enabled {
		s.mu.Lock()
		s.cfg = RemoteConfig{}
		s.mu.Unlock()
		_, statErr := os.Stat(s.confPath())
		if s.exists(ctx) {
			if err := s.script(ctx, "disable"); err != nil {
				return err
			}
			s.Log.Info("dns: secondary nameserver stopped")
		}
		if statErr == nil {
			// Zonder de dienst hoort het TSIG-geheim niet meer op schijf.
			if err := os.Remove(s.confPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		return nil
	}
	n, err := c.Normalize()
	if err != nil {
		return err
	}
	changed, err := s.writeConf(Render(n))
	if err != nil {
		return fmt.Errorf("write knot.conf: %w", err)
	}
	s.mu.Lock()
	s.cfg = n
	s.mu.Unlock()
	if !s.running(ctx) {
		if err := s.script(ctx, "enable"); err != nil {
			return err
		}
		s.Log.Info("dns: secondary nameserver started", "catalog", n.Catalog, "primaries", n.Primaries)
		return nil
	}
	if changed {
		if _, err := s.knotc(ctx, "reload"); err != nil {
			return err
		}
		s.Log.Info("dns: configuration reloaded", "key", n.TSIG.Name)
	}
	return nil
}

func (s *Service) loadSeen() {
	if s.seen != nil {
		return
	}
	s.seen = map[string]seen{}
	if b, err := os.ReadFile(s.Opt.StateFile); err == nil {
		_ = json.Unmarshal(b, &s.seen)
	}
}

func (s *Service) saveSeen() {
	if s.Opt.StateFile == "" {
		return
	}
	b, _ := json.Marshal(s.seen)
	_ = os.MkdirAll(filepath.Dir(s.Opt.StateFile), 0o750)
	tmp := s.Opt.StateFile + ".tmp"
	if os.WriteFile(tmp, b, 0o640) == nil {
		_ = os.Rename(tmp, s.Opt.StateFile)
	}
}

// State verzamelt de toestand: zones met serial, laatste transfer en refresh, en recente fouten.
func (s *Service) State(ctx context.Context) State {
	s.mu.Lock()
	cfg := s.cfg
	applyErr := s.applyErr
	s.mu.Unlock()
	st := State{Enabled: cfg.Enabled, Zones: []ZoneState{}, Errors: []string{}, CheckedAt: s.now().UTC()}
	if applyErr != "" {
		st.Error = &applyErr
	}
	if _, err := os.Stat(s.confPath()); err == nil {
		st.Configured = true
	}
	if cfg.Enabled {
		st.Catalog, st.Primaries = cfg.Catalog, cfg.Primaries
		if cfg.TSIG != nil {
			st.TSIGKey = cfg.TSIG.Name
		}
	}
	if !s.exists(ctx) {
		return st
	}
	out, err := s.knotc(ctx, "zone-status")
	if err != nil {
		if st.Error == nil {
			e := trim(err.Error())
			st.Error = &e
		}
		return st
	}
	st.Running = true
	now := s.now().UTC()
	s.mu.Lock()
	s.loadSeen()
	if s.soa == nil {
		s.soa = map[string]SOA{}
	}
	s.mu.Unlock()
	dirty := false
	for _, z := range ParseZoneStatus(out) {
		zs := ZoneState{Name: z.Name, Serial: z.Serial, Catalog: z.Catalog == "interpret" || z.Name == cfg.Catalog}
		if z.Serial == nil {
			e := "not loaded: no successful transfer from the primary yet"
			zs.Error = &e
		} else {
			s.mu.Lock()
			prev, ok := s.seen[z.Name]
			if !ok || prev.Serial != *z.Serial {
				prev = seen{Serial: *z.Serial, At: now}
				s.seen[z.Name] = prev
				dirty = true
			}
			soa, cached := s.soa[z.Name]
			s.mu.Unlock()
			at := prev.At
			zs.LastTransferAt = &at
			if !cached || soa.Serial != *z.Serial {
				if o, err := s.knotc(ctx, "zone-read", z.Name, "@", "SOA"); err == nil {
					if p, ok := ParseSOA(o); ok {
						soa, cached = p, true
						s.mu.Lock()
						s.soa[z.Name] = p
						s.mu.Unlock()
					}
				}
			}
			if z.Expiration != nil {
				sec := int64(*z.Expiration / time.Second)
				zs.ExpiresInS = &sec
				if cached && soa.Expire > 0 {
					// De expire-timer begint opnieuw bij elke geslaagde SOA-controle bij de primaire.
					r := now.Add(*z.Expiration - soa.Expire).Truncate(time.Second)
					zs.LastRefreshAt = &r
				}
				if *z.Expiration <= 0 {
					e := "expired: the primary has not answered for longer than the SOA expire time"
					zs.Error = &e
				}
			}
		}
		st.Zones = append(st.Zones, zs)
	}
	sort.Slice(st.Zones, func(i, j int) bool { return st.Zones[i].Name < st.Zones[j].Name })
	s.mu.Lock()
	if dirty {
		// Zones die verdwenen zijn vergeten.
		keep := map[string]bool{}
		for _, z := range st.Zones {
			keep[z.Name] = true
		}
		for k := range s.seen {
			if !keep[k] {
				delete(s.seen, k)
				delete(s.soa, k)
			}
		}
		s.saveSeen()
	}
	// Logregels hooguit elke 5 minuten (de hele containerlog lezen is niet gratis).
	if s.logAt.IsZero() || now.Sub(s.logAt) >= 5*time.Minute {
		s.logAt = now
		s.mu.Unlock()
		lines := s.readLogErrors(ctx)
		s.mu.Lock()
		s.logErrs = lines
	}
	st.Errors = append(st.Errors, s.logErrs...)
	s.mu.Unlock()
	return st
}

func (s *Service) readLogErrors(ctx context.Context) []string {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	rc, err := s.Eng.Logs(ctx, s.Opt.Container, false)
	if err != nil {
		return nil
	}
	defer rc.Close()
	b, _ := io.ReadAll(io.LimitReader(rc, 32<<20))
	if len(b) > 1<<20 {
		b = b[len(b)-1<<20:]
	}
	return ErrorLines(string(b), 20)
}

// Report stuurt de toestand naar het panel.
func (s *Service) Report(ctx context.Context) error {
	return s.Panel.ReportDNS(ctx, s.State(ctx))
}

// Loop: bij de start en elke interval de configuratie ophalen en toepassen, en de toestand melden zolang er een
// secundaire is (of net was).
func (s *Service) Loop(stop <-chan struct{}, interval time.Duration) {
	if interval <= 0 {
		interval = time.Minute
	}
	first := true
	wasOn := false
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
		if err := s.Refresh(ctx); err != nil && (first || !errors.Is(err, ErrInvalid)) {
			s.Log.Warn("dns: applying the configuration from the panel failed", "err", err)
		}
		s.mu.Lock()
		on := s.cfg.Enabled
		s.mu.Unlock()
		if on || wasOn {
			rctx, rcancel := context.WithTimeout(ctx, 30*time.Second)
			if err := s.Report(rctx); err != nil {
				s.Log.Debug("dns: status to panel failed", "err", err)
			}
			rcancel()
		}
		wasOn = on
		cancel()
		first = false
		select {
		case <-stop:
			return
		case <-time.After(interval):
		}
	}
}

// FindScript zoekt deploy/dns.sh: NODE_COMPOSE_DIR, dan /opt/panel-node (join.sh), dan PANEL_REPO_DIR/deploy.
func FindScript(dirs ...string) string {
	for _, d := range dirs {
		if d == "" {
			continue
		}
		p := filepath.Join(d, "dns.sh")
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}
