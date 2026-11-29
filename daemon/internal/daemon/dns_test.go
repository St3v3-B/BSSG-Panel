package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"panel/daemon/internal/config"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/testpanel"
)

// Secundaire nameserver: de daemon haalt de configuratie bij het panel, schrijft knot.conf, start de dienst met
// dns.sh, meldt de zones (POST /api/remote/dns/status) en geeft zijn toestand op GET /api/dns.
func TestDNSSecondaryEndToEnd(t *testing.T) {
	p := testpanel.New(nodeToken, "node1.test")
	t.Cleanup(p.Close)
	cfg := map[string]any{"enabled": true, "known": true, "hostname": "ns2.panel.test", "catalog": "catalog.invalid.", "primaries": []string{"198.51.100.1"},
		"tsig": map[string]string{"name": "panel-ns-node2-g1.", "algorithm": "hmac-sha256", "secret": "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LTEyMw=="}}
	p.SetDNS(cfg)
	eng := engine.NewFake()
	eng.Behavior = func(c *engine.FakeContainer) {}
	eng.ExecHandler = func(id string, o engine.ExecOptions) (engine.ExecResult, error) {
		switch strings.Join(o.Cmd[3:], " ") {
		case "status", "reload":
			return engine.ExecResult{}, nil
		case "zone-status":
			return engine.ExecResult{Output: "[example.test.] role: slave | serial: 9 | catalog: catalog.invalid. | expiration: +6D23h00m00s\n"}, nil
		}
		return engine.ExecResult{ExitCode: 1, Output: "error"}, nil
	}
	var mu sync.Mutex
	var scripts []string
	gid := -1
	h := newHarnessWith(t, eng, nil, p, "", nil, "", func(c *config.Config, d *Deps) {
		c.DNS.Container = "panel-knot"
		d.DNSScriptPath = "/opt/panel-node/dns.sh"
		d.DNSConfGID = &gid
		d.DNSInterval = 50 * time.Millisecond
		d.DNSScript = func(ctx context.Context, env []string, name string, args ...string) (string, string, int, error) {
			mu.Lock()
			scripts = append(scripts, args[0])
			mu.Unlock()
			if args[0] == "enable" && eng.Container("panel-knot") == nil {
				id, _ := eng.Create(ctx, engine.ContainerConfig{Name: "panel-knot"})
				_ = eng.Start(ctx, id)
			}
			if args[0] == "disable" {
				if c := eng.Container("panel-knot"); c != nil {
					_ = eng.Remove(ctx, c.ID)
				}
			}
			return "", "", 0, nil
		}
	})
	conf := filepath.Join(h.cfg.DataDir, "dns", "knot.conf")
	deadline := time.Now().Add(5 * time.Second)
	for len(p.Calls("/api/remote/dns/status")) == 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	calls := p.Calls("/api/remote/dns/status")
	if len(calls) == 0 {
		t.Fatal("no dns status report")
	}
	b, err := os.ReadFile(conf)
	if err != nil || !strings.Contains(string(b), "panel-ns-node2-g1.") {
		t.Fatalf("knot.conf: %v\n%s", err, b)
	}
	zs, _ := calls[0].Body["zones"].([]any)
	if calls[0].Body["running"] != true || len(zs) != 1 || zs[0].(map[string]any)["serial"].(float64) != 9 {
		t.Fatalf("report: %v", calls[0].Body)
	}
	var st map[string]any
	h.expect("GET", "/api/dns", nil, 200).json(t, &st)
	if st["enabled"] != true || st["running"] != true || st["tsig_key_name"] != "panel-ns-node2-g1." {
		t.Fatalf("GET /api/dns: %v", st)
	}
	if strings.Contains(string(h.expect("GET", "/api/dns", nil, 200).Body), "c2VjcmV0") {
		t.Fatal("TSIG secret in GET /api/dns")
	}
	// Uit in het panel + refresh: dienst weg, knot.conf weg.
	p.SetDNS(map[string]any{"enabled": false, "known": true})
	h.expect("POST", "/api/dns/refresh", nil, 200).json(t, &st)
	if st["enabled"] != false || st["running"] != false {
		t.Fatalf("after disable: %v", st)
	}
	if _, err := os.Stat(conf); !os.IsNotExist(err) {
		t.Fatalf("knot.conf still there: %v", err)
	}
	mu.Lock()
	got := strings.Join(scripts, ",")
	mu.Unlock()
	if !strings.HasPrefix(got, "enable") || !strings.Contains(got, "disable") {
		t.Fatalf("scripts: %s", got)
	}
	// Ongeldige configuratie: 500 dns_apply_failed.
	bad := map[string]any{"enabled": true, "known": true, "primaries": []string{"x"}, "tsig": cfg["tsig"]}
	p.SetDNS(bad)
	h.expect("POST", "/api/dns/refresh", nil, 500)
}

// NODE_ROLE=dns: lichte modus. Systeem, statistieken, DNS en updates werken; servers, routes, databases en mail
// geven 409 node_dns_only (zonder token gewoon 401); geen SFTP; de hello meldt de rol.
func TestDNSOnlyNode(t *testing.T) {
	p := testpanel.New(nodeToken, "node1.test")
	t.Cleanup(p.Close)
	h := newHarnessWith(t, engine.NewFake(), nil, p, "", nil, "", func(c *config.Config, d *Deps) {
		c.Role = "dns"
		c.SFTPPort = 2022
	})
	h.expect("GET", "/api/system", nil, 200)
	h.expect("GET", "/api/dns", nil, 200)
	for _, path := range []string{"/api/servers", "/api/routes", "/api/db/status", "/api/mail/status", "/api/npm", "/api/relay"} {
		r := h.expect("GET", path, nil, 409)
		if !strings.Contains(string(r.Body), "node_dns_only") {
			t.Fatalf("%s: %s", path, r.Body)
		}
	}
	h.expect("POST", "/api/servers", testSpec(u1), 409)
	if r := h.doTok("GET", "/api/servers", nil, "wrong"); r.Code != 401 {
		t.Fatalf("without token: %d", r.Code)
	}
	if h.d.SFTPAddr() != "" {
		t.Fatal("SFTP runs on a DNS-only node")
	}
	deadline := time.Now().Add(5 * time.Second)
	for len(p.Calls("/api/remote/node/hello")) == 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	hello := p.Calls("/api/remote/node/hello")
	if len(hello) == 0 || hello[0].Body["node_role"] != "dns" {
		t.Fatalf("hello: %v", hello)
	}
}
