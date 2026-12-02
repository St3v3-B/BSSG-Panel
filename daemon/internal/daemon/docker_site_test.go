package daemon

import (
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/client"

	"panel/daemon/internal/config"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/server"
	"panel/daemon/internal/testpanel"
)

// TestRealDockerSiteAndDisk: website op een eigen intern netwerk met (nep-)MariaDB eraan,
// en de softe disk-limiet met dd in een echte container.
func TestRealDockerSiteAndDisk(t *testing.T) {
	if os.Getenv("PANEL_SKIP_DOCKER_TESTS") == "1" {
		t.Skip("PANEL_SKIP_DOCKER_TESTS=1")
	}
	eng, err := engine.NewDocker()
	if err != nil {
		t.Skip("geen Docker:", err)
	}
	ctx := context.Background()
	if _, err := eng.Version(ctx); err != nil {
		t.Skip("geen Docker:", err)
	}
	instance := fmt.Sprintf("daemon-site-%d-%d", os.Getpid(), time.Now().UnixNano()%1e6)
	cli, err := client.New(client.FromEnv)
	if err != nil {
		t.Fatal(err)
	}
	labels := map[string]string{"panel.test": "true", "panel.instance": instance}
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
	})
	// Nep-MariaDB (eigen naam, nooit de echte panel-mariadb).
	dbName := "panel-mariadb-" + instance
	if err := eng.EnsureImage(ctx, "alpine:3.20", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := cli.ContainerCreate(ctx, client.ContainerCreateOptions{Config: &container.Config{Image: "alpine:3.20", Cmd: []string{"sleep", "600"}, Labels: labels}, HostConfig: &container.HostConfig{}, Name: dbName}); err != nil {
		t.Fatal(err)
	}
	if _, err := cli.ContainerStart(ctx, dbName, client.ContainerStartOptions{}); err != nil {
		t.Fatal(err)
	}

	h := newHarnessWith(t, eng, nil, nil, "", map[string]string{"panel.test": "true"}, instance, func(c *config.Config, _ *Deps) { c.MariaDBContainer = dbName })
	site := randUUID()
	sp := map[string]any{
		"uuid": site, "type": "web", "image": "alpine:3.20", "http_port": 8080,
		"startup":       `echo ready; while true; do printf 'HTTP/1.0 200 OK\r\n\r\nhoi' | nc -l -p 8080 >/dev/null; done`,
		"stop":          map[string]string{"type": "signal", "value": "SIGKILL"},
		"ready_pattern": "^ready$", "environment": map[string]string{},
		"limits":      map[string]any{"cpu_pct": 50, "memory_mb": 64, "swap_mb": 0, "disk_mb": 10},
		"allocations": []any{}, "skip_install": true,
		"install": map[string]string{"image": "alpine:3.20", "script": "true"},
	}
	site2 := randUUID()
	for _, u := range []string{site, site2} {
		sp["uuid"] = u
		h.expect("POST", "/api/servers", sp, 202)
		h.expect("POST", "/api/servers/"+u+"/power", map[string]string{"action": "start"}, 202)
		h.waitState(u, "online", 60*time.Second)
	}
	netName := "panel-site-" + site
	ni, err := cli.NetworkInspect(ctx, netName, client.NetworkInspectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if ni.Network.Internal || ni.Network.Labels["panel.role"] != "site" || ni.Network.Labels["panel.instance"] != instance || ni.Network.Labels["panel.managed"] != "true" {
		t.Fatalf("netwerk: internal=%v labels=%v", ni.Network.Internal, ni.Network.Labels)
	}
	members := map[string]bool{}
	for _, c := range ni.Network.Containers {
		members[c.Name] = true
	}
	if !members[server.ContainerName(site)] || !members[dbName] || members[server.ContainerName(site2)] {
		t.Fatalf("leden: %v", members)
	}
	exec := func(ctr string, cmd ...string) (string, int) {
		t.Helper()
		ex, err := cli.ExecCreate(ctx, ctr, client.ExecCreateOptions{Cmd: cmd, AttachStdout: true, AttachStderr: true})
		if err != nil {
			t.Fatal(err)
		}
		att, err := cli.ExecAttach(ctx, ex.ID, client.ExecAttachOptions{})
		if err != nil {
			t.Fatal(err)
		}
		_ = att.Conn.SetReadDeadline(time.Now().Add(20 * time.Second))
		b, _ := io.ReadAll(att.Reader)
		att.Close()
		for i := 0; i < 50; i++ {
			if r, err := cli.ExecInspect(ctx, ex.ID, client.ExecInspectOptions{}); err == nil && !r.Running {
				return string(b), r.ExitCode
			}
			time.Sleep(100 * time.Millisecond)
		}
		return string(b), -1
	}
	// Vanaf de "MariaDB" is de site bereikbaar op zijn naam (zoals Caddy hem ziet).
	if out, _ := exec(dbName, "wget", "-qO-", "-T", "5", "http://"+server.ContainerName(site)+":8080/"); !strings.Contains(out, "hoi") {
		t.Fatalf("site niet bereikbaar via het site-netwerk: %q", out)
	}
	// Site 1 bereikt site 2 niet: niet op naam en niet op IP.
	ni2, err := cli.NetworkInspect(ctx, "panel-site-"+site2, client.NetworkInspectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ip2 := ""
	for _, c := range ni2.Network.Containers {
		if c.Name == server.ContainerName(site2) {
			ip2, _, _ = strings.Cut(c.IPv4Address.String(), "/")
		}
	}
	if ip2 == "" {
		t.Fatal("geen IP voor site 2")
	}
	for _, target := range []string{server.ContainerName(site2), ip2} {
		if out, code := exec(server.ContainerName(site), "wget", "-qO-", "-T", "3", "http://"+target+":8080/"); code == 0 || strings.Contains(out, "hoi") {
			t.Fatalf("site 1 bereikt site 2 via %s: %q", target, out)
		}
	}
	// Uitgaand internet (overslaan als de host zelf geen internet heeft).
	if _, err := net.LookupHost("example.com"); err != nil {
		t.Log("geen internet op de host; uitgaande controle overgeslagen")
	} else if out, code := exec(server.ContainerName(site), "wget", "-q", "-T", "10", "-O", "/dev/null", "http://example.com/"); code != 0 {
		t.Fatalf("site heeft geen uitgaand internet: %d %q", code, out)
	}
	h.expect("DELETE", "/api/servers/"+site2, nil, 204)
	h.expect("DELETE", "/api/servers/"+site, nil, 204)
	if _, err := cli.NetworkInspect(ctx, netName, client.NetworkInspectOptions{}); err == nil {
		t.Fatal("site-netwerk niet opgeruimd")
	}
	if c, err := cli.ContainerInspect(ctx, dbName, client.ContainerInspectOptions{}); err != nil || !c.Container.State.Running {
		t.Fatal("MariaDB aangeraakt", err)
	}

	// Disk-limiet: 2 MB, dd schrijft 3 MB.
	game := randUUID()
	gs := map[string]any{
		"uuid": game, "type": "game", "image": "alpine:3.20",
		"startup":       `echo ready; while read -r c; do [ "$c" = stop ] && exit 0; sh -c "$c"; done`,
		"stop":          map[string]string{"type": "command", "value": "stop"},
		"ready_pattern": "^ready$", "environment": map[string]string{},
		"limits":      map[string]any{"cpu_pct": 50, "memory_mb": 64, "swap_mb": 0, "disk_mb": 2},
		"allocations": []any{}, "skip_install": true,
		"install": map[string]string{"image": "alpine:3.20", "script": "true"},
	}
	h.expect("POST", "/api/servers", gs, 202)
	h.expect("POST", "/api/servers/"+game+"/power", map[string]string{"action": "start"}, 202)
	h.waitState(game, "online", 60*time.Second)
	ws := h.ws(game, nil)
	ws.send(map[string]any{"event": "auth", "token": h.panel.Sign(testpanel.TokenOpts{Server: game, Permissions: []string{"console.read", "console.write"}})})
	ws.next("auth_success", 5*time.Second, ev("auth_success"))
	ws.send(map[string]any{"event": "send_command", "command": "dd if=/dev/zero of=/home/container/groot.bin bs=1M count=3 2>&1; echo dd-klaar"})
	ws.next("waarschuwing", 10*time.Second, func(m map[string]any) bool { return m["event"] == "daemon_message" && m["level"] == "warning" })
	h.waitState(game, "disk_exceeded", 40*time.Second)
	h.expect("POST", "/api/servers/"+game+"/power", map[string]string{"action": "start"}, 409)
	if c, _, _ := h.raw("PUT", "/api/servers/"+game+"/files/contents?path=/x.txt", []byte("x")); c != 507 {
		t.Fatal(c)
	}
	h.expect("POST", "/api/servers/"+game+"/files/delete", map[string]any{"paths": []string{"/groot.bin"}}, 204)
	waitFor(t, "weer offline", 5*time.Second, func() bool { return h.state(game).State == "offline" })
	h.expect("POST", "/api/servers/"+game+"/power", map[string]string{"action": "start"}, 202)
	h.waitState(game, "online", 30*time.Second)
	if fi, err := os.Stat(filepath.Join(h.cfg.DataDir, "volumes", game)); err != nil || !fi.IsDir() {
		t.Fatal(err)
	}
	h.expect("DELETE", "/api/servers/"+game, nil, 204)

	// Init (tini): een proces zonder eigen SIGTERM-handler stopt direct op SIGTERM.
	sleeper := randUUID()
	ss := map[string]any{
		"uuid": sleeper, "type": "game", "image": "alpine:3.20",
		"startup": "echo ready; exec sleep 600", "stop": map[string]string{"type": "signal", "value": "SIGTERM"},
		"ready_pattern": "^ready$", "environment": map[string]string{},
		"limits":      map[string]any{"cpu_pct": 50, "memory_mb": 64, "swap_mb": 0, "disk_mb": 0},
		"allocations": []any{}, "skip_install": true,
		"install": map[string]string{"image": "alpine:3.20", "script": "true"},
	}
	h.expect("POST", "/api/servers", ss, 202)
	h.expect("POST", "/api/servers/"+sleeper+"/power", map[string]string{"action": "start"}, 202)
	h.waitState(sleeper, "online", 60*time.Second)
	t0 := time.Now()
	h.expect("POST", "/api/servers/"+sleeper+"/power", map[string]string{"action": "stop"}, 202)
	h.waitState(sleeper, "offline", 10*time.Second)
	if d := time.Since(t0); d > 2500*time.Millisecond {
		t.Fatalf("stop duurde %v (SIGTERM kwam niet aan)", d)
	}
	if c, err := cli.ContainerInspect(ctx, server.ContainerName(sleeper), client.ContainerInspectOptions{}); err != nil || c.Container.State.ExitCode != 143 {
		t.Fatalf("exitcode: %v %+v", err, c.Container.State)
	}
	h.expect("DELETE", "/api/servers/"+sleeper, nil, 204)
}

func randUUID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}
