package daemon

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"path/filepath"
	"testing"

	"panel/daemon/internal/api"
	"panel/daemon/internal/relay"
	"panel/daemon/proxy"
)

// relay.json: DNS-tokens van de client-hosts alleen versleuteld op schijf; een oud bestand met een leesbaar
// token wordt herkend (en bij apply herschreven).
func TestRelayTokensSealed(t *testing.T) {
	const tok = "NepCloudflareToken0123456789abcdefghijkl"
	dir := t.TempDir()
	log := slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))
	routes, err := api.NewRoutes(filepath.Join(dir, "state", "routes.json"), proxy.NewFake(), nil, log)
	if err != nil {
		t.Fatal(err)
	}
	s := &relaySvc{d: &Daemon{routes: routes, log: log}}
	orig := relay.Config{Clients: []relay.ClientConfig{{NodeID: 2, Fqdn: "node2.test", Hosts: []relay.Host{
		{Host: "*.wild.test", Wildcard: true, DNSChallenge: &relay.DNSChallenge{Provider: "cloudflare", APIToken: tok}},
		{Host: "site.test"},
	}}}}

	disk := orig
	s.mapTokens(&disk, true)
	if orig.Clients[0].Hosts[0].DNSChallenge.APIToken != tok {
		t.Fatal("seal wijzigt de config in het geheugen")
	}
	b, _ := json.Marshal(disk)
	if bytes.Contains(b, []byte(tok)) || !api.IsSealed(disk.Clients[0].Hosts[0].DNSChallenge.APIToken) {
		t.Fatalf("niet versleuteld: %s", b)
	}

	var back relay.Config
	_ = json.Unmarshal(b, &back)
	if plain := s.mapTokens(&back, false); plain {
		t.Fatal("versleuteld bestand als leesbaar gemeld")
	}
	if d := back.Clients[0].Hosts[0].DNSChallenge; d == nil || d.APIToken != tok || back.Clients[0].Hosts[1].DNSChallenge != nil {
		t.Fatalf("terug: %+v", back.Clients[0].Hosts)
	}

	old := orig
	if plain := s.mapTokens(&old, false); !plain || old.Clients[0].Hosts[0].DNSChallenge.APIToken != tok {
		t.Fatal("oud (leesbaar) relay.json niet herkend")
	}
}
