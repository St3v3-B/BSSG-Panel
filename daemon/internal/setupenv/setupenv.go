// Package setupenv laat het panel een paar sleutels van panel.env wijzigen (installatiewizard, Admin >
// Instellingen): PUT /api/panel-env. Alleen op de lokale node (de machine met de panel-checkout).
//
//   - Allowlist: alleen de sleutels in Allowed (geen geheimen, geen PANEL_DOMAIN/NODE_DOMAIN).
//   - Validatie per sleutel; waarden zonder spaties, quotes, $, \ of backticks (compose en systemd lezen het bestand).
//   - Atomisch schrijven: tijdelijk bestand in dezelfde map, rechten 600, eigenaar overnemen, fsync, rename.
//     Commentaar, lege regels en de volgorde blijven; een ontbrekende sleutel komt achteraan.
//   - Toepassen: deploy/panel-env-apply.sh gedetacheerd via systemd-run (compose up -d van de betrokken diensten,
//     ook het panel zelf), zodat een herstart van panel of daemon het script niet afbreekt.
package setupenv

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	// ErrNotLocal: geen panel-checkout op deze node.
	ErrNotLocal = errors.New("panel.env can only be changed on the panel machine (PANEL_REPO_DIR)")
	// ErrInvalid: onbekende sleutel of ongeldige waarde.
	ErrInvalid = errors.New("invalid value")
)

var (
	hostRe  = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)
	emailRe = regexp.MustCompile(`^[^@\s"'\\$` + "`" + `]+@[a-z0-9.-]+\.[a-z]{2,63}$`)
	unsafe  = regexp.MustCompile(`[\s"'\\$` + "`" + `#]`)
)

// Validator controleert een nieuwe waarde; env is de rest van het bestand (bv. om domeinen te vergelijken).
type Validator func(v string, env map[string]string) error

// Allowed zijn de sleutels die het panel mag zetten, met hun validatie. Leeg = sleutel leegmaken.
var Allowed = map[string]Validator{
	"MAIL_HOSTNAME": func(v string, env map[string]string) error {
		if v == "" {
			return nil
		}
		if len(v) > 253 || !hostRe.MatchString(v) {
			return errors.New("not a valid host name (lowercase), e.g. mail.example.com")
		}
		if v == strings.ToLower(env["PANEL_DOMAIN"]) || v == strings.ToLower(env["NODE_DOMAIN"]) {
			return errors.New("must differ from PANEL_DOMAIN and NODE_DOMAIN")
		}
		return nil
	},
	"MAIL_PUBLIC_IPV4": func(v string, _ map[string]string) error {
		if v == "" {
			return nil
		}
		if a, err := netip.ParseAddr(v); err != nil || !a.Is4() {
			return errors.New("not an IPv4 address")
		}
		return nil
	},
	"MAIL_PUBLIC_IPV6": func(v string, _ map[string]string) error {
		if v == "" {
			return nil
		}
		if a, err := netip.ParseAddr(v); err != nil || !a.Is6() || a.Is4In6() || a.Zone() != "" {
			return errors.New("not an IPv6 address")
		}
		return nil
	},
	"ACME_EMAIL": func(v string, _ map[string]string) error {
		if v == "" {
			return errors.New("must not be empty (Caddy needs it for Let's Encrypt)")
		}
		if len(v) > 254 || !emailRe.MatchString(v) {
			return errors.New("not a valid email address")
		}
		return nil
	},
}

// Launcher start het toepassen gedetacheerd (tests vervangen dit).
type Launcher func(ctx context.Context, name string, args ...string) error

// Service schrijft panel.env.
type Service struct {
	EnvFile string // PANEL_ENV_FILE (standaard /etc/panel/panel.env)
	RepoDir string // PANEL_REPO_DIR: leeg = niet de lokale node
	Launch  Launcher
	Now     func() time.Time
	// OnChange krijgt de nieuwe waarden van de gewijzigde sleutels (de daemon herlaadt daarmee zijn eigen config).
	OnChange func(changed map[string]string)

	mu sync.Mutex
}

// Result is het antwoord van Set.
type Result struct {
	Changed  []string          `json:"changed"`
	Values   map[string]string `json:"values"`
	Applying bool              `json:"applying"`
}

// Enabled: alleen op de lokale node.
func (s *Service) Enabled() bool { return s.RepoDir != "" }

// Values geeft de huidige waarden van de toegestane sleutels.
func (s *Service) Values() (map[string]string, error) {
	if !s.Enabled() {
		return nil, ErrNotLocal
	}
	b, err := os.ReadFile(s.EnvFile)
	if err != nil {
		return nil, err
	}
	env := Parse(b)
	out := map[string]string{}
	for k := range Allowed {
		out[k] = env[k]
	}
	return out, nil
}

