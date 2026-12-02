package mail

import (
	"context"
	"encoding/json"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func mailReloads(fd *FakeDocker) int {
	n := 0
	for _, c := range fd.Calls() {
		if len(c.Argv) > 0 && c.Argv[0] == "mail-reload" {
			n++
		}
	}
	return n
}

// Geldig certificaat: één keer mail-reload per nieuw certificaat, nooit een Caddy-reload.
func TestCertWatchReloadsMailOnNewCertificate(t *testing.T) {
	h := newHarness(t)
	var kicks atomic.Int32
	h.s.CaddyReload = func(context.Context) error { kicks.Add(1); return nil }
	st := h.s.CertTick(context.Background())
	if !st.Valid || !st.Reloaded || st.Fingerprint == "" {
		t.Fatalf("first tick: %+v", st)
	}
	if n := mailReloads(h.fd); n != 1 {
		t.Fatalf("mail-reload calls = %d", n)
	}
	st = h.s.CertTick(context.Background())
	if st.Reloaded || mailReloads(h.fd) != 1 {
		t.Fatalf("same certificate must not reload again: %+v", st)
	}
	// Vernieuwd certificaat (andere sleutel/serienummer) op hetzelfde adres → weer reload.
	addr, pool := tlsServer(t, host, time.Now().Add(80*24*time.Hour))
	h.s.cfg.CaddyTLSAddr = addr
	h.s.Checks.TLSRoots = pool
	h.s.Checks.Dial = (&net.Dialer{}).DialContext
	if st = h.s.CertTick(context.Background()); !st.Reloaded {
		t.Fatalf("renewed certificate: %+v", st)
	}
	if kicks.Load() != 0 {
		t.Fatalf("caddy reloaded %d times with a valid certificate", kicks.Load())
	}
}

// Geen geldig certificaat: Caddy alleen laten herladen als de DNS (publieke resolver) hierheen wijst, met wachttijd.
func TestCertWatchKicksCaddyWithBackoff(t *testing.T) {
	h := newHarness(t)
	h.s.cfg.CaddyTLSAddr = "127.0.0.1:1" // niets luistert: geen certificaat
	h.s.Checks.Dial = (&net.Dialer{}).DialContext
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	h.s.Checks.Now = func() time.Time { return now }
	pub := &fakeResolver{host: map[string][]string{}}
	h.s.Checks.CertResolver = pub
	h.s.Checks.LocalIPs = func() []netip.Addr { return []netip.Addr{netip.MustParseAddr("10.0.0.5")} }
	var kicks atomic.Int32
	h.s.CaddyReload = func(context.Context) error { kicks.Add(1); return nil }

	// DNS ontbreekt nog: niets doen (geen vergeefse aanvraag bij Let's Encrypt).
	if st := h.s.CertTick(context.Background()); st.Valid || st.DNSOK || st.Kicked {
		t.Fatalf("no dns: %+v", st)
	}
	// DNS wijst naar een ander adres dan het bekende publieke IP: ook niet.
	h.s.cfg.PublicIPv4 = pubV4
	pub.host[host] = []string{"198.51.100.7"}
	if st := h.s.CertTick(context.Background()); st.DNSOK || st.Kicked {
		t.Fatalf("dns elsewhere: %+v", st)
	}
	// DNS klopt: meteen herladen.
	pub.host[host] = []string{pubV4}
	if st := h.s.CertTick(context.Background()); !st.DNSOK || !st.Kicked {
		t.Fatalf("dns ok: %+v", st)
	}
	// Binnen de wachttijd (2 min na de eerste) niet nog eens.
	now = now.Add(time.Minute)
	if st := h.s.CertTick(context.Background()); st.Kicked {
		t.Fatalf("kicked inside backoff: %+v", st)
	}
	now = now.Add(2 * time.Minute)
	if st := h.s.CertTick(context.Background()); !st.Kicked {
		t.Fatalf("not kicked after backoff: %+v", st)
	}
	// Tweede wachttijd is 5 min.
	now = now.Add(3 * time.Minute)
	if st := h.s.CertTick(context.Background()); st.Kicked {
		t.Fatal("kicked before 5 min")
	}
	// Handmatige controle (NudgeCert) zet de wachttijd terug op 2 min.
	h.s.NudgeCert()
	if st := h.s.CertTick(context.Background()); !st.Kicked {
		t.Fatal("nudge did not allow a kick after 3 min")
	}
	if kicks.Load() != 3 {
		t.Fatalf("kicks = %d", kicks.Load())
	}
	// Zonder Caddy-koppeling (HTTP_MODE=npm): nooit.
	h.s.CaddyReload = nil
	now = now.Add(time.Hour)
	if st := h.s.CertTick(context.Background()); st.Kicked {
		t.Fatal("kicked without CaddyReload")
	}
}

// Lokaal adres (geen NAT) telt ook als "wijst hierheen"; zonder bekend publiek IP ook elk publiek adres.
func TestHostPointsHere(t *testing.T) {
	h := newHarness(t)
	pub := &fakeResolver{host: map[string][]string{host: {"10.0.0.5"}}}
	e := h.s.env()
	e.CertResolver = pub
	e.LocalIPs = func() []netip.Addr { return []netip.Addr{netip.MustParseAddr("10.0.0.5")} }
	if !h.s.hostPointsHere(context.Background(), &e, host) {
		t.Fatal("local address")
	}
	pub.host[host] = []string{"198.51.100.7"}
	if !h.s.hostPointsHere(context.Background(), &e, host) {
		t.Fatal("public address without configured public IP")
	}
	pub.host[host] = []string{"127.0.1.1"}
	if h.s.hostPointsHere(context.Background(), &e, host) {
		t.Fatal("loopback must not count")
	}
}

func TestSystemHostInfo(t *testing.T) {
	dir := t.TempDir()
	hosts := filepath.Join(dir, "hosts")
	if err := os.WriteFile(hosts, []byte("127.0.0.1 localhost\n127.0.1.1 mail.panel.test mail # installer\n203.0.113.10 other.example\n::1 localhost ip6-localhost\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	e := CheckEnv{HostsFile: hosts, SysHostname: func() (string, error) { return "Mail.Panel.Test.", nil }}
	got := systemHostInfo(e, host)
	if got["hostname"] != host || got["hosts_read"] != true {
		t.Fatalf("got %v", got)
	}
	raw, _ := json.Marshal(got["hosts"])
	b := string(raw)
	if b != `[{"ip":"127.0.1.1","names":["mail.panel.test","mail"]}]` {
		t.Fatalf("hosts = %s", b)
	}
	// Ontbrekend bestand: hosts_read=false, geen fout.
	e.HostsFile = filepath.Join(dir, "missing")
	if got := systemHostInfo(e, host); got["hosts_read"] != false {
		t.Fatalf("got %v", got)
	}
}
