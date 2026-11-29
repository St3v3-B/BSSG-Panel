// Package dnsnode beheert de secundaire nameserver op een node: Knot DNS in de container DNS_CONTAINER
// (compose-profiel "dns" in deploy/docker-compose.node.yml). Zie docs/dns.md, "Secundaire nameservers op nodes".
//
// Keuze Knot DNS (en niet PowerDNS als secundaire): Knot heeft response rate limiting ingebouwd (mod-rrl; PowerDNS
// Authoritative heeft geen RRL en zou dnsdist ervoor nodig hebben), leest catalog zones (RFC 9432, versie 2) als
// consumer, gebruikt een eigen LMDB-database (journal, timers, catalogus) op één volume, recurseert nooit en draait
// als één klein proces zonder root (uid 53). De primaire blijft PowerDNS (gpgsql) op de panelmachine; zones komen via
// de catalog zone plus AXFR/IXFR met een TSIG-sleutel per secundaire, wijzigingen via NOTIFY.
//
// Alles komt van het panel (GET /api/remote/dns): de daemon schrijft knot.conf en houdt geen eigen keuzes bij.
package dnsnode

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"strings"
)

// RemoteConfig is het antwoord van GET /api/remote/dns (panel-remote.yaml, DnsConfig).
type RemoteConfig struct {
	Enabled   bool     `json:"enabled"`
	Known     bool     `json:"known"`
	Hostname  string   `json:"hostname,omitempty"`
	Catalog   string   `json:"catalog,omitempty"`
	Primaries []string `json:"primaries,omitempty"`
	TSIG      *TSIG    `json:"tsig,omitempty"`
	RRL       *RRL     `json:"rrl,omitempty"`
}

// TSIG is de sleutel waarmee deze secundaire transfers bij de primaire vraagt.
type TSIG struct {
	Name      string `json:"name"`
	Algorithm string `json:"algorithm"`
	Secret    string `json:"secret"`
}

// RRL: response rate limiting (mod-rrl), per seconde per netblok (/24 resp. /56).
type RRL struct {
	RateLimit int `json:"rate_limit"`
	Slip      int `json:"slip"`
}

// Standaardwaarden.
const (
	DefaultCatalog   = "catalog.invalid."
	DefaultRateLimit = 200
	DefaultSlip      = 2
)

var reName = regexp.MustCompile(`^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+$`)

// ErrInvalid: de configuratie van het panel is onbruikbaar (wordt dan niet toegepast).
var ErrInvalid = errors.New("invalid dns config")

// fqdn: kleine letters, met punt aan het eind.
func fqdn(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if s != "" && !strings.HasSuffix(s, ".") {
		s += "."
	}
	return s
}

// Normalize controleert een ingeschakelde configuratie en vult standaarden in. Elke waarde die in knot.conf komt is
// hierna een geldige naam, een IP-adres, base64 of een getal: niets uit het panel kan de configuratie openbreken.
func (c RemoteConfig) Normalize() (RemoteConfig, error) {
	if !c.Enabled {
		return c, nil
	}
	bad := func(f string, a ...any) (RemoteConfig, error) {
		return c, fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(f, a...))
	}
	if c.Catalog = fqdn(c.Catalog); c.Catalog == "" {
		c.Catalog = DefaultCatalog
	}
	if len(c.Catalog) > 253 || !reName.MatchString(c.Catalog) {
		return bad("catalog %q", c.Catalog)
	}
	if len(c.Primaries) == 0 || len(c.Primaries) > 8 {
		return bad("need 1 to 8 primaries")
	}
	prim := make([]string, 0, len(c.Primaries))
	for _, p := range c.Primaries {
		a, err := netip.ParseAddr(strings.TrimSpace(p))
		if err != nil || a.Zone() != "" || a.IsUnspecified() {
			return bad("primary %q", p)
		}
		prim = append(prim, a.Unmap().String())
	}
	c.Primaries = prim
	if c.TSIG == nil {
		return bad("tsig missing")
	}
	t := *c.TSIG
	t.Name = fqdn(t.Name)
	if len(t.Name) > 253 || !reName.MatchString(t.Name) {
		return bad("tsig name %q", t.Name)
	}
	if t.Algorithm == "" {
		t.Algorithm = "hmac-sha256"
	}
	if t.Algorithm != "hmac-sha256" && t.Algorithm != "hmac-sha512" {
		return bad("tsig algorithm %q", t.Algorithm)
	}
	raw, err := base64.StdEncoding.DecodeString(t.Secret)
	if err != nil || len(raw) < 16 || len(raw) > 128 {
		return bad("tsig secret is not 16-128 bytes of base64")
	}
	t.Secret = base64.StdEncoding.EncodeToString(raw)
	c.TSIG = &t
	r := RRL{RateLimit: DefaultRateLimit, Slip: DefaultSlip}
	if c.RRL != nil {
		if c.RRL.RateLimit > 0 && c.RRL.RateLimit <= 100000 {
			r.RateLimit = c.RRL.RateLimit
		}
		if c.RRL.Slip >= 0 && c.RRL.Slip <= 100 {
			r.Slip = c.RRL.Slip
		}
	}
	c.RRL = &r
	return c, nil
}

