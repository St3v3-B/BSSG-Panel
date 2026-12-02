package dnsnode

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/engine"
)

// Primaire in de test: PowerDNS Authoritative (zoals op de panelmachine, hier met gsqlite3 in plaats van gpgsql) als
// producer van de catalog zone. Vaste digest, net als de Knot-image uit docker-compose.node.yml.
const testPrimaryImage = "powerdns/pdns-auth-50@sha256:cdfeac364469d41adc908e20c605a544e97ed9bf1401735705671fc9456a29c7"

// knotImage leest de Knot-image uit docker-compose.node.yml, zodat de test dezelfde image gebruikt als de nodes.
func knotImage(t *testing.T) string {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "docker-compose.node.yml"))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`DNS_IMAGE:-([^}]+)}`).FindSubmatch(b)
	if m == nil {
		t.Fatal("no DNS_IMAGE default in docker-compose.node.yml")
	}
	return string(m[1])
}

type dockerEnv struct {
	t        *testing.T
	instance string
	network  string
	labels   []string
}

func (d *dockerEnv) docker(args ...string) (string, error) {
	out, err := exec.Command("docker", args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func (d *dockerEnv) must(args ...string) string {
	d.t.Helper()
	out, err := d.docker(args...)
	if err != nil {
		d.t.Fatalf("docker %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return out
}

func (d *dockerEnv) ip(name string) string {
	return d.must("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name)
}

func (d *dockerEnv) cleanup() {
	f := []string{"--filter", "label=panel.test=true", "--filter", "label=panel.instance=" + d.instance}
	if ids, _ := d.docker(append([]string{"ps", "-aq"}, f...)...); ids != "" {
		_, _ = d.docker(append([]string{"rm", "-f", "-v"}, strings.Fields(ids)...)...)
	}
	if ids, _ := d.docker(append([]string{"network", "ls", "-q"}, f...)...); ids != "" {
		_, _ = d.docker(append([]string{"network", "rm"}, strings.Fields(ids)...)...)
	}
}

func newSecret(t *testing.T) string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(b)
}

func waitFor(t *testing.T, what string, d time.Duration, f func() (bool, string)) {
	t.Helper()
	end := time.Now().Add(d)
	last := ""
	for time.Now().Before(end) {
		ok, s := f()
		if ok {
			return
		}
		last = s
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatalf("timeout waiting for %s (last: %s)", what, last)
}

func zoneSerial(st State, name string) *int64 {
	for _, z := range st.Zones {
		if z.Name == name {
			return z.Serial
		}
	}
	return nil
}

// TestRealPowerDNSPrimaryAndKnotSecondaries: één primaire en twee secundaires in een eigen testnetwerk (geen
// gepubliceerde poorten, dus niets op poort 53 van de host). De secundaires draaien met de instellingen uit
// docker-compose.node.yml en de knot.conf die deze package schrijft; de dienst zelf (Apply, State, knotc) praat met
// echte Docker.
func TestRealPowerDNSPrimaryAndKnotSecondaries(t *testing.T) {
	if os.Getenv("PANEL_SKIP_DOCKER_TESTS") == "1" {
		t.Skip("PANEL_SKIP_DOCKER_TESTS=1")
	}
	if os.Geteuid() != 0 {
		t.Skip("needs root (knot.conf gets group 53, like the daemon does)")
	}
	eng, err := engine.NewDocker()
	if err != nil {
		t.Skip("no Docker:", err)
	}
	ctx := context.Background()
	if _, err := eng.Version(ctx); err != nil {
		t.Skip("no Docker:", err)
	}
	inst := fmt.Sprintf("dns-secondary-%d", os.Getpid())
	d := &dockerEnv{t: t, instance: inst, network: "panel-test-" + inst, labels: []string{"--label", "panel.test=true", "--label", "panel.instance=" + inst}}
	d.cleanup()
	if os.Getenv("DNS_TEST_KEEP") != "1" {
		t.Cleanup(d.cleanup)
	}
	knot := knotImage(t)
	for _, img := range []string{testPrimaryImage, knot} {
		if _, err := d.docker("image", "inspect", img); err != nil {
			d.must("pull", "-q", img)
		}
	}
	d.must(append(append([]string{"network", "create"}, d.labels...), d.network)...)

	// ---- primaire
	prim := "panel-test-" + inst + "-primary"
	d.must(append(append([]string{"run", "-d", "--quiet", "--name", prim, "--network", d.network}, d.labels...),
		testPrimaryImage, "--primary=yes", "--allow-axfr-ips=127.0.0.1", "--xfr-cycle-interval=2", "--zone-metadata-cache-ttl=0", "--send-signed-notify=no", "--zone-cache-refresh-interval=0", "--cache-ttl=0", "--negquery-cache-ttl=0", "--query-cache-ttl=0", "--loglevel=6")...)
	pdnsutil := func(args ...string) string { return d.must(append([]string{"exec", prim, "pdnsutil"}, args...)...) }
	waitFor(t, "primary up", 20*time.Second, func() (bool, string) {
		out, err := d.docker("exec", prim, "pdns_control", "rping")
		return err == nil, out
	})
	primIP := d.ip(prim)
	pdnsutil("create-zone", "catalog.invalid", "ns1.panel.test")
	pdnsutil("set-kind", "catalog.invalid", "producer")
	pdnsutil("create-zone", "example.test", "ns1.panel.test")
	pdnsutil("set-kind", "example.test", "primary")
	pdnsutil("set-catalog", "example.test", "catalog.invalid")

	keys := map[string]string{"ns2": "panel-ns-node2-g1", "ns3": "panel-ns-node3-g1"}
	secrets := map[string]string{"ns2": newSecret(t), "ns3": newSecret(t)}
	for n, k := range keys {
		pdnsutil("import-tsig-key", k, "hmac-sha256", secrets[n])
	}
	allow := func(zones ...string) {
		for _, z := range zones {
			pdnsutil(append([]string{"set-meta", z, "TSIG-ALLOW-AXFR"}, keys["ns2"], keys["ns3"])...)
		}
	}
	allow("catalog.invalid", "example.test")

	// ---- twee secundaires, gestart door Service.Apply (dns.sh enable nagedaan met de compose-instellingen)
	svcs := map[string]*Service{}
	for _, n := range []string{"ns2", "ns3"} {
		name := "panel-test-" + inst + "-" + n
		conf := filepath.Join(t.TempDir(), "dns")
		svcs[n] = &Service{
			Opt: Options{ConfDir: conf, StateFile: filepath.Join(filepath.Dir(conf), "dns.json"), Container: name, Script: "dns.sh", ConfGID: 53},
			Eng: eng, Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
			Script: func(ctx context.Context, env []string, _ string, args ...string) (string, string, int, error) {
				switch args[0] {
				case "enable":
					out, err := d.docker(append(append([]string{"run", "-d", "--quiet", "--name", name, "--network", d.network}, d.labels...),
						"--user", "53:53", "--read-only", "--tmpfs", "/tmp:uid=53,gid=53", "--tmpfs", "/rundir:uid=53,gid=53", "--tmpfs", "/storage:uid=53,gid=53",
						"--sysctl", "net.ipv4.ip_unprivileged_port_start=53", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
						"-v", conf+":/config:ro", knot, "knotd", "-c", "/config/knot.conf")...)
					if err != nil {
						return "", out, 1, nil
					}
				case "disable":
					if out, err := d.docker("rm", "-f", "-v", name); err != nil {
						return "", out, 1, nil
					}
				}
				return "", "", 0, nil
			},
		}
	}
	cfgFor := func(n string) RemoteConfig {
		return RemoteConfig{Enabled: true, Known: true, Catalog: "catalog.invalid.", Primaries: []string{primIP}, TSIG: &TSIG{Name: keys[n], Algorithm: "hmac-sha256", Secret: secrets[n]}}
	}
	for _, n := range []string{"ns2", "ns3"} {
		if err := svcs[n].Apply(ctx, cfgFor(n)); err != nil {
			t.Fatalf("%s apply: %v", n, err)
		}
	}
	secIPs := []string{d.ip(svcs["ns2"].Opt.Container), d.ip(svcs["ns3"].Opt.Container)}
	notifyTo := func(ips ...string) {
		for _, z := range []string{"catalog.invalid", "example.test", "two.test"} {
			if _, err := d.docker("exec", prim, "pdnsutil", "list-zone", z); err == nil {
				pdnsutil(append([]string{"set-meta", z, "ALSO-NOTIFY"}, ips...)...)
			}
		}
	}
	notifyTo(secIPs...)
	primSerial := func(z string) int64 {
		out := d.must("exec", prim, "pdnsutil", "list-zone", z)
		for _, l := range strings.Split(out, "\n") {
			if f := strings.Fields(l); len(f) >= 7 && f[3] == "SOA" {
				var n int64
				fmt.Sscan(f[6], &n)
				return n
			}
		}
		t.Fatalf("no SOA for %s:\n%s", z, out)
		return 0
	}
	hasSerial := func(n, zone string, want int64) func() (bool, string) {
		return func() (bool, string) {
			st := svcs[n].State(ctx)
			s := zoneSerial(st, zone)
			if s != nil && *s >= want {
				return true, ""
			}
			if s != nil {
				return false, fmt.Sprintf("%s: serial %d want %d", n, *s, want)
			}
			return false, fmt.Sprintf("%s: %+v", n, st)
		}
	}
	bump := func(zone string) int64 {
		pdnsutil("increase-serial", zone)
		d.must("exec", prim, "pdns_control", "notify", zone)
		return primSerial(zone)
	}

	// 1+2. Zone op de primaire; beide secundaires nemen hem via de catalog over (AXFR met hun eigen TSIG-sleutel).
	s0 := bump("example.test")
	for _, n := range []string{"ns2", "ns3"} {
		waitFor(t, n+" takes example.test over via the catalog", 60*time.Second, hasSerial(n, "example.test.", s0))
	}
	st := svcs["ns2"].State(ctx)
	if !st.Running || !st.Configured || st.TSIGKey != keys["ns2"]+"." {
		t.Fatalf("state: %+v", st)
	}
	for _, z := range st.Zones {
		if z.Name == "example.test." && (z.LastTransferAt == nil || z.LastRefreshAt == nil || z.Error != nil) {
			t.Fatalf("zone state: %+v", z)
		}
	}
	plog := func() string { out, _ := d.docker("logs", prim); return out }
	for _, n := range []string{"ns2", "ns3"} {
		if !strings.Contains(plog(), "authorized key '"+keys[n]+"'") {
			t.Fatalf("primary did not see an AXFR with key %s:\n%s", keys[n], plog())
		}
	}
	// Een nieuwe zone komt er via de catalog vanzelf bij.
	pdnsutil("create-zone", "two.test", "ns1.panel.test")
	pdnsutil("set-kind", "two.test", "primary")
	pdnsutil("set-catalog", "two.test", "catalog.invalid")
	allow("two.test")
	notifyTo(secIPs...)
	t2 := bump("two.test")
	d.must("exec", prim, "pdns_control", "notify", "catalog.invalid")
	for _, n := range []string{"ns2", "ns3"} {
		waitFor(t, n+" adds two.test from the catalog", 60*time.Second, hasSerial(n, "two.test.", t2))
	}

	// 3. Recordwijziging gaat met NOTIFY mee: de serial stijgt op beide en het record is er.
	pdnsutil("add-record", "example.test", "www.example.test.", "A", "3600", "192.0.2.10")
	s1 := bump("example.test")
	if s1 <= s0 {
		t.Fatalf("serial did not rise: %d -> %d", s0, s1)
	}
	for _, n := range []string{"ns2", "ns3"} {
		waitFor(t, n+" follows the NOTIFY", 30*time.Second, hasSerial(n, "example.test.", s1))
		out := d.must("exec", svcs[n].Opt.Container, "kdig", "@127.0.0.1", "+short", "www.example.test", "A")
		if out != "192.0.2.10" {
			t.Fatalf("%s answers %q", n, out)
		}
	}
	// Geen recursie: een naam buiten de zones krijgt geen antwoord met data (REFUSED).
	if out := d.must("exec", svcs["ns2"].Opt.Container, "kdig", "@127.0.0.1", "example.org", "A"); !strings.Contains(out, "REFUSED") {
		t.Fatalf("not refused:\n%s", out)
	}
	// Geen uitgaande transfers vanaf een secundaire.
	if out, _ := d.docker("exec", svcs["ns3"].Opt.Container, "kdig", "@"+secIPs[0], "AXFR", "example.test", "-y", "hmac-sha256:"+keys["ns3"]+":"+secrets["ns3"]); !strings.Contains(out, "REFUSED") && !strings.Contains(out, "NOTAUTH") {
		t.Fatalf("secondary serves AXFR:\n%s", out)
	}

	// 4. Sleutel roteren (ns2): nieuwe sleutel op de primaire, de oude eruit; de daemon herlaadt Knot zonder herstart.
	old := secrets["ns2"]
	oldName := keys["ns2"]
	keys["ns2"], secrets["ns2"] = "panel-ns-node2-g2", newSecret(t)
	pdnsutil("import-tsig-key", keys["ns2"], "hmac-sha256", secrets["ns2"])
	allow("catalog.invalid", "example.test", "two.test")
	startedBefore := d.must("inspect", "-f", "{{.State.StartedAt}}", svcs["ns2"].Opt.Container)
	if err := svcs["ns2"].Apply(ctx, cfgFor("ns2")); err != nil {
		t.Fatalf("rotate apply: %v", err)
	}
	if d.must("inspect", "-f", "{{.State.StartedAt}}", svcs["ns2"].Opt.Container) != startedBefore {
		t.Fatal("rotation restarted the container instead of reloading")
	}
	pdnsutil("add-record", "example.test", "rot.example.test.", "A", "3600", "192.0.2.11")
	s2 := bump("example.test")
	waitFor(t, "ns2 transfers with the new key", 30*time.Second, hasSerial("ns2", "example.test.", s2))
	if !strings.Contains(plog(), "authorized key '"+keys["ns2"]+"'") {
		t.Fatal("primary did not see the new key")
	}

	// 5. Verkeerde TSIG wordt geweigerd: de oude sleutel, een vervalst geheim, en zonder sleutel.
	axfr := func(key string) string {
		args := []string{"exec", svcs["ns2"].Opt.Container, "kdig", "@" + primIP, "AXFR", "example.test"}
		if key != "" {
			args = append(args, "-y", key)
		}
		out, _ := d.docker(args...)
		return out
	}
	if out := axfr("hmac-sha256:" + keys["ns3"] + ":" + secrets["ns3"]); !strings.Contains(out, "192.0.2.10") {
		t.Fatalf("valid key refused:\n%s", out)
	}
	for _, bad := range []string{"hmac-sha256:" + oldName + ":" + old, "hmac-sha256:" + keys["ns3"] + ":" + newSecret(t), ""} {
		if out := axfr(bad); strings.Contains(out, "192.0.2.10") {
			t.Fatalf("AXFR with %q was allowed:\n%s", bad, out)
		}
	}
	// Ook de secundaire zelf: Knot met een verkeerd geheim krijgt geen nieuwe serial.
	bogus := cfgFor("ns3")
	bogus.TSIG.Secret = newSecret(t)
	if err := svcs["ns3"].Apply(ctx, bogus); err != nil {
		t.Fatalf("apply bogus: %v", err)
	}
	pdnsutil("add-record", "example.test", "bad.example.test.", "A", "3600", "192.0.2.12")
	s3 := bump("example.test")
	waitFor(t, "ns2 still follows", 30*time.Second, hasSerial("ns2", "example.test.", s3))
	time.Sleep(3 * time.Second)
	if s := zoneSerial(svcs["ns3"].State(ctx), "example.test."); s == nil || *s >= s3 {
		t.Fatalf("ns3 with a wrong key got serial %v (want < %d)", s, s3)
	}
	waitFor(t, "the failed transfer in the Knot log", 20*time.Second, func() (bool, string) {
		out, _ := d.docker("logs", svcs["ns3"].Opt.Container)
		return strings.Contains(out, "error") || strings.Contains(out, "failed"), ""
	})
	if err := svcs["ns3"].Apply(ctx, cfgFor("ns3")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "ns3 recovers with the right key", 60*time.Second, func() (bool, string) {
		_, _ = svcs["ns3"].knotc(ctx, "zone-refresh", "example.test.")
		return hasSerial("ns3", "example.test.", s3)()
	})

	// 6. Secundaire uitzetten (ns3): de primaire laat zijn sleutel en NOTIFY los (dat doet dns-primary met de
	// nameserverlijst), de daemon stopt de dienst en haalt het geheim van schijf. ns2 werkt gewoon door.
	for _, z := range []string{"catalog.invalid", "example.test", "two.test"} {
		pdnsutil("set-meta", z, "TSIG-ALLOW-AXFR", keys["ns2"])
	}
	notifyTo(secIPs[0])
	if err := svcs["ns3"].Apply(ctx, RemoteConfig{Enabled: false, Known: true}); err != nil {
		t.Fatalf("disable: %v", err)
	}
	if _, err := d.docker("inspect", svcs["ns3"].Opt.Container); err == nil {
		t.Fatal("ns3 container still exists")
	}
	if _, err := os.Stat(filepath.Join(svcs["ns3"].Opt.ConfDir, "knot.conf")); !os.IsNotExist(err) {
		t.Fatalf("knot.conf of ns3 still there: %v", err)
	}
	if out := axfr("hmac-sha256:" + keys["ns3"] + ":" + secrets["ns3"]); strings.Contains(out, "192.0.2.10") {
		t.Fatal("disabled secondary's key still allowed")
	}
	s4 := bump("example.test")
	waitFor(t, "ns2 after ns3 was switched off", 30*time.Second, hasSerial("ns2", "example.test.", s4))
}
