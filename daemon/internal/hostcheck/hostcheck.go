// Package hostcheck controleert de host-hardening van een node (checklist na installatie): DNS-resolver,
// hostnaam als FQDN, /etc/hosts bij een mailhost, tijdsynchronisatie, SSH-instellingen en een firewall.
//
// Alles is alleen-lezen: bestanden worden gelezen onder Root (productie "/", tests een nep-rootfs in een
// tijdelijke map) en commando's (timedatectl, systemctl is-active, chronyc) lopen via Run, zodat tests ze
// kunnen vervangen. De enige schrijfactie is Fix("enable_ntp") (timedatectl set-ntp true): veilig en omkeerbaar.
// SSH en firewall worden nooit automatisch aangepast (risico op buitensluiten); het panel toont de commando's.
package hostcheck

import (
	"bufio"
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
)

// Status van één check.
const (
	OK      = "ok"
	Warn    = "warn"
	Fail    = "fail"
	Unknown = "unknown"
)

// Check is één regel van het rapport. Code is een vaste, vertaalbare uitkomst (het panel maakt er tekst van);
// Data bevat de waarden voor die tekst. Fix is een toegestane, veilige herstelactie (leeg = geen).
type Check struct {
	ID     string            `json:"id"`
	Status string            `json:"status"`
	Code   string            `json:"code"`
	Data   map[string]string `json:"data,omitempty"`
	Fix    string            `json:"fix,omitempty"`
}

// Report is het antwoord van GET /api/system/host-checks.
type Report struct {
	CheckedAt time.Time `json:"checked_at"`
	Hostname  string    `json:"hostname"`
	Checks    []Check   `json:"checks"`
}

// Runner voert een commando uit en geeft stdout terug.
type Runner func(ctx context.Context, name string, args ...string) (string, error)

// Checker voert de checks uit. Lege velden krijgen een standaard.
type Checker struct {
	// Root waaronder /etc, /run enz. gelezen worden ("" = "/").
	Root string
	// MailHostname (MAIL_HOSTNAME): niet leeg = deze node is een mailhost.
	MailHostname string
	// LookupName: publieke naam voor de resolvertest (standaard "cloudflare.com").
	LookupName string
	Run        Runner
	Lookup     func(ctx context.Context, host string) ([]string, error)
	Hostname   func() (string, error)
	Now        func() time.Time
}

// FixActions zijn de herstelacties die Fix accepteert.
var FixActions = []string{"enable_ntp"}

// ErrUnknownFix: actie niet toegestaan.
var ErrUnknownFix = errors.New("unknown fix action")

func (c *Checker) root() string {
	if c.Root == "" {
		return "/"
	}
	return c.Root
}

func (c *Checker) file(p string) string { return filepath.Join(c.root(), filepath.FromSlash(p)) }

func (c *Checker) read(p string) (string, error) {
	b, err := os.ReadFile(c.file(p))
	return string(b), err
}

