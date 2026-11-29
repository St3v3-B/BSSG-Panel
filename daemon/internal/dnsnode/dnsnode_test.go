package dnsnode

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"panel/daemon/internal/engine"
)

const secret = "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LTEyMw==" // 32 bytes

func enabledCfg() RemoteConfig {
	return RemoteConfig{Enabled: true, Known: true, Hostname: "ns2.panel.test", Catalog: "catalog.invalid", Primaries: []string{"198.51.100.1", "2001:db8::1"},
		TSIG: &TSIG{Name: "panel-ns-node2-g1", Algorithm: "hmac-sha256", Secret: secret}}
}

func TestNormalizeAndRender(t *testing.T) {
	n, err := enabledCfg().Normalize()
	if err != nil {
		t.Fatal(err)
	}
	if n.Catalog != "catalog.invalid." || n.TSIG.Name != "panel-ns-node2-g1." || n.RRL.RateLimit != DefaultRateLimit || n.RRL.Slip != DefaultSlip {
		t.Fatalf("normalize: %+v %+v", n, n.TSIG)
	}
	conf := Render(n)
	for _, want := range []string{
		"address: [ 198.51.100.1@53, 2001:db8::1@53 ]", "key: panel-ns-node2-g1.", "secret: " + secret,
		"catalog-role: interpret", "catalog-template: member", "global-module: mod-rrl/rrl", "rate-limit: 200",
		`identity: ""`, `version: ""`, "action: notify", "domain: catalog.invalid.",
	} {
		if !strings.Contains(conf, want) {
			t.Errorf("knot.conf misses %q:\n%s", want, conf)
		}
	}
	// Geen uitgaande transfers: geen acl met action transfer.
	if strings.Contains(conf, "action: transfer") {
		t.Error("knot.conf allows outgoing transfers")
	}
}

func TestNormalizeRejectsInjection(t *testing.T) {
	bad := []func(*RemoteConfig){
		func(c *RemoteConfig) { c.Catalog = "catalog.invalid.\n  - domain: evil." },
		func(c *RemoteConfig) { c.Catalog = "a b." },
		func(c *RemoteConfig) { c.Primaries = nil },
		func(c *RemoteConfig) { c.Primaries = []string{"198.51.100.1@53"} },
		func(c *RemoteConfig) { c.Primaries = []string{"0.0.0.0"} },
		func(c *RemoteConfig) { c.Primaries = []string{"primary.test"} },
		func(c *RemoteConfig) { c.TSIG = nil },
		func(c *RemoteConfig) { c.TSIG.Name = "k1\nkey: x" },
		func(c *RemoteConfig) { c.TSIG.Algorithm = "hmac-md5" },
		func(c *RemoteConfig) { c.TSIG.Secret = "c2hvcnQ=" },
		func(c *RemoteConfig) { c.TSIG.Secret = secret + "\nx" },
	}
	for i, f := range bad {
		c := enabledCfg()
		tc := *c.TSIG
		c.TSIG = &tc
		f(&c)
		if _, err := c.Normalize(); !errors.Is(err, ErrInvalid) {
			t.Errorf("case %d accepted: %v", i, err)
		}
	}
	if _, err := (RemoteConfig{Enabled: false, Catalog: "\n"}).Normalize(); err != nil {
		t.Errorf("disabled config is not validated: %v", err)
	}
}

