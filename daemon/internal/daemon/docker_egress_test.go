package daemon

import (
	"context"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	osexec "os/exec"
	"strings"
	"testing"
	"time"

	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/client"

	"panel/daemon/internal/config"
	"panel/daemon/internal/egress"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/server"
)

// TestRealDockerEgress zet het egress-filter op de echte firewall van de host, maar alleen voor
// een eigen, willekeurige /24-pool en een eigen keten (PANEL-EGRESS-<instance>): de sprongen
// matchen alleen -s <testpool>, dus geen andere container of de host zelf merkt er iets van. Na
// afloop gaan de keten en de sprongen weer weg (en dat wordt gecontroleerd).
//
// Alleen met PANEL_EGRESS_DOCKER_TEST=1 (root, iptables, Docker met DOCKER-USER), zodat
// make check de firewall van de machine niet bij elke run aanraakt.
//
// Getest: de server bereikt de host (een listener op het gateway-adres van zijn netwerk) niet
// meer, wel na een tijdelijke toestemming (AllowEgress, zoals voor een S3-doel op het LAN);
// een container op zijn eigen netwerk (zoals MariaDB/Caddy) blijft bereikbaar; een gepubliceerde
// poort van een andere server via een IP van de host (hairpin, zoals Velocity → backend) werkt;
// uitgaand internet en DNS werken; zonder filter is de host weer bereikbaar.
func TestRealDockerEgress(t *testing.T) {
	if os.Getenv("PANEL_EGRESS_DOCKER_TEST") != "1" {
		t.Skip("PANEL_EGRESS_DOCKER_TEST=1 niet gezet")
	}
	if os.Geteuid() != 0 {
		t.Skip("niet root")
	}
	if err := osexec.Command("iptables", "-w", "5", "-S", "DOCKER-USER").Run(); err != nil {
		t.Skip("geen iptables/DOCKER-USER:", err)
	}
	eng, err := engine.NewDocker()
	if err != nil {
		t.Skip("geen Docker:", err)
	}
	ctx := context.Background()
	if _, err := eng.Version(ctx); err != nil {
		t.Skip("geen Docker:", err)
	}
	cli, err := client.New(client.FromEnv)
	if err != nil {
		t.Fatal(err)
	}
	instance := fmt.Sprintf("egt-%d", os.Getpid())
	labels := map[string]string{"panel.test": "true", "panel.instance": instance}
	used, _ := eng.NetworkSubnets(ctx)
	var pool netip.Prefix
	for i := 0; i < 50 && !pool.IsValid(); i++ {
		p := netip.PrefixFrom(netip.AddrFrom4([4]byte{10, 246, byte(rand.IntN(256)), 0}), 24)
		ok := true
		for _, u := range used {
			if u.Overlaps(p) {
				ok = false
			}
		}
		if ok {
			pool = p
		}
	}
	if !pool.IsValid() {
		t.Skip("geen vrije testpool")
	}
	fw := egress.New(egress.Config{Enabled: true, Pool: pool, Instance: instance}, nil, testLogger(t))
	t.Cleanup(func() {
		f := client.Filters{}.Add("label", "panel.test=true").Add("label", "panel.instance="+instance)
		list, _ := cli.ContainerList(context.Background(), client.ContainerListOptions{All: true, Filters: f})
		for _, c := range list.Items {
			_, _ = cli.ContainerRemove(context.Background(), c.ID, client.ContainerRemoveOptions{Force: true, RemoveVolumes: true})
		}
		nets, _ := cli.NetworkList(context.Background(), client.NetworkListOptions{Filters: f})
		for _, n := range nets.Items {
			_, _ = cli.NetworkRemove(context.Background(), n.ID, client.NetworkRemoveOptions{})
		}
		if err := fw.Remove(context.Background()); err != nil {
			t.Errorf("filter opruimen: %v", err)
		}
		if out, _ := osexec.Command("iptables", "-S").CombinedOutput(); strings.Contains(string(out), fw.Chain()) {
			t.Errorf("keten %s niet opgeruimd:\n%s", fw.Chain(), out)
		}
	})
	const img = "alpine:3.22"
	if err := eng.EnsureImage(ctx, img, nil); err != nil {
		t.Fatal(err)
	}
	h := newHarnessWith(t, eng, nil, nil, "", map[string]string{"panel.test": "true"}, instance, func(c *config.Config, d *Deps) {
		c.NetworkPool = pool
		d.Egress = fw
		d.EgressInterval = 200 * time.Millisecond
	})
	if !fw.Present(ctx) {
		t.Fatal("filter niet gezet bij de start")
	}

	// Een IP van de host dat niet loopback is, om een allocation op te publiceren (hairpin).
	hostIP := ""
	if ifc, err := net.InterfaceByName("docker0"); err == nil {
		if addrs, _ := ifc.Addrs(); len(addrs) > 0 {
			if ipn, ok := addrs[0].(*net.IPNet); ok && ipn.IP.To4() != nil {
				hostIP = ipn.IP.String()
			}
		}
	}
	type srv struct {
		uuid string
		port int
	}
	mk := func(word, ip string) srv {
		t.Helper()
		s := srv{randUUID(), freePort(t)}
		sp := map[string]any{
			"uuid": s.uuid, "type": "game", "image": img,
			"startup":       fmt.Sprintf(`echo ready; while true; do echo %s | nc -l -p %d; done`, word, s.port),
			"stop":          map[string]string{"type": "signal", "value": "SIGKILL"},
			"ready_pattern": "^ready$", "environment": map[string]string{},
			"limits":      map[string]any{"cpu_pct": 50, "memory_mb": 64, "swap_mb": 0, "disk_mb": 10},
			"allocations": []map[string]any{{"ip": ip, "port": s.port, "primary": true}},
			"install":     map[string]string{"image": img, "script": "apk --version >/dev/null; true"},
		}
		h.expect("POST", "/api/servers", sp, 202)
		h.waitState(s.uuid, "offline", 60*time.Second)
		h.expect("POST", "/api/servers/"+s.uuid+"/power", map[string]string{"action": "start"}, 202)
		h.waitState(s.uuid, "online", 60*time.Second)
		return s
	}
	backendIP := "127.0.0.1"
	if hostIP != "" {
		backendIP = hostIP
	}
	a, b, px := mk("server-a", "127.0.0.1"), mk("server-b", backendIP), mk("proxy", "127.0.0.1")
	exec := func(ctr string, cmd string) string {
		t.Helper()
		ex, err := cli.ExecCreate(ctx, ctr, client.ExecCreateOptions{Cmd: []string{"sh", "-c", cmd}, AttachStdout: true, AttachStderr: true})
		if err != nil {
			t.Fatal(err)
		}
		att, err := cli.ExecAttach(ctx, ex.ID, client.ExecAttachOptions{})
		if err != nil {
			t.Fatal(err)
		}
		_ = att.Conn.SetReadDeadline(time.Now().Add(20 * time.Second))
		out, _ := io.ReadAll(att.Reader)
		att.Close()
		return string(out)
	}
	reach := func(from, host string, port int) string {
		t.Helper()
		return exec(server.ContainerName(from), fmt.Sprintf("nc -w 3 %s %d </dev/null 2>&1", host, port))
	}

	// "De host": een listener op het gateway-adres van het netwerk van A (alleen bereikbaar
	// vanaf de host en dat netwerk).
	ni, err := cli.NetworkInspect(ctx, server.SiteNetwork(a.uuid), client.NetworkInspectOptions{})
	if err != nil || len(ni.Network.IPAM.Config) == 0 {
		t.Fatal(err, ni.Network.IPAM)
	}
	gw := ""
	if a := ni.Network.IPAM.Config[0].Gateway; a.IsValid() {
		gw = a.String()
	}
	if gw == "" {
		sub := ni.Network.IPAM.Config[0].Subnet
		gw = sub.Addr().Next().String()
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(gw, "0"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			_, _ = c.Write([]byte("host-service\n"))
			c.Close()
		}
	}()
	hostPort := ln.Addr().(*net.TCPAddr).Port
	if out := reach(a.uuid, gw, hostPort); strings.Contains(out, "host-service") {
		t.Fatalf("server bereikt de host met het filter aan: %q", out)
	}
	// Tijdelijke toestemming (zoals voor een S3-doel op het LAN).
	release := h.d.Manager().AllowEgress(ctx, a.uuid, net.JoinHostPort(gw, fmt.Sprint(hostPort)), 0)
	if out := reach(a.uuid, gw, hostPort); !strings.Contains(out, "host-service") {
		t.Fatalf("tijdelijke toestemming werkt niet: %q", out)
	}
	release()
	if out := reach(a.uuid, gw, hostPort); strings.Contains(out, "host-service") {
		t.Fatalf("tijdelijke toestemming niet ingetrokken: %q", out)
	}

	// Een container op het eigen netwerk van A (zoals panel-mariadb voor een website).
	infra := "it-egress-db-" + instance
	if _, err := cli.ContainerCreate(ctx, client.ContainerCreateOptions{Config: &container.Config{Image: img, Labels: labels, Cmd: []string{"sh", "-c", "while true; do echo database | nc -l -p 3306; done"}}, HostConfig: &container.HostConfig{NetworkMode: container.NetworkMode(server.SiteNetwork(a.uuid))}, Name: infra}); err != nil {
		t.Fatal(err)
	}
	if _, err := cli.ContainerStart(ctx, infra, client.ContainerStartOptions{}); err != nil {
		t.Fatal(err)
	}
	ci, err := cli.ContainerInspect(ctx, infra, client.ContainerInspectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	infraIP := ci.Container.NetworkSettings.Networks[server.SiteNetwork(a.uuid)].IPAddress.String()
	if out := reach(a.uuid, infraIP, 3306); !strings.Contains(out, "database") {
		t.Fatalf("container op het eigen netwerk niet bereikbaar: %q", out)
	}
	if out := reach(b.uuid, infraIP, 3306); strings.Contains(out, "database") {
		t.Fatalf("andere server bereikt het netwerk van A: %q", out)
	}

	// Hairpin: de gepubliceerde poort van B via een IP van de host, vanaf de proxy (Velocity-netwerk
	// met B) en vanaf A (zoals een speler van buitenaf).
	if hostIP == "" {
		t.Log("geen docker0-adres; hairpin via host-IP niet getest")
	} else {
		h.expect("PUT", "/api/servers/"+px.uuid+"/network", map[string]any{"members": []string{b.uuid}}, 200)
		for _, from := range []srv{px, a} {
			if out := reach(from.uuid, hostIP, b.port); !strings.Contains(out, "server-b") {
				nat, _ := osexec.Command("sh", "-c", fmt.Sprintf("iptables -t nat -S | grep -- '%d'; iptables -S | grep -- '%d'; iptables -L %s -v -n", b.port, b.port, fw.Chain())).CombinedOutput()
				_ = fw.Remove(ctx)
				t.Logf("zonder filter: %q\n%s", reach(from.uuid, hostIP, b.port), nat)
				t.Fatalf("gepubliceerde poort van B via %s niet bereikbaar vanaf %s: %q", hostIP, from.uuid, out)
			}
		}
		if out := reach(px.uuid, server.ContainerName(b.uuid), b.port); !strings.Contains(out, "server-b") {
			t.Fatalf("proxy bereikt backend op naam niet: %q", out)
		}
		t.Logf("B naar zijn eigen gepubliceerde poort via %s: %q", hostIP, strings.TrimSpace(reach(b.uuid, hostIP, b.port)))
	}

	// Uitgaand internet + DNS (alleen als de host het zelf heeft).
	if c, err := net.DialTimeout("tcp", "example.com:80", 3*time.Second); err == nil {
		c.Close()
		if out := exec(server.ContainerName(a.uuid), "wget -T 8 -qO- http://example.com/ 2>&1 | head -c 200"); !strings.Contains(strings.ToLower(out), "<html") && !strings.Contains(strings.ToLower(out), "<!doctype") {
			t.Fatalf("geen uitgaand internet met het filter aan: %q", out)
		}
	} else {
		t.Log("host heeft geen internet; uitgaand verkeer niet getest")
	}

	// Een verdwenen sprong (firewall-reload) komt terug.
	_ = egressDelJump(fw.Chain(), pool)
	deadline := time.Now().Add(5 * time.Second)
	for !fw.Present(ctx) && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	if !fw.Present(ctx) {
		t.Fatal("filter niet hersteld na het verdwijnen van een sprong")
	}

	// Zonder filter: de host weer bereikbaar (dus het filter deed het).
	h.stop()
	if err := fw.Remove(ctx); err != nil {
		t.Fatal(err)
	}
	if out := reach(a.uuid, gw, hostPort); !strings.Contains(out, "host-service") {
		t.Fatalf("zonder filter niet bereikbaar (test meet iets anders): %q", out)
	}
}

func egressDelJump(chain string, pool netip.Prefix) error {
	return osexec.Command("iptables", "-w", "5", "-D", "INPUT", "-s", pool.String(), "-j", chain).Run()
}