func (c *Checker) run(ctx context.Context, name string, args ...string) (string, error) {
	if c.Run != nil {
		return c.Run(ctx, name, args...)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C", "SYSTEMD_PAGER=", "SYSTEMD_COLORS=0")
	out, err := cmd.Output()
	return string(out), err
}

// Run voert alle checks uit (hooguit ~15 s).
func (c *Checker) RunAll(ctx context.Context) Report {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	now := time.Now
	if c.Now != nil {
		now = c.Now
	}
	host := c.hostname()
	r := Report{CheckedAt: now().UTC(), Hostname: host}
	r.Checks = append(r.Checks, c.checkResolver(ctx))
	r.Checks = append(r.Checks, c.checkFQDN(host))
	r.Checks = append(r.Checks, c.checkHosts(host))
	r.Checks = append(r.Checks, c.checkTime(ctx))
	r.Checks = append(r.Checks, c.checkSSH()...)
	r.Checks = append(r.Checks, c.checkFirewall(ctx))
	return r
}

// Fix voert een toegestane herstelactie uit.
func (c *Checker) Fix(ctx context.Context, action string) error {
	switch action {
	case "enable_ntp":
		_, err := c.run(ctx, "timedatectl", "set-ntp", "true")
		return err
	}
	return ErrUnknownFix
}

// ---------- DNS-resolver ----------

func (c *Checker) nameservers() []string {
	s, err := c.read("/etc/resolv.conf")
	if err != nil {
		return nil
	}
	var out []string
	for _, l := range strings.Split(s, "\n") {
		f := strings.Fields(l)
		if len(f) >= 2 && f[0] == "nameserver" {
			out = append(out, f[1])
		}
	}
	return out
}

func (c *Checker) checkResolver(ctx context.Context) Check {
	ch := Check{ID: "dns_resolver", Data: map[string]string{}}
	ns := c.nameservers()
	ch.Data["nameservers"] = strings.Join(ns, ", ")
	name := c.LookupName
	if name == "" {
		name = "cloudflare.com"
	}
	ch.Data["name"] = name
	if len(ns) == 0 {
		ch.Status, ch.Code = Fail, "no_nameservers"
		return ch
	}
	if slices.Contains(ns, "127.0.0.53") {
		ch.Data["resolved"] = "true"
	}
	lookup := c.Lookup
	if lookup == nil {
		lookup = net.DefaultResolver.LookupHost
	}
	lctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addrs, err := lookup(lctx, name)
	if err != nil || len(addrs) == 0 {
		ch.Status, ch.Code = Fail, "lookup_failed"
		if err != nil {
			ch.Data["error"] = err.Error()
		}
		return ch
	}
	ch.Status, ch.Code = OK, "ok"
	return ch
}

// ---------- hostnaam en /etc/hosts ----------

func (c *Checker) hostname() string {
	if c.Hostname != nil {
		if h, err := c.Hostname(); err == nil {
			return strings.TrimSpace(h)
		}
	}
	if s, err := c.read("/etc/hostname"); err == nil {
		for _, l := range strings.Split(s, "\n") {
			if l = strings.TrimSpace(l); l != "" && !strings.HasPrefix(l, "#") {
				return l
			}
		}
	}
	if c.Root == "" || c.Root == "/" {
		h, _ := os.Hostname()
		return h
	}
	return ""
}

func isFQDN(h string) bool {
	h = strings.TrimSuffix(strings.ToLower(h), ".")
	if !strings.Contains(h, ".") || strings.HasSuffix(h, ".localdomain") || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".localhost") {
		return false
	}
	return net.ParseIP(h) == nil
}

func (c *Checker) mailhost() bool { return strings.TrimSpace(c.MailHostname) != "" }

func (c *Checker) checkFQDN(host string) Check {
	ch := Check{ID: "hostname_fqdn", Data: map[string]string{"hostname": host, "mail_hostname": c.MailHostname}}
	switch {
	case host == "":
		ch.Status, ch.Code = Unknown, "unknown"
	case isFQDN(host):
		ch.Status, ch.Code = OK, "ok"
	case c.mailhost():
		ch.Status, ch.Code = Fail, "not_fqdn"
	default:
		ch.Status, ch.Code = Warn, "not_fqdn"
	}
	return ch
}