func TestParseZoneStatusAndSOA(t *testing.T) {
	out := "[catalog.invalid.] role: slave | serial: 1795977431 | catalog: interpret | refresh: +2h59m56s\n" +
		"[example.test.] role: slave | serial: 7 | catalog: catalog.invalid. | refresh: +2h59m56s | expiration: +6D23h59m56s\n" +
		"[new.test.] role: slave | serial: none | catalog: catalog.invalid. | refresh: pending\n" +
		"[old.test.] role: slave | serial: 3 | expiration: -12s\n"
	zs := ParseZoneStatus(out)
	if len(zs) != 4 {
		t.Fatalf("zones: %+v", zs)
	}
	if *zs[0].Serial != 1795977431 || zs[0].Catalog != "interpret" || *zs[0].Refresh != 2*time.Hour+59*time.Minute+56*time.Second {
		t.Errorf("catalog line: %+v", zs[0])
	}
	if *zs[1].Serial != 7 || *zs[1].Expiration != 6*24*time.Hour+23*time.Hour+59*time.Minute+56*time.Second {
		t.Errorf("member line: %+v", zs[1])
	}
	if zs[2].Serial != nil || zs[2].Refresh != nil {
		t.Errorf("not loaded: %+v", zs[2])
	}
	if *zs[3].Expiration != -12*time.Second {
		t.Errorf("expired: %+v", zs[3])
	}
	soa, ok := ParseSOA("[example.test.] example.test. 3600 SOA ns1.panel.test. hostmaster.example.test. 7 10800 3600 604800 3600\n")
	if !ok || soa.Serial != 7 || soa.Refresh != 3*time.Hour || soa.Expire != 7*24*time.Hour {
		t.Errorf("soa: %+v %v", soa, ok)
	}
	if _, ok := ParseSOA("error: (no such zone found)"); ok {
		t.Error("soa from an error")
	}
	l := ErrorLines("a info: x\n2026 error: [x.] refresh, remote 1.2.3.4@53, failed (connection refused)\nb warning: y\n", 1)
	if len(l) != 1 || !strings.Contains(l[0], "warning") {
		t.Errorf("error lines: %v", l)
	}
}

// fakePanel is het panel zonder HTTP.
type fakePanel struct {
	mu       sync.Mutex
	cfg      *RemoteConfig
	enroll   *RemoteConfig
	enrolls  []map[string]string
	reports  []State
	failConf error
}

func (p *fakePanel) DNSConfig(_ context.Context, out any) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.failConf != nil {
		return false, p.failConf
	}
	if p.cfg == nil {
		return false, nil
	}
	b, _ := json.Marshal(p.cfg)
	return true, json.Unmarshal(b, out)
}

func (p *fakePanel) DNSEnroll(_ context.Context, body, out any) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.enrolls = append(p.enrolls, body.(map[string]string))
	p.cfg = p.enroll
	b, _ := json.Marshal(p.enroll)
	return json.Unmarshal(b, out)
}

func (p *fakePanel) ReportDNS(_ context.Context, st any) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.reports = append(p.reports, st.(State))
	return nil
}

type harness struct {
	svc     *Service
	eng     *engine.Fake
	panel   *fakePanel
	mu      sync.Mutex
	scripts []string
	knotc   []string
	zones   string
}

func newHarness(t *testing.T) *harness {
	dir := t.TempDir()
	h := &harness{eng: engine.NewFake(), panel: &fakePanel{}}
	h.zones = "[catalog.invalid.] role: slave | serial: 5 | catalog: interpret | refresh: +2h59m56s\n" +
		"[example.test.] role: slave | serial: 7 | catalog: catalog.invalid. | refresh: +2h59m00s | expiration: +6D23h59m00s\n"
	h.eng.Behavior = func(c *engine.FakeContainer) {}
	h.eng.ExecHandler = func(id string, o engine.ExecOptions) (engine.ExecResult, error) {
		if o.User != "53:53" || o.Cmd[0] != "knotc" || o.Cmd[1] != "-s" {
			return engine.ExecResult{ExitCode: 1, Output: "bad exec"}, nil
		}
		args := strings.Join(o.Cmd[3:], " ")
		h.mu.Lock()
		h.knotc = append(h.knotc, args)
		zones := h.zones
		h.mu.Unlock()
		switch {
		case args == "status":
			return engine.ExecResult{Output: "Running"}, nil
		case args == "zone-status":
			return engine.ExecResult{Output: zones}, nil
		case strings.HasPrefix(args, "zone-read example.test. @ SOA"):
			return engine.ExecResult{Output: "[example.test.] example.test. 3600 SOA ns1. h. 7 10800 3600 604800 3600"}, nil
		case args == "reload":
			return engine.ExecResult{Output: "Reloaded"}, nil
		}
		return engine.ExecResult{ExitCode: 1, Output: "error: (no such zone found)"}, nil
	}
	h.svc = &Service{
		Opt: Options{ConfDir: filepath.Join(dir, "dns"), StateFile: filepath.Join(dir, "state", "dns.json"), Container: "panel-knot", Script: "/x/dns.sh", EnvFile: "/x/panel.env", ConfGID: -1},
		Eng: h.eng, Panel: h.panel, Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Script: func(ctx context.Context, env []string, name string, args ...string) (string, string, int, error) {
			h.mu.Lock()
			h.scripts = append(h.scripts, args[0])
			h.mu.Unlock()
			if name != "/x/dns.sh" || !strings.Contains(strings.Join(env, " "), "PANEL_ENV_FILE=/x/panel.env") {
				return "", "bad call", 1, nil
			}
			switch args[0] {
			case "enable":
				if _, err := os.Stat(filepath.Join(dir, "dns", "knot.conf")); err != nil {
					return "", "knot.conf is missing", 3, nil
				}
				if c := h.eng.Container("panel-knot"); c == nil {
					id, _ := h.eng.Create(ctx, engine.ContainerConfig{Name: "panel-knot"})
					_ = h.eng.Start(ctx, id)
				}
			case "disable":
				if c := h.eng.Container("panel-knot"); c != nil {
					_ = h.eng.Remove(ctx, c.ID)
				}
			}
			return "", "", 0, nil
		},
	}
	return h
}

