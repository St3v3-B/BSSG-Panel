package daemon

import (
	"context"
	"crypto/rand"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/docker/docker/api/types/container"
	"github.com/docker/docker/api/types/filters"
	"github.com/docker/docker/api/types/network"
	"github.com/docker/docker/client"

	"panel/daemon/internal/backup"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/server"
)

// TestRealDockerResticRemote: incrementele backups naar echte SFTP-, FTP- en SMB-servers (testcontainers op
// het eigen netwerk van de server): eerste backup (repository aanmaken), tweede backup (alleen wijzigingen,
// met forget + prune), bladeren, losse bestanden herstellen en forget. SFTP met de vastgelegde host-sleutel
// (een andere sleutel wordt geweigerd), FTP en SMB via rclone serve restic.
func TestRealDockerResticRemote(t *testing.T) {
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
	for _, img := range []string{backup.DefaultResticImage, backup.DefaultRcloneImage, "alpine:3.20", "atmoz/sftp:alpine", "delfer/alpine-ftp-server", "dperson/samba"} {
		if err := eng.EnsureImage(ctx, img, nil); err != nil {
			t.Skip("image niet beschikbaar:", img, err)
		}
	}
	cli, err := client.NewClientWithOpts(client.FromEnv, client.WithAPIVersionNegotiation())
	if err != nil {
		t.Fatal(err)
	}
	instance := fmt.Sprintf("performance-%d-%d", os.Getpid(), time.Now().UnixNano()%1e6)
	f := filters.NewArgs(filters.Arg("label", "panel.test=true"), filters.Arg("label", "panel.instance="+instance))
	t.Cleanup(func() {
		list, _ := cli.ContainerList(context.Background(), container.ListOptions{All: true, Filters: f})
		for _, c := range list {
			_ = cli.ContainerRemove(context.Background(), c.ID, container.RemoveOptions{Force: true})
		}
		nets, _ := cli.NetworkList(context.Background(), network.ListOptions{Filters: f})
		for _, n := range nets {
			_ = cli.NetworkRemove(context.Background(), n.ID)
		}
	})
	h := newHarnessWith(t, eng, nil, nil, "", map[string]string{"panel.test": "true"}, instance, nil)
	uuid := randUUID()
	h.expect("POST", "/api/servers", map[string]any{
		"uuid": uuid, "type": "web", "image": "alpine:3.20", "http_port": 8080,
		"startup": "sleep 600", "stop": map[string]string{"type": "signal", "value": "SIGKILL"},
		"ready_pattern": "^ready$", "environment": map[string]string{},
		"limits":      map[string]any{"cpu_pct": 50, "memory_mb": 64, "swap_mb": 0, "disk_mb": 0},
		"allocations": []any{}, "skip_install": true,
		"install": map[string]string{"image": "alpine:3.20", "script": "true"},
	}, 202)
	if err := h.d.backup.Mgr.EnsureServerNetwork(ctx, uuid); err != nil {
		t.Fatal(err)
	}
	netName := server.SiteNetwork(uuid)
	vol := filepath.Join(h.cfg.DataDir, "volumes", uuid)
	write := func(rel, content string) {
		p := filepath.Join(vol, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	read := func(rel string) string {
		b, err := os.ReadFile(filepath.Join(vol, rel))
		if err != nil {
			return "<missing>"
		}
		return string(b)
	}
	// Een stuk willekeurige data zodat "alleen wijzigingen" meetbaar is.
	big := make([]byte, 2<<20)
	if _, err := rand.Read(big); err != nil {
		t.Fatal(err)
	}
	write("world/region/r.0.0.mca", string(big))
	report := func(path string, after int) map[string]any {
		var body map[string]any
		waitFor(t, path, 180*time.Second, func() bool {
			calls := h.panel.Calls(path)
			if len(calls) > after {
				body = calls[len(calls)-1].Body
			}
			return body != nil
		})
		return body
	}
	// startServer start een server op het netwerk van de server (alias name) en geeft zijn IP (bereikbaar vanaf de host).
	startServer := func(name string, args ...string) string {
		run := append([]string{"run", "-d", "--quiet", "--label", "panel.test=true", "--label", "panel.instance=" + instance, "--network", netName, "--network-alias", name}, args...)
		out, err := exec.Command("docker", run...).CombinedOutput()
		if err != nil {
			t.Fatalf("docker run %s: %v\n%s", name, err, out)
		}
		id := strings.TrimSpace(string(out))
		ip, err := exec.Command("docker", "inspect", "-f", "{{(index .NetworkSettings.Networks \""+netName+"\").IPAddress}}", id).Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(ip))
	}
	// ready test de locatie vanaf de host (via het container-IP) tot hij antwoordt; geeft het testresultaat.
	ready := func(loc backup.S3) backup.TestResult {
		var r backup.TestResult
		for i := 0; i < 90; i++ {
			if r = backup.TestLocation(ctx, loc); r.OK {
				return r
			}
			time.Sleep(time.Second)
		}
		t.Fatalf("%s kwam niet op: %+v", loc.Kind, r)
		return r
	}

	cases := []struct {
		kind  string
		setup func() map[string]any
	}{
		{"sftp", func() map[string]any {
			ip := startServer("sftp-srv", "atmoz/sftp:alpine", "backup:geheim-sftp:1001::upload")
			r := ready(backup.S3{Kind: "sftp", Host: ip, Username: "backup", Password: "geheim-sftp", Path: "upload/panel"})
			// Verkeerde host-sleutel: restic weigert (ssh StrictHostKeyChecking).
			return map[string]any{"kind": "sftp", "host": "sftp-srv", "username": "backup", "password": "geheim-sftp", "path": "upload/panel", "host_key": r.HostKey}
		}},
		{"ftp", func() map[string]any {
			ip := startServer("ftp-srv", "-e", "USERS=backup|geheim-ftp|/home/backup", "-e", "MIN_PORT=21000", "-e", "MAX_PORT=21010", "delfer/alpine-ftp-server")
			ready(backup.S3{Kind: "ftp", Host: ip, Username: "backup", Password: "geheim-ftp", Path: "panel"})
			return map[string]any{"kind": "ftp", "host": "ftp-srv", "username": "backup", "password": "geheim-ftp", "path": "panel"}
		}},
		{"smb", func() map[string]any {
			ip := startServer("smb-srv", "dperson/samba", "-p", "-u", "backup;geheim-smb", "-s", "backups;/share;yes;no;no;backup")
			ready(backup.S3{Kind: "smb", Host: ip, Username: "backup", Password: "geheim-smb", Share: "backups", Path: "panel"})
			return map[string]any{"kind": "smb", "host": "smb-srv", "username": "backup", "password": "geheim-smb", "share": "backups", "path": "panel"}
		}},
	}
	base := "/api/servers/" + uuid + "/restic"
	for n, c := range cases {
		t.Run(c.kind, func(t *testing.T) {
			loc := c.setup()
			loc["endpoint"], loc["bucket"], loc["region"], loc["access_key"], loc["secret_key"], loc["path_style"] = "", "", "us-east-1", "", "", true
			pw := "repo-password-" + c.kind + "-0123456789abcdef"
			with := func(extra map[string]any) map[string]any {
				out := map[string]any{"s3": loc, "password": pw}
				for k, v := range extra {
					out[k] = v
				}
				return out
			}
			id := func(i int) int { return 100*(n+1) + i }
			write("server.properties", "motd=one-"+c.kind)
			write("world/level.dat", "level-1")
			rpath := func(i int) string { return fmt.Sprintf("/api/remote/backups/%d", id(i)) }

			// Eerste backup: repository aanmaken.
			start := time.Now()
			h.expect("POST", base+"/backups", with(map[string]any{"backup_id": id(1), "ignore": []string{}, "databases": []any{}}), 202)
			r1 := report(rpath(1), 0)
			if r1["successful"] != true {
				t.Fatalf("backup 1: %v", r1)
			}
			t.Logf("%s: eerste backup %.1fs, %v bytes toegevoegd", c.kind, time.Since(start).Seconds(), r1["added_bytes"])
			snap1, _ := r1["snapshot_id"].(string)
			if !backup.ValidSnapshotID(snap1) || r1["added_bytes"].(float64) < float64(len(big))/2 {
				t.Fatalf("backup 1: %v", r1)
			}
			if strings.Contains(fmt.Sprint(r1), "geheim") || strings.Contains(fmt.Sprint(r1), pw) {
				t.Fatal("geheim in rapport")
			}

			// Tweede backup: alleen de wijziging, met retentie keep_last 1 en prune.
			write("server.properties", "motd=two-"+c.kind)
			start = time.Now()
			h.expect("POST", base+"/backups", with(map[string]any{"backup_id": id(2), "ignore": []string{}, "databases": []any{}, "retention": map[string]any{"keep_last": 1, "keep_daily": 0, "keep_weekly": 0}, "prune": true}), 202)
			r2 := report(rpath(2), 0)
			if r2["successful"] != true || r2["pruned"] != true {
				t.Fatalf("backup 2: %v", r2)
			}
			t.Logf("%s: tweede backup %.1fs, %v bytes toegevoegd", c.kind, time.Since(start).Seconds(), r2["added_bytes"])
			if f, _ := r2["forgotten_snapshots"].([]any); len(f) != 1 || f[0] != snap1 {
				t.Fatalf("forgotten: %v (snap1 %s)", r2["forgotten_snapshots"], snap1)
			}
			if r2["added_bytes"].(float64) > float64(len(big))/10 {
				t.Errorf("tweede backup niet incrementeel: %v bytes", r2["added_bytes"])
			}
			snap2 := r2["snapshot_id"].(string)

			// Bladeren.
			var ls struct {
				Entries []backup.LsEntry `json:"entries"`
			}
			h.expect("POST", base+"/ls", with(map[string]any{"snapshot_id": snap2, "path": "world"}), 200).json(t, &ls)
			if len(ls.Entries) != 2 {
				t.Errorf("ls world: %+v", ls.Entries)
			}

			// Losse bestanden herstellen op hun plek.
			write("world/level.dat", "broken")
			write("server.properties", "motd=broken")
			h.expect("POST", base+"/backups/"+fmt.Sprint(id(3))+"/restore", with(map[string]any{"snapshot_id": snap2, "databases": []any{}, "paths": []string{"world/level.dat", "server.properties"}}), 202)
			if r := report(rpath(3)+"/restore", 0); r["successful"] != true {
				t.Fatalf("restore: %v", r)
			}
			if read("world/level.dat") != "level-1" || read("server.properties") != "motd=two-"+c.kind {
				t.Errorf("na herstel: %q %q", read("world/level.dat"), read("server.properties"))
			}

			// Hersteltest via dezelfde sftp-/rclone-route: restic check (50% van de data) + proefherstel.
			h.expect("POST", base+"/backups/"+fmt.Sprint(id(2))+"/check", with(map[string]any{"snapshot_id": snap2, "read_data_percent": 50}), 202)
			ck := report(rpath(2)+"/verify", 0)
			if ck["successful"] != true || ck["sample_file"] == nil || strings.Contains(fmt.Sprint(ck), "geheim") {
				t.Fatalf("check: %v", ck)
			}
			t.Logf("%s: hersteltest ok, proefbestand %v", c.kind, ck["sample_file"])

			// Forget: daarna is de snapshot weg.
			h.expect("POST", base+"/forget", with(map[string]any{"snapshot_ids": []string{snap2}}), 204)
			h.expect("POST", base+"/ls", with(map[string]any{"snapshot_id": snap2, "path": "/"}), 500)

			if c.kind == "sftp" {
				// Een andere host-sleutel: geweigerd, zonder het wachtwoord in de fout.
				bad := map[string]any{}
				for k, v := range loc {
					bad[k] = v
				}
				bad["host_key"] = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEQl99UNXmNv1cvCvM2T09m0Iz7zkGj06pkC2FurhgbT other"
				h.expect("POST", base+"/backups", map[string]any{"s3": bad, "password": pw, "backup_id": id(4), "ignore": []string{}, "databases": []any{}}, 202)
				r := report(rpath(4), 0)
				if r["successful"] != false || strings.Contains(fmt.Sprint(r), "geheim-sftp") {
					t.Fatalf("andere host-sleutel: %v", r)
				}
				t.Logf("andere host-sleutel: %v", r["error"])
				// Zonder host-sleutel: 400.
				delete(bad, "host_key")
				h.expect("POST", base+"/backups", map[string]any{"s3": bad, "password": pw, "backup_id": id(5), "ignore": []string{}, "databases": []any{}}, 400)
			}
		})
	}

	// Geen restic- of rclone-containers achtergebleven.
	ff := filters.NewArgs(filters.Arg("label", "panel.test=true"), filters.Arg("label", "panel.instance="+instance), filters.Arg("label", "panel.role=install"))
	if list, _ := cli.ContainerList(ctx, container.ListOptions{All: true, Filters: ff}); len(list) != 0 {
		t.Errorf("%d tijdelijke containers over", len(list))
	}
}