// checkHosts: bij een mailhost mag de eigen naam (hostnaam of MAIL_HOSTNAME) in /etc/hosts niet naar 127.x wijzen
// (Postfix/Rspamd zien dan zichzelf op loopback, HELO en SPF kloppen niet).
func (c *Checker) checkHosts(host string) Check {
	ch := Check{ID: "hosts_mapping", Data: map[string]string{"hostname": host, "mail_hostname": c.MailHostname}}
	s, err := c.read("/etc/hosts")
	if err != nil {
		ch.Status, ch.Code = Unknown, "unreadable"
		return ch
	}
	names := map[string]bool{}
	for _, n := range []string{host, c.MailHostname} {
		n = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(n), "."))
		if n != "" {
			names[n] = true
			if short, _, ok := strings.Cut(n, "."); ok && n == strings.ToLower(host) {
				names[short] = true
			}
		}
	}
	var hits []string
	for _, l := range strings.Split(s, "\n") {
		if i := strings.IndexByte(l, '#'); i >= 0 {
			l = l[:i]
		}
		f := strings.Fields(l)
		if len(f) < 2 || !strings.HasPrefix(f[0], "127.") {
			continue
		}
		for _, n := range f[1:] {
			if names[strings.ToLower(strings.TrimSuffix(n, "."))] {
				hits = append(hits, f[0]+" "+n)
			}
		}
	}
	ch.Data["lines"] = strings.Join(hits, "; ")
	switch {
	case !c.mailhost():
		ch.Status, ch.Code = OK, "not_mailhost"
	case len(hits) > 0:
		ch.Status, ch.Code = Fail, "loopback"
	default:
		ch.Status, ch.Code = OK, "ok"
	}
	return ch
}

// ---------- tijd ----------

func parseKV(s string) map[string]string {
	m := map[string]string{}
	for _, l := range strings.Split(s, "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(l), "="); ok {
			m[k] = v
		}
	}
	return m
}

func (c *Checker) checkTime(ctx context.Context) Check {
	ch := Check{ID: "time_sync", Data: map[string]string{}}
	if out, err := c.run(ctx, "timedatectl", "show", "-p", "NTP", "-p", "NTPSynchronized", "-p", "Timezone"); err == nil {
		kv := parseKV(out)
		ch.Data["source"] = "timedatectl"
		ch.Data["timezone"] = kv["Timezone"]
		switch {
		case kv["NTPSynchronized"] == "yes":
			ch.Status, ch.Code = OK, "ok"
		case kv["NTP"] == "no":
			ch.Status, ch.Code, ch.Fix = Fail, "ntp_off", "enable_ntp"
		case kv["NTP"] == "yes":
			ch.Status, ch.Code = Warn, "not_synced"
		default:
			ch.Status, ch.Code = Unknown, "unknown"
		}
		return ch
	}
	// Zonder timedatectl (of D-Bus): timesyncd zet dit bestand zodra hij gesynchroniseerd is; anders chrony.
	if _, err := os.Stat(c.file("/run/systemd/timesync/synchronized")); err == nil {
		ch.Data["source"] = "timesyncd"
		ch.Status, ch.Code = OK, "ok"
		return ch
	}
	if out, err := c.run(ctx, "chronyc", "tracking"); err == nil {
		ch.Data["source"] = "chrony"
		for _, l := range strings.Split(out, "\n") {
			if k, v, ok := strings.Cut(l, ":"); ok && strings.TrimSpace(k) == "Leap status" {
				if strings.TrimSpace(v) == "Normal" {
					ch.Status, ch.Code = OK, "ok"
				} else {
					ch.Status, ch.Code = Warn, "not_synced"
				}
				return ch
			}
		}
	}
	ch.Status, ch.Code = Unknown, "unknown"
	return ch
}

// ---------- SSH ----------

