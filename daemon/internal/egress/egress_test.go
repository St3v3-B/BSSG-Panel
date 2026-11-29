package egress

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
)

// fakeIPT houdt bij welke sprongen er zijn en welke commando's liepen.
type fakeIPT struct {
	mu       sync.Mutex
	cmds     []string
	jumps    map[string]int
	restore  string
	chain    bool
	failRest bool
}

func (f *fakeIPT) run(_ context.Context, stdin, name string, args ...string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.cmds = append(f.cmds, name+" "+strings.Join(args, " "))
	if name == "iptables-restore" {
		if f.failRest {
			return "", errors.New("no iptables")
		}
		f.restore, f.chain = stdin, true
		return "", nil
	}
	if f.jumps == nil {
		f.jumps = map[string]int{}
	}
	a := args[2:] // na -w 5
	key := strings.Join(a[1:], " ")
	switch a[0] {
	case "-C":
		if f.jumps[key] == 0 {
			return "", errors.New("no rule")
		}
	case "-I":
		f.jumps[a[1]+" "+strings.Join(a[3:], " ")]++
	case "-D":
		if f.jumps[key] == 0 {
			return "", errors.New("no rule")
		}
		f.jumps[key]--
	case "-F", "-X":
		if !f.chain {
			return "", errors.New("no chain")
		}
		if a[0] == "-X" {
			f.chain = false
		}
	}
	return "", nil
}

var pool = netip.MustParsePrefix("10.213.0.0/16")

func TestChainName(t *testing.T) {
	if got := ChainName("main"); got != "PANEL-EGRESS-main" {
		t.Fatal(got)
	}
	if got := ChainName("a very/long instance name here"); len(got) != 28 || strings.ContainsAny(got, " /") {
		t.Fatal(got)
	}
}

func TestRestoreRules(t *testing.T) {
	fw := New(Config{Enabled: true, Pool: pool, Instance: "main", Allow: []netip.Prefix{netip.MustParsePrefix("192.0.2.7/32")}}, (&fakeIPT{}).run, nil)
	r := fw.Restore()
	want := []string{
		"*filter",
		":PANEL-EGRESS-main - [0:0]",
		"-A PANEL-EGRESS-main -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN",
		"-A PANEL-EGRESS-main -m conntrack --ctstate DNAT -j RETURN",
		"-A PANEL-EGRESS-main -d 10.213.0.0/16 -m addrtype ! --dst-type LOCAL -j RETURN",
		"-A PANEL-EGRESS-main -p udp -m udp --dport 53 -j RETURN",
		"-A PANEL-EGRESS-main -p tcp -m tcp --dport 53 -j RETURN",
		"-A PANEL-EGRESS-main -d 192.0.2.7/32 -j RETURN",
		"-A PANEL-EGRESS-main -m addrtype --dst-type LOCAL -j REJECT --reject-with icmp-admin-prohibited",
		"-A PANEL-EGRESS-main -d 10.0.0.0/8 -j REJECT --reject-with icmp-admin-prohibited",
		"-A PANEL-EGRESS-main -d 172.16.0.0/12 -j REJECT --reject-with icmp-admin-prohibited",
		"-A PANEL-EGRESS-main -d 192.168.0.0/16 -j REJECT --reject-with icmp-admin-prohibited",
		"-A PANEL-EGRESS-main -d 100.64.0.0/10 -j REJECT --reject-with icmp-admin-prohibited",
		"-A PANEL-EGRESS-main -d 169.254.0.0/16 -j REJECT --reject-with icmp-admin-prohibited",
		"COMMIT",
	}
	if got := strings.Split(strings.TrimSpace(r), "\n"); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("rules:\n%s", r)
	}
}

