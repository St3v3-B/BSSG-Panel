package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/config"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/server"
	"panel/daemon/internal/spec"
	"panel/daemon/internal/upnp"
)

func TestGamePorts(t *testing.T) {
	sp := spec.ServerSpec{UUID: "u", Type: "game", Allocations: []spec.Allocation{
		{IP: "0.0.0.0", Port: 25565, Protocol: "tcp"}, {IP: "192.168.1.20", Port: 19132}, {IP: "127.0.0.1", Port: 1}, {IP: "192.168.1.21", Port: 2},
	}}
	got := gamePorts(sp, "192.168.1.20", false)
	if len(got) != 3 || got[0].Port != 25565 || got[1].Proto != "tcp" || got[2].Proto != "udp" || got[2].Port != 19132 {
		t.Fatalf("%+v", got)
	}
	sp.Type = "web"
	if gamePorts(sp, "192.168.1.20", false) != nil {
		t.Fatal("website krijgt geen poorten")
	}
}

func TestGamePortsBehindProxy(t *testing.T) {
	sp := spec.ServerSpec{UUID: "u", Type: "game", Allocations: []spec.Allocation{
		{IP: "0.0.0.0", Port: 25565, Primary: true}, {IP: "0.0.0.0", Port: 19132, Protocol: "udp"},
	}}
	if got := gamePorts(sp, "192.168.1.20", false); len(got) != 3 {
		t.Fatalf("zonder proxy hier: %+v", got)
	}
	if got := gamePorts(sp, "192.168.1.20", true); len(got) != 1 || got[0].Port != 19132 {
		t.Fatalf("achter proxy: %+v", got)
	}
}

func TestUPnPUptime(t *testing.T) {
	var u upnpUptime
	t0 := time.Now()
	for _, st := range []string{server.StateOffline, server.StateInstalling, server.StateInstallFailed, server.StateDiskExceeded} {
		if u.needed("a", st, t0) {
			t.Fatal(st)
		}
	}
	for _, st := range []string{server.StateStarting, server.StateOnline, server.StateStopping, server.StateSleeping} {
		if !u.needed(st, st, t0) {
			t.Fatal(st)
		}
	}
	// Herstart: kort uit houdt de poort; daarna dicht.
	if !u.needed(server.StateOnline, server.StateOffline, t0.Add(upnpGrace-time.Second)) || u.needed(server.StateOnline, server.StateOffline, t0.Add(upnpGrace)) {
		t.Fatal("grace")
	}
	// Lang slapen: blijft open.
	if !u.needed(server.StateSleeping, server.StateSleeping, t0.Add(24*time.Hour)) {
		t.Fatal("slaapt")
	}
	u.keep(map[string]bool{})
	if len(u.last) != 0 {
		t.Fatal(u.last)
	}
}

func TestUPnPAPI(t *testing.T) {
	h := newHarnessWith(t, engine.NewFake(), nil, nil, "", nil, "", func(c *config.Config, d *Deps) {
		c.SFTPPort, c.HTTPMode = 2022, "direct"
		d.UPnPLanIP = func() string { return "192.168.1.20" }
		d.UPnPInterval = 10 * time.Millisecond
		d.UPnPDiscover = func(context.Context, string) (upnp.Gateway, error) { return nil, upnp.ErrNoGateway }
	})
	do := func(method, body, token string) (int, upnp.Status) {
		req, _ := http.NewRequest(method, h.base+"/api/upnp", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		var st upnp.Status
		_ = json.Unmarshal(b, &st)
		return res.StatusCode, st
	}
	if code, _ := do("GET", "", "x"); code != 401 {
		t.Fatal(code)
	}
	if code, st := do("GET", "", nodeToken); code != 200 || st.State != "off" || st.Settings.Enabled {
		t.Fatal(code, st)
	}
	if code, _ := do("PUT", `{"enabled":true,"sftp":true,"web":true,"mail":true}`, nodeToken); code != 200 {
		t.Fatal(code)
	}
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		_, st := do("GET", "", nodeToken)
		// sftp, 80, 443/tcp, 443/udp; mail staat op deze node uit.
		if st.State == "no_gateway" && len(st.Ports) == 4 {
			break
		}
		if time.Now().After(end) {
			t.Fatalf("%+v", st)
		}
	}
}