// sshdConfig leest sshd_config met Include zoals sshd: de eerste waarde wint, Match-blokken tellen niet mee
// (die gelden alleen voor bepaalde gebruikers/adressen). ok=false: geen OpenSSH-server gevonden.
func (c *Checker) sshdConfig() (map[string]string, []string, bool) {
	if _, err := os.Stat(c.file("/etc/ssh/sshd_config")); err != nil {
		return nil, nil, false
	}
	vals := map[string]string{}
	src := map[string]string{}
	var files []string
	seen := map[string]bool{}
	var parse func(p string, depth int)
	parse = func(p string, depth int) {
		if depth > 8 || seen[p] {
			return
		}
		seen[p] = true
		f, err := os.Open(c.file(p))
		if err != nil {
			return
		}
		defer f.Close()
		files = append(files, p)
		sc := bufio.NewScanner(f)
		inMatch := false
		for sc.Scan() {
			l := strings.TrimSpace(sc.Text())
			if l == "" || strings.HasPrefix(l, "#") {
				continue
			}
			k, v, _ := strings.Cut(strings.ReplaceAll(l, "\t", " "), " ")
			if i := strings.IndexByte(k, '='); i >= 0 {
				k, v = k[:i], k[i+1:]+" "+v
			}
			key := strings.ToLower(k)
			v = strings.Trim(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(v), "=")), "\"")
			if key == "match" {
				inMatch = true
				continue
			}
			if inMatch {
				continue
			}
			if key == "include" {
				for _, pat := range strings.Fields(v) {
					if !strings.HasPrefix(pat, "/") {
						pat = "/etc/ssh/" + pat
					}
					matches, _ := filepath.Glob(c.file(pat))
					sort.Strings(matches)
					for _, m := range matches {
						rel, err := filepath.Rel(c.root(), m)
						if err == nil {
							parse(path.Clean("/"+filepath.ToSlash(rel)), depth+1)
						}
					}
				}
				continue
			}
			if _, ok := vals[key]; !ok {
				vals[key] = strings.ToLower(v)
				src[key] = p
			}
		}
	}
	parse("/etc/ssh/sshd_config", 0)
	for k, p := range src {
		vals[k+"@"] = p
	}
	return vals, files, true
}

func (c *Checker) checkSSH() []Check {
	pw := Check{ID: "ssh_password_auth", Data: map[string]string{}}
	root := Check{ID: "ssh_root_login", Data: map[string]string{}}
	vals, _, ok := c.sshdConfig()
	if !ok {
		pw.Status, pw.Code = Unknown, "no_sshd"
		root.Status, root.Code = Unknown, "no_sshd"
		return []Check{pw, root}
	}
	pwv, set := vals["passwordauthentication"]
	if !set {
		pwv = "yes" // standaard van OpenSSH
	}
	pw.Data["value"], pw.Data["file"] = pwv, vals["passwordauthentication@"]
	if pwv == "no" {
		pw.Status, pw.Code = OK, "ok"
	} else {
		pw.Status, pw.Code = Warn, "enabled"
	}
	rv, set := vals["permitrootlogin"]
	if !set {
		rv = "prohibit-password" // standaard sinds OpenSSH 7.0
	}
	root.Data["value"], root.Data["file"] = rv, vals["permitrootlogin@"]
	switch rv {
	case "no", "prohibit-password", "without-password", "forced-commands-only":
		root.Status, root.Code = OK, "ok"
	default:
		root.Status, root.Code = Warn, "password_allowed"
		if pwv != "no" {
			// root met wachtwoord van buitenaf: het eerste waar brute force op mikt.
			root.Status = Fail
		}
	}
	return []Check{pw, root}
}

// ---------- firewall ----------

func (c *Checker) active(ctx context.Context, unit string) bool {
	out, err := c.run(ctx, "systemctl", "is-active", unit)
	return err == nil && strings.TrimSpace(out) == "active"
}

func (c *Checker) checkFirewall(ctx context.Context) Check {
	ch := Check{ID: "firewall", Data: map[string]string{}}
	if s, err := c.read("/etc/ufw/ufw.conf"); err == nil {
		ch.Data["ufw_installed"] = "true"
		if strings.EqualFold(parseKV(s)["ENABLED"], "yes") {
			ch.Status, ch.Code = OK, "ok"
			ch.Data["firewall"] = "ufw"
			return ch
		}
	}
	for _, u := range []string{"firewalld", "nftables"} {
		if c.active(ctx, u) {
			ch.Status, ch.Code = OK, "ok"
			ch.Data["firewall"] = u
			return ch
		}
	}
	ch.Status, ch.Code = Warn, "none"
	return ch
}