func TestApplyIdempotentAndRemove(t *testing.T) {
	ipt := &fakeIPT{}
	fw := New(Config{Enabled: true, Pool: pool, Instance: "main"}, ipt.run, nil)
	ctx := context.Background()
	for i := 0; i < 3; i++ {
		if err := fw.Apply(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if ipt.jumps["DOCKER-USER -s 10.213.0.0/16 -j PANEL-EGRESS-main"] != 1 || ipt.jumps["INPUT -s 10.213.0.0/16 -j PANEL-EGRESS-main"] != 1 {
		t.Fatalf("jumps: %v", ipt.jumps)
	}
	if !fw.Present(ctx) {
		t.Fatal("not present")
	}
	for _, c := range ipt.cmds {
		if strings.HasPrefix(c, "iptables -w 5 -I") && !strings.Contains(c, " 1 -s 10.213.0.0/16 ") {
			t.Fatalf("jump not inserted at the top: %s", c)
		}
	}
	// Uitzetten ruimt op.
	off := New(Config{Enabled: false, Pool: pool, Instance: "main"}, ipt.run, nil)
	if err := off.Apply(ctx); err != nil {
		t.Fatal(err)
	}
	if ipt.jumps["DOCKER-USER -s 10.213.0.0/16 -j PANEL-EGRESS-main"] != 0 || ipt.jumps["INPUT -s 10.213.0.0/16 -j PANEL-EGRESS-main"] != 0 || ipt.chain {
		t.Fatalf("not removed: %v chain=%v", ipt.jumps, ipt.chain)
	}
	// Nog een keer uit: geen fout.
	if err := off.Apply(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestApplyErrors(t *testing.T) {
	if err := New(Config{Enabled: true, Instance: "main"}, (&fakeIPT{}).run, nil).Apply(context.Background()); !errors.Is(err, ErrNoPool) {
		t.Fatal(err)
	}
	if err := New(Config{Enabled: true, Pool: pool}, (&fakeIPT{failRest: true}).run, nil).Apply(context.Background()); err == nil {
		t.Fatal("expected error")
	}
}

func TestAllowTemp(t *testing.T) {
	ipt := &fakeIPT{}
	fw := New(Config{Enabled: true, Pool: pool, Instance: "main"}, ipt.run, nil)
	ctx := context.Background()
	src := netip.MustParsePrefix("10.213.0.16/28")
	rel, err := fw.AllowTemp(ctx, src, netip.MustParseAddrPort("192.168.2.20:9000"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(ipt.restore, "-A PANEL-EGRESS-main -s 10.213.0.16/28 -d 192.168.2.20/32 -p tcp -m tcp --dport 9000 -j RETURN\n-A PANEL-EGRESS-main -m addrtype --dst-type LOCAL") {
		t.Fatalf("temp rule missing or after the rejects:\n%s", ipt.restore)
	}
	rel()
	rel()
	if strings.Contains(ipt.restore, "192.168.2.20") {
		t.Fatalf("temp rule not removed:\n%s", ipt.restore)
	}
	// Publiek adres: geen regel nodig.
	n := len(ipt.cmds)
	if _, err := fw.AllowTemp(ctx, src, netip.MustParseAddrPort("203.0.113.5:443")); err != nil || len(ipt.cmds) != n {
		t.Fatalf("public destination changed rules: %v", err)
	}
	// Filter uit: no-op.
	if _, err := New(Config{Pool: pool}, ipt.run, nil).AllowTemp(ctx, src, netip.MustParseAddrPort("10.1.2.3:3306")); err != nil || len(ipt.cmds) != n {
		t.Fatal("disabled filter changed rules")
	}
}

func TestIsBlockedAndParseAllow(t *testing.T) {
	for ip, want := range map[string]bool{"10.1.2.3": true, "172.20.0.1": true, "192.168.2.1": true, "100.64.0.1": true, "169.254.169.254": true, "127.0.0.1": true, "203.0.113.1": false, "172.32.0.1": false} {
		if IsBlocked(netip.MustParseAddr(ip)) != want {
			t.Errorf("%s: want %v", ip, want)
		}
	}
	p, err := ParseAllow(" 192.168.2.20, 10.0.5.0/24 ,")
	if err != nil || len(p) != 2 || p[0].String() != "192.168.2.20/32" || p[1].String() != "10.0.5.0/24" {
		t.Fatal(p, err)
	}
	for _, bad := range []string{"x", "2001:db8::1", "10.0.0.0/33"} {
		if _, err := ParseAllow(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

// TestRulesInNetns laat de echte iptables de regels accepteren, in een eigen (lege)
// netwerk-namespace: de firewall van de host wordt niet aangeraakt. Alleen als root met
// unshare en iptables.
func TestRulesInNetns(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("not root")
	}
	for _, b := range []string{"unshare", "iptables", "iptables-restore"} {
		if _, err := exec.LookPath(b); err != nil {
			t.Skip(b, "missing")
		}
	}
	if err := exec.Command("unshare", "-n", "true").Run(); err != nil {
		t.Skip("unshare -n not allowed:", err)
	}
	// Alle commando's opnemen en daarna in één namespace afspelen.
	var script strings.Builder
	script.WriteString("set -e\niptables -N DOCKER-USER\n")
	rec := func(_ context.Context, stdin, name string, args ...string) (string, error) {
		if stdin != "" {
			script.WriteString("cat <<'EOF' | " + name + " " + strings.Join(args, " ") + "\n" + stdin + "EOF\n")
		} else if args[2] == "-C" {
			return "", errors.New("assume missing") // dan volgt -I
		} else {
			script.WriteString(name + " " + strings.Join(args, " ") + "\n")
		}
		return "", nil
	}
	fw := New(Config{Enabled: true, Pool: pool, Instance: "nstest", Allow: []netip.Prefix{netip.MustParsePrefix("192.0.2.0/24")}}, rec, nil)
	ctx := context.Background()
	if err := fw.Apply(ctx); err != nil {
		t.Fatal(err)
	}
	rel, _ := fw.AllowTemp(ctx, netip.MustParsePrefix("10.213.0.0/28"), netip.MustParseAddrPort("192.168.1.10:9000"))
	_ = rel
	script.WriteString("iptables -S\n")
	out, err := exec.Command("unshare", "-n", "sh", "-c", script.String()).CombinedOutput()
	if err != nil {
		t.Fatalf("%v\n%s\n--- script ---\n%s", err, out, script.String())
	}
	s := string(out)
	for _, want := range []string{
		"-A DOCKER-USER -s 10.213.0.0/16 -j PANEL-EGRESS-nstest",
		"-A INPUT -s 10.213.0.0/16 -j PANEL-EGRESS-nstest",
		"-A PANEL-EGRESS-nstest -m conntrack --ctstate DNAT -j RETURN",
		"-A PANEL-EGRESS-nstest -s 10.213.0.0/28 -d 192.168.1.10/32 -p tcp -m tcp --dport 9000 -j RETURN",
		"-A PANEL-EGRESS-nstest -d 169.254.0.0/16 -j REJECT --reject-with icmp-admin-prohibited",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %q in\n%s", want, s)
		}
	}
	// Precies één set regels (de tweede restore vervangt de keten).
	if n := strings.Count(s, "--ctstate DNAT"); n != 1 {
		t.Errorf("DNAT rule %d times:\n%s", n, s)
	}
}