// Set valideert, schrijft atomisch en start het toepassen als er iets veranderde.
func (s *Service) Set(ctx context.Context, values map[string]string) (Result, error) {
	if !s.Enabled() {
		return Result{}, ErrNotLocal
	}
	if len(values) == 0 {
		return Result{}, fmt.Errorf("%w: no values", ErrInvalid)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := os.ReadFile(s.EnvFile)
	if err != nil {
		return Result{}, err
	}
	env := Parse(b)
	keys := make([]string, 0, len(values))
	for k := range values {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		v := strings.TrimSpace(values[k])
		if k == "MAIL_HOSTNAME" || k == "ACME_EMAIL" {
			v = strings.ToLower(v)
		}
		values[k] = v
		check, ok := Allowed[k]
		if !ok {
			return Result{}, fmt.Errorf("%w: %s may not be changed from the panel", ErrInvalid, k)
		}
		if unsafe.MatchString(v) {
			return Result{}, fmt.Errorf("%w: %s: no spaces, quotes, #, \\, $ or backticks", ErrInvalid, k)
		}
		if err := check(v, env); err != nil {
			return Result{}, fmt.Errorf("%w: %s: %s", ErrInvalid, k, err.Error())
		}
	}
	var changed []string
	for _, k := range keys {
		if cur, ok := env[k]; !ok || cur != values[k] {
			changed = append(changed, k)
		}
	}
	res := Result{Changed: changed, Values: map[string]string{}}
	if len(changed) > 0 {
		upd := map[string]string{}
		for _, k := range changed {
			upd[k] = values[k]
		}
		if err := WriteAtomic(s.EnvFile, Update(b, upd)); err != nil {
			return Result{}, err
		}
		if s.OnChange != nil {
			s.OnChange(upd)
		}
		if err := s.apply(ctx, changed); err != nil {
			return Result{}, fmt.Errorf("panel.env written, but applying failed: %w", err)
		}
		res.Applying = true
	}
	for k := range Allowed {
		if v, ok := values[k]; ok {
			res.Values[k] = v
		} else {
			res.Values[k] = env[k]
		}
	}
	return res, nil
}

func (s *Service) apply(ctx context.Context, changed []string) error {
	script := filepath.Join(s.RepoDir, "deploy", "panel-env-apply.sh")
	if st, err := os.Stat(script); err != nil || st.IsDir() {
		return fmt.Errorf("%s missing", script)
	}
	now := time.Now
	if s.Now != nil {
		now = s.Now
	}
	unit := "panel-env-apply-" + now().UTC().Format("20060102T150405Z")
	launch := s.Launch
	if launch == nil {
		launch = systemdRun
	}
	args := []string{"--unit", unit, "--collect", "--description=panel.env apply", "--working-directory=" + s.RepoDir,
		"--setenv=PANEL_ENV_FILE=" + s.EnvFile, script}
	args = append(args, changed...)
	return launch(ctx, "systemd-run", args...)
}

func systemdRun(ctx context.Context, name string, args ...string) error {
	cmd := execCommand(ctx, name, args...)
	var errb bytes.Buffer
	cmd.Stderr = &errb
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(errb.String()))
	}
	return nil
}

var lineRe = regexp.MustCompile(`^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$`)

// Parse leest KEY=waarde (laatste wint; omringende quotes weg; commentaar en lege regels overgeslagen).
func Parse(b []byte) map[string]string {
	out := map[string]string{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 64*1024), 1<<20)
	for sc.Scan() {
		m := lineRe.FindStringSubmatch(sc.Text())
		if m == nil {
			continue
		}
		v := strings.TrimSpace(m[2])
		if len(v) >= 2 && (v[0] == '"' && v[len(v)-1] == '"' || v[0] == '\'' && v[len(v)-1] == '\'') {
			v = v[1 : len(v)-1]
		}
		out[m[1]] = v
	}
	return out
}

// Update vervangt de waarde van elke sleutel op zijn (laatste) regel en laat de rest van het bestand staan;
// ontbrekende sleutels komen achteraan.
func Update(b []byte, values map[string]string) []byte {
	lines := strings.Split(string(b), "\n")
	trailingNL := strings.HasSuffix(string(b), "\n")
	if trailingNL {
		lines = lines[:len(lines)-1]
	}
	last := map[string]int{}
	for i, l := range lines {
		if m := lineRe.FindStringSubmatch(l); m != nil {
			last[m[1]] = i
		}
	}
	var missing []string
	for k, v := range values {
		if i, ok := last[k]; ok {
			lines[i] = k + "=" + v
		} else {
			missing = append(missing, k)
		}
	}
	sort.Strings(missing)
	for _, k := range missing {
		lines = append(lines, k+"="+values[k])
	}
	return []byte(strings.Join(lines, "\n") + "\n")
}

// WriteAtomic schrijft via een tijdelijk bestand in dezelfde map (rechten 600, eigenaar van het oude bestand).
func WriteAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".panel.env.*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmp)
		}
	}()
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if st, err := os.Stat(path); err == nil {
		if sys, ok := st.Sys().(*syscall.Stat_t); ok {
			_ = f.Chown(int(sys.Uid), int(sys.Gid))
		}
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	ok = true
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}
