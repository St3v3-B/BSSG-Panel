package proxy

import (
	"context"
	"strings"
	"testing"
)

// Eigen DNS (docs/dns.md): provider powerdns met de ACME-DNS-API van het panel als server_url.
func TestDNSChallengePowerDNS(t *testing.T) {
	f := newFakeAdmin(t)
	f.tlsApp = true
	c := newTestCaddy(t, f, CaddyOptions{})
	ctx := context.Background()
	tok := "acme-12-abcdefghijklmnopqrstuvwxyz0123456789ABCD"
	dns := &DNSChallenge{Provider: "powerdns", APIToken: tok, ServerURL: "http://panel-web:3000/api/remote/acme-dns"}
	if err := c.SetRoute(ctx, Route{Host: "*.eigen.test", DNSChallenge: dns, Upstream: Upstream{Container: "w", Port: 80}}); err != nil {
		t.Fatal(err)
	}
	p := mustJSON(f.policies[0])
	if !strings.Contains(p, `"provider":{"api_token":"`+tok+`","name":"powerdns","server_id":"localhost","server_url":"http://panel-web:3000/api/remote/acme-dns"}`) {
		t.Fatalf("policy: %s", p)
	}
	if r := mustJSON(f.find("panel-dyn-_.eigen.test")); strings.Contains(r, tok) || !strings.Contains(r, `"panel_dns":"powerdns"`) {
		t.Errorf("route: %s", r)
	}
	// Sync zonder token houdt ook de server_url.
	before := mustJSON(f.policies)
	if err := c.Sync(ctx, []Route{{Host: "*.eigen.test", DNSChallenge: dns, Upstream: Upstream{Container: "w", Port: 80}}}); err != nil {
		t.Fatal(err)
	}
	if mustJSON(f.policies) != before {
		t.Errorf("policy changed by an equal Sync")
	}
	for _, bad := range []string{"", "ftp://x/y", "http://x/y?token=1", "http://user@x/y"} {
		err := c.SetRoute(ctx, Route{Host: "*.b.test", DNSChallenge: &DNSChallenge{Provider: "powerdns", APIToken: tok, ServerURL: bad}, Upstream: Upstream{Container: "w", Port: 80}})
		if err == nil {
			t.Errorf("server_url %q accepted", bad)
		}
	}
	if err := c.SetRoute(ctx, Route{Host: "*.c.test", DNSChallenge: &DNSChallenge{Provider: "route53", APIToken: tok}, Upstream: Upstream{Container: "w", Port: 80}}); err == nil {
		t.Error("unknown provider accepted")
	}
}
