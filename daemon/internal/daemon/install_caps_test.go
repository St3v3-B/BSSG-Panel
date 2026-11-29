package daemon

import (
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"panel/daemon/internal/engine"
	"panel/daemon/proxy"
)

// TestInstallContainerPrivileges (security-review punt 8): de install-container draait als root
// maar zonder standaard-capabilities (alleen CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID),
// met no-new-privileges, een PID-limiet, tini als init en op het eigen netwerk van de server.
func TestInstallContainerPrivileges(t *testing.T) {
	eng := engine.NewFake()
	var mu sync.Mutex
	var cfg *engine.ContainerConfig
	eng.Behavior = func(c *engine.FakeContainer) {
		if c.Config.Labels["panel.role"] == "install" {
			mu.Lock()
			cc := c.Config
			cfg = &cc
			mu.Unlock()
		}
		engine.DefaultBehavior(c)
	}
	h := newHarness(t, eng, proxy.NewFake(), nil, "", nil, "")
	const u = "0b7c2d1e-cccc-4222-8333-000000000003"
	sp := testSpec(u)
	sp["config_files"] = []any{}
	h.expect("POST", "/api/servers", sp, 202)
	h.waitState(u, "offline", 5*time.Second)
	mu.Lock()
	defer mu.Unlock()
	if cfg == nil {
		t.Fatal("geen install-container")
	}
	want := []string{"CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID"}
	if cfg.User != "0:0" || !slices.Equal(cfg.CapDrop, []string{"ALL"}) || !slices.Equal(cfg.CapAdd, want) {
		t.Fatalf("user/caps: %q drop=%v add=%v", cfg.User, cfg.CapDrop, cfg.CapAdd)
	}
	if !slices.Contains(cfg.SecurityOpt, "no-new-privileges") || cfg.Resources.PidsLimit <= 0 || !cfg.Init {
		t.Fatalf("securityopt/pids/init: %v %d %v", cfg.SecurityOpt, cfg.Resources.PidsLimit, cfg.Init)
	}
	if cfg.NetworkMode != "panel-site-"+u || len(cfg.Ports) != 0 || strings.Contains(strings.Join(cfg.CapAdd, ","), "NET_RAW") {
		t.Fatalf("netwerk/poorten: %q %v", cfg.NetworkMode, cfg.Ports)
	}
}