func (h *harness) calls() ([]string, []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.scripts...), append([]string(nil), h.knotc...)
}

func TestServiceEnableReloadDisable(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	// Ouder panel zonder DNS-route: niets doen.
	if err := h.svc.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if s, _ := h.calls(); len(s) != 0 {
		t.Fatalf("scripts without config: %v", s)
	}
	c := enabledCfg()
	h.panel.cfg = &c
	if err := h.svc.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	conf := filepath.Join(h.svc.Opt.ConfDir, "knot.conf")
	st, err := os.Stat(conf)
	if err != nil || st.Mode().Perm() != 0o640 {
		t.Fatalf("knot.conf: %v %v", st, err)
	}
	if s, _ := h.calls(); strings.Join(s, ",") != "enable" {
		t.Fatalf("scripts: %v", s)
	}
	// Ongewijzigd en draaiend: geen script, geen reload.
	if err := h.svc.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if s, k := h.calls(); len(s) != 1 || strings.Contains(strings.Join(k, ","), "reload") {
		t.Fatalf("unchanged: scripts %v knotc %v", s, k)
	}
	// Nieuwe sleutel (rotatie): knot.conf herschreven en herladen, zonder herstart.
	c2 := enabledCfg()
	c2.TSIG = &TSIG{Name: "panel-ns-node2-g2", Algorithm: "hmac-sha256", Secret: "bmV3LXNlY3JldC1uZXctc2VjcmV0LW5ldy1zZWNyZXQ="}
	h.panel.cfg = &c2
	if err := h.svc.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(conf)
	if !strings.Contains(string(b), "panel-ns-node2-g2.") || strings.Contains(string(b), "g1.") {
		t.Fatalf("rotated conf:\n%s", b)
	}
	if s, k := h.calls(); len(s) != 1 || k[len(k)-1] != "reload" {
		t.Fatalf("rotate: scripts %v knotc %v", s, k)
	}

	// Status: zones met serial, laatste transfer en refresh (uit de expire-timer).
	now := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	h.svc.Now = func() time.Time { return now }
	s := h.svc.State(ctx)
	if !s.Enabled || !s.Running || !s.Configured || s.TSIGKey != "panel-ns-node2-g2." || len(s.Zones) != 2 {
		t.Fatalf("state: %+v", s)
	}
	z := s.Zones[1]
	if z.Name != "example.test." || *z.Serial != 7 || !z.LastTransferAt.Equal(now) || !z.LastRefreshAt.Equal(now.Add(-time.Minute)) || z.Error != nil {
		t.Fatalf("zone: %+v", z)
	}
	if !s.Zones[0].Catalog || s.Zones[0].LastRefreshAt != nil {
		t.Fatalf("catalog zone: %+v", s.Zones[0])
	}
	// Serial stijgt: nieuwe transfertijd; daarna onthouden over een herstart (state-bestand).
	h.mu.Lock()
	h.zones = strings.Replace(h.zones, "serial: 7", "serial: 8", 1)
	h.mu.Unlock()
	now = now.Add(5 * time.Minute)
	s = h.svc.State(ctx)
	if *s.Zones[1].Serial != 8 || !s.Zones[1].LastTransferAt.Equal(now) {
		t.Fatalf("after notify: %+v", s.Zones[1])
	}
	later := now
	now = now.Add(time.Hour)
	h2 := &Service{Opt: h.svc.Opt, Eng: h.eng, Panel: h.panel, Log: h.svc.Log, Now: func() time.Time { return now }}
	h2.cfg = h.svc.cfg
	if s := h2.State(ctx); !s.Zones[1].LastTransferAt.Equal(later) {
		t.Fatalf("transfer time not kept: %+v", s.Zones[1])
	}

	// Uit: dienst gestopt en het geheim van schijf.
	h.panel.cfg = &RemoteConfig{Enabled: false, Known: true}
	if err := h.svc.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(conf); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("knot.conf still there: %v", err)
	}
	if sc, _ := h.calls(); sc[len(sc)-1] != "disable" {
		t.Fatalf("scripts: %v", sc)
	}
	if s := h.svc.State(ctx); s.Enabled || s.Running || s.Configured {
		t.Fatalf("state after disable: %+v", s)
	}
	// Nog een keer uit: niets meer te doen.
	if err := h.svc.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if sc, _ := h.calls(); len(sc) != 2 {
		t.Fatalf("disable twice: %v", sc)
	}
}