// Render maakt knot.conf voor een genormaliseerde, ingeschakelde configuratie.
//
//   - Alleen autoritatief (Knot recurseert nooit), identity/version/nsid leeg: niets over de software naar buiten.
//   - Geen uitgaande transfers (geen acl met action transfer): alleen de primaire heeft de volledige zones.
//   - NOTIFY alleen van de adressen van de primaire, ongetekend of met de eigen sleutel. PowerDNS tekent een NOTIFY
//     met de eerste sleutel uit TSIG-ALLOW-AXFR (niet per secundaire), dus de primaire draait met
//     send-signed-notify=no (afspraak met dns-primary). Een NOTIFY start alleen een SOA-controle; de transfer zelf gaat
//     altijd met de TSIG-sleutel van deze node.
//   - RRL voor UDP, UDP-antwoorden max 1232 bytes (geen fragmentatie), beperkt aantal TCP-clients.
func Render(c RemoteConfig) string {
	var b strings.Builder
	addrs := make([]string, 0, len(c.Primaries))
	for _, p := range c.Primaries {
		addrs = append(addrs, p+"@53")
	}
	w := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	w("# Geschreven door panel-daemon (internal/dnsnode) met de instellingen uit het panel. Niet met de hand wijzigen.")
	w("server:")
	w("    listen: [ 0.0.0.0@53, ::@53 ]")
	w("    rundir: /rundir")
	w(`    identity: ""`)
	w(`    version: ""`)
	w("    udp-max-payload: 1232")
	w("    tcp-max-clients: 250")
	w("    tcp-idle-timeout: 10")
	w("database:")
	w("    storage: /storage")
	w("    journal-db-max-size: 1G")
	w("log:")
	w("  - target: stdout")
	w("    any: info")
	w("key:")
	w("  - id: %s", c.TSIG.Name)
	w("    algorithm: %s", c.TSIG.Algorithm)
	w("    secret: %s", c.TSIG.Secret)
	w("remote:")
	w("  - id: primary")
	w("    address: [ %s ]", strings.Join(addrs, ", "))
	w("    key: %s", c.TSIG.Name)
	w("acl:")
	w("  - id: notify_from_primary")
	w("    address: [ %s ]", strings.Join(c.Primaries, ", "))
	w("    action: notify")
	w("  - id: notify_from_primary_tsig")
	w("    address: [ %s ]", strings.Join(c.Primaries, ", "))
	w("    key: %s", c.TSIG.Name)
	w("    action: notify")
	w("mod-rrl:")
	w("  - id: rrl")
	w("    rate-limit: %d", c.RRL.RateLimit)
	w("    slip: %d", c.RRL.Slip)
	w("template:")
	w("  - id: default")
	w("    global-module: mod-rrl/rrl")
	w("  - id: member")
	w("    master: primary")
	w("    acl: [ notify_from_primary, notify_from_primary_tsig ]")
	w("    zonefile-sync: -1")
	w("    zonefile-load: none")
	w("    journal-content: all")
	w("    journal-max-usage: 16M")
	w("    semantic-checks: off")
	w("zone:")
	w("  - domain: %s", c.Catalog)
	w("    master: primary")
	w("    acl: [ notify_from_primary, notify_from_primary_tsig ]")
	w("    catalog-role: interpret")
	w("    catalog-template: member")
	w("    zonefile-sync: -1")
	w("    zonefile-load: none")
	w("    journal-content: all")
	return b.String()
}
