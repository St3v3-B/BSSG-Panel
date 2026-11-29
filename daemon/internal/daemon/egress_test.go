package daemon

import (
	"context"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"panel/daemon/internal/config"
	"panel/daemon/internal/egress"
	"panel/daemon/internal/engine"
	"panel/daemon/proxy"
)

// recIPT is een nep-iptables: onthoudt de laatste restore en of de sprongen gezet zijn.
type recIPT struct {
	mu      sync.Mutex
	restore string
	jumps   int
}

func (r *recIPT) run(_ context.Context, stdin, name string, args ...string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if name == "iptables-restore" {
		r.restore = stdin
		return "", nil
	}
	switch args[2] {
	case "-C":
		if r.jumps < 2 {
			return "", os.ErrNotExist
		}
	case "-I":
		r.jumps++
	}
	return "", nil
}

func (r *recIPT) get() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.restore
}

// TestEgressWiring: de daemon zet het filter bij de start (vóór Recover) en schrijft de marker;
// AllowEgress voor een LAN-adres geeft een tijdelijke regel voor het subnet van de server.
func TestEgressWiring(t *testing.T) {
	eng := engine.NewFake()
	ipt := &recIPT{}
	pool := netip.MustParsePrefix("10.252.0.0/16")
	fw := egress.New(egress.Config{Enabled: true, Pool: pool, Instance: "unit"}, ipt.run, nil)
	h := newHarnessWith(t, eng, proxy.NewFake(), nil, "", nil, "", func(_ *config.Config, d *Deps) { d.Egress = fw })
	if !strings.Contains(ipt.get(), "-A PANEL-EGRESS-unit -m addrtype --dst-type LOCAL -j REJECT") || ipt.jumps != 2 {
		t.Fatalf("filter niet gezet: jumps=%d\n%s", ipt.jumps, ipt.get())
	}
	if _, err := os.Stat(filepath.Join(h.cfg.DataDir, "state", "egress-filter")); err != nil {
		t.Fatal("marker ontbreekt:", err)
	}
	const u = "0b7c2d1e-dddd-4222-8333-000000000004"
	sp := testSpec(u)
	sp["config_files"] = []any{}
	h.expect("POST", "/api/servers", sp, 202)
	h.waitState(u, "offline", 5*time.Second)
	sub := eng.Network("panel-site-" + u).Subnet
	rel := h.d.Manager().AllowEgress(context.Background(), u, "192.168.2.20:9000", 443)
	want := "-A PANEL-EGRESS-unit -s " + sub.String() + " -d 192.168.2.20/32 -p tcp -m tcp --dport 9000 -j RETURN"
	if !strings.Contains(ipt.get(), want) {
		t.Fatalf("tijdelijke regel ontbreekt (%s):\n%s", want, ipt.get())
	}
	rel()
	if strings.Contains(ipt.get(), "192.168.2.20") {
		t.Fatal("tijdelijke regel niet weg")
	}
	// Host zonder poort krijgt de standaardpoort; een publiek adres geeft geen regel.
	rel = h.d.Manager().AllowEgress(context.Background(), u, "10.9.8.7", 3306)
	if !strings.Contains(ipt.get(), "-d 10.9.8.7/32 -p tcp -m tcp --dport 3306") {
		t.Fatalf("standaardpoort:\n%s", ipt.get())
	}
	rel()
	before := ipt.get()
	h.d.Manager().AllowEgress(context.Background(), u, "203.0.113.9:443", 443)()
	if ipt.get() != before {
		t.Fatal("regel voor een publiek adres")
	}
}

// TestEgressNotWithFakeEngine: zonder echte Docker (en zonder Deps.Egress) raakt de daemon iptables niet.
func TestEgressNotWithFakeEngine(t *testing.T) {
	h := newHarnessWith(t, engine.NewFake(), proxy.NewFake(), nil, "", nil, "", func(c *config.Config, _ *Deps) { c.Egress.Enabled = true })
	if h.d.egress != nil {
		t.Fatal("filter met de fake engine")
	}
}