func TestServiceEnrollAndErrors(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.svc.Opt.Enroll = true
	h.svc.Opt.PublicIPv4 = "192.0.2.20"
	c := enabledCfg()
	h.panel.cfg = &RemoteConfig{Enabled: false, Known: false}
	h.panel.enroll = &c
	if err := h.svc.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if len(h.panel.enrolls) != 1 || h.panel.enrolls[0]["ipv4"] != "192.0.2.20" {
		t.Fatalf("enroll: %v", h.panel.enrolls)
	}
	if sc, _ := h.calls(); strings.Join(sc, ",") != "enable" {
		t.Fatalf("scripts: %v", sc)
	}
	// Admin zet hem daarna uit (known): niet opnieuw aanmelden.
	h.panel.cfg = &RemoteConfig{Enabled: false, Known: true}
	if err := h.svc.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if len(h.panel.enrolls) != 1 {
		t.Fatalf("enrolled again: %v", h.panel.enrolls)
	}

	// Ongeldige configuratie van het panel: niet toepassen, fout in de status.
	bad := enabledCfg()
	bad.Primaries = []string{"not-an-ip"}
	h.panel.cfg = &bad
	if err := h.svc.Refresh(ctx); !errors.Is(err, ErrInvalid) {
		t.Fatalf("invalid config: %v", err)
	}
	if s := h.svc.State(ctx); s.Error == nil || !strings.Contains(*s.Error, "primary") {
		t.Fatalf("error not in state: %+v", s)
	}
	h.panel.failConf = errors.New("down")
	if err := h.svc.Refresh(ctx); !errors.Is(err, ErrPanel) {
		t.Fatalf("panel down: %v", err)
	}

	// Zonder dns.sh: duidelijke fout.
	h.panel.failConf = nil
	h.panel.cfg = &c
	h.svc.Opt.Script = ""
	if err := h.svc.Refresh(ctx); err == nil || !strings.Contains(err.Error(), "dns.sh") {
		t.Fatalf("no script: %v", err)
	}
}

func TestFindScript(t *testing.T) {
	d := t.TempDir()
	if FindScript("", filepath.Join(d, "nope"), d) != "" {
		t.Fatal("found a missing script")
	}
	_ = os.WriteFile(filepath.Join(d, "dns.sh"), []byte("#!/bin/sh\n"), 0o755)
	if FindScript("", d) != filepath.Join(d, "dns.sh") {
		t.Fatal("script not found")
	}
}
