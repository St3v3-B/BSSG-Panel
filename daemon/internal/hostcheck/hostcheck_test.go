package hostcheck

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// nep-rootfs in een tijdelijke map; de echte /etc wordt nooit gelezen.
func fakeRoot(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for p, s := range files {
		full := filepath.Join(root, filepath.FromSlash(p))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

type fakeRun struct {
	out   map[string]string
	calls []string
}

func (f *fakeRun) run(_ context.Context, name string, args ...string) (string, error) {
	k := strings.Join(append([]string{name}, args...), " ")
	f.calls = append(f.calls, k)
	for prefix, out := range f.out {
		if strings.HasPrefix(k, prefix) {
			return out, nil
		}
	}
	return "", errors.New("not found")
}

func lookupOK(context.Context, string) ([]string, error) { return []string{"104.16.132.229"}, nil }

func byID(r Report) map[string]Check {
	m := map[string]Check{}
	for _, c := range r.Checks {
		m[c.ID] = c
	}
	return m
}

func TestHardenedHost(t *testing.T) {
	root := fakeRoot(t, map[string]string{
		"/etc/resolv.conf":     "nameserver 127.0.0.53\noptions edns0\n",
		"/etc/hostname":        "node1.test\n",
		"/etc/hosts":           "127.0.0.1 localhost\n203.0.113.5 node1.test node1\n",
		"/etc/ssh/sshd_config": "Include /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication yes\n",
		"/etc/ssh/sshd_config.d/00-hardening.conf": "PasswordAuthentication no\nPermitRootLogin prohibit-password\n",
		"/etc/ufw/ufw.conf":                        "# comment\nENABLED=yes\nLOGLEVEL=low\n",
	})
	fr := &fakeRun{out: map[string]string{"timedatectl show": "NTP=yes\nNTPSynchronized=yes\nTimezone=Europe/Amsterdam\n"}}
	c := &Checker{Root: root, MailHostname: "mail.node1.test", Run: fr.run, Lookup: lookupOK}
	r := c.RunAll(context.Background())
	if r.Hostname != "node1.test" {
		t.Fatalf("hostname = %q", r.Hostname)
	}
	for _, ch := range r.Checks {
		if ch.Status != OK {
			t.Errorf("%s = %s (%s) %v", ch.ID, ch.Status, ch.Code, ch.Data)
		}
	}
	if got := byID(r)["dns_resolver"].Data["resolved"]; got != "true" {
		t.Errorf("resolved flag = %q", got)
	}
	if got := byID(r)["ssh_password_auth"].Data["file"]; got != "/etc/ssh/sshd_config.d/00-hardening.conf" {
		t.Errorf("file = %q", got)
	}
}

func TestFreshVPS(t *testing.T) {
	root := fakeRoot(t, map[string]string{
		"/etc/resolv.conf":     "# leeg\n",
		"/etc/hostname":        "vps123\n",
		"/etc/hosts":           "127.0.0.1 localhost\n127.0.1.1 vps123.node1.test vps123\n",
		"/etc/ssh/sshd_config": "#PasswordAuthentication yes\nPermitRootLogin yes\nMatch User backup\n  PasswordAuthentication no\n",
	})
	fr := &fakeRun{out: map[string]string{"timedatectl show": "NTP=no\nNTPSynchronized=no\n"}}
	c := &Checker{Root: root, MailHostname: "vps123.node1.test", Run: fr.run, Lookup: lookupOK}
	m := byID(c.RunAll(context.Background()))
	want := map[string][2]string{
		"dns_resolver":      {Fail, "no_nameservers"},
		"hostname_fqdn":     {Fail, "not_fqdn"},
		"hosts_mapping":     {Fail, "loopback"},
		"time_sync":         {Fail, "ntp_off"},
		"ssh_password_auth": {Warn, "enabled"},
		"ssh_root_login":    {Fail, "password_allowed"},
		"firewall":          {Warn, "none"},
	}
	for id, w := range want {
		if m[id].Status != w[0] || m[id].Code != w[1] {
			t.Errorf("%s = %s/%s, want %s/%s", id, m[id].Status, m[id].Code, w[0], w[1])
		}
	}
	if m["time_sync"].Fix != "enable_ntp" {
		t.Errorf("time fix = %q", m["time_sync"].Fix)
	}
	if m["ssh_password_auth"].Fix != "" || m["firewall"].Fix != "" {
		t.Error("ssh/firewall must never offer an automatic fix")
	}
	if !strings.Contains(m["hosts_mapping"].Data["lines"], "127.0.1.1 vps123") {
		t.Errorf("lines = %q", m["hosts_mapping"].Data["lines"])
	}
}

func TestNonMailHostAndFallbacks(t *testing.T) {
	root := fakeRoot(t, map[string]string{
		"/etc/resolv.conf":                   "nameserver 1.1.1.1\n",
		"/etc/hostname":                      "node2\n",
		"/etc/hosts":                         "127.0.1.1 node2\n",
		"/run/systemd/timesync/synchronized": "",
	})
	fr := &fakeRun{out: map[string]string{"systemctl is-active nftables": "active\n"}}
	lookupErr := func(context.Context, string) ([]string, error) { return nil, errors.New("no such host") }
	c := &Checker{Root: root, Run: fr.run, Lookup: lookupErr}
	m := byID(c.RunAll(context.Background()))
	if m["dns_resolver"].Status != Fail || m["dns_resolver"].Code != "lookup_failed" || m["dns_resolver"].Data["error"] == "" {
		t.Errorf("resolver = %+v", m["dns_resolver"])
	}
	if m["hostname_fqdn"].Status != Warn {
		t.Errorf("fqdn = %+v", m["hostname_fqdn"])
	}
	if m["hosts_mapping"].Status != OK || m["hosts_mapping"].Code != "not_mailhost" {
		t.Errorf("hosts = %+v", m["hosts_mapping"])
	}
	if m["time_sync"].Status != OK || m["time_sync"].Data["source"] != "timesyncd" {
		t.Errorf("time = %+v", m["time_sync"])
	}
	if m["ssh_password_auth"].Code != "no_sshd" || m["ssh_password_auth"].Status != Unknown {
		t.Errorf("ssh = %+v", m["ssh_password_auth"])
	}
	if m["firewall"].Status != OK || m["firewall"].Data["firewall"] != "nftables" {
		t.Errorf("firewall = %+v", m["firewall"])
	}
}

func TestSSHDefaultsAndChrony(t *testing.T) {
	root := fakeRoot(t, map[string]string{
		"/etc/resolv.conf":     "nameserver 9.9.9.9\n",
		"/etc/hostname":        "n.node1.test",
		"/etc/hosts":           "",
		"/etc/ssh/sshd_config": "Port 22\n",
		"/etc/ufw/ufw.conf":    "ENABLED=no\n",
	})
	fr := &fakeRun{out: map[string]string{"chronyc tracking": "Reference ID    : 0A000001\nLeap status     : Normal\n"}}
	c := &Checker{Root: root, Run: fr.run, Lookup: lookupOK}
	m := byID(c.RunAll(context.Background()))
	if m["ssh_password_auth"].Status != Warn || m["ssh_password_auth"].Data["value"] != "yes" {
		t.Errorf("pw default = %+v", m["ssh_password_auth"])
	}
	if m["ssh_root_login"].Status != OK || m["ssh_root_login"].Data["value"] != "prohibit-password" {
		t.Errorf("root default = %+v", m["ssh_root_login"])
	}
	if m["time_sync"].Status != OK || m["time_sync"].Data["source"] != "chrony" {
		t.Errorf("chrony = %+v", m["time_sync"])
	}
	if m["firewall"].Status != Warn || m["firewall"].Data["ufw_installed"] != "true" {
		t.Errorf("ufw disabled = %+v", m["firewall"])
	}
}

func TestFix(t *testing.T) {
	fr := &fakeRun{out: map[string]string{"timedatectl set-ntp true": ""}}
	c := &Checker{Root: t.TempDir(), Run: fr.run}
	if err := c.Fix(context.Background(), "enable_ntp"); err != nil {
		t.Fatal(err)
	}
	if len(fr.calls) != 1 || fr.calls[0] != "timedatectl set-ntp true" {
		t.Fatalf("calls = %v", fr.calls)
	}
	if err := c.Fix(context.Background(), "disable_ssh_passwords"); !errors.Is(err, ErrUnknownFix) {
		t.Fatalf("err = %v", err)
	}
}
