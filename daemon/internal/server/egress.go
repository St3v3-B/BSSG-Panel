package server

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"strconv"

	"panel/daemon/internal/egress"
)

// EgressAllower is het deel van het egress-filter (internal/egress) dat de manager gebruikt.
type EgressAllower interface {
	AllowTemp(ctx context.Context, src netip.Prefix, dst netip.AddrPort) (func(), error)
}

// SetEgress zet het egress-filter (aanroepen vóór Recover; nil = uit).
func (m *Manager) SetEgress(e EgressAllower) { m.egress = e }

// serverSubnet is het subnet van panel-site-<uuid> (nul als onbekend).
func (m *Manager) serverSubnet(ctx context.Context, uuid string) netip.Prefix {
	nets, err := m.eng.ListNetworks(ctx, map[string]string{LabelManaged: "true", LabelInstance: m.cfg.Instance, LabelRole: RoleSite, LabelUUID: uuid})
	if err != nil {
		return netip.Prefix{}
	}
	for _, n := range nets {
		if n.Name == SiteNetwork(uuid) {
			return n.Subnet
		}
	}
	return netip.Prefix{}
}

// AllowEgress staat de tijdelijke containers van server uuid (op panel-site-<uuid>) toe om
// hostport (host:poort, of host met defPort) te bereiken, ook als dat een adres op het LAN is
// dat het egress-filter anders weigert. Bedoeld voor bestemmingen die de beheerder instelde:
// het S3-doel van een restic-backup en een externe databasehost. De regel geldt voor het hele
// subnet van de server en verdwijnt met release. Zonder filter of voor een publiek adres doet
// het niets; fouten worden gelogd (de operatie probeert het dan gewoon).
func (m *Manager) AllowEgress(ctx context.Context, uuid, hostport string, defPort int) (release func()) {
	release = func() {}
	if m.egress == nil || hostport == "" {
		return release
	}
	host, ps, err := net.SplitHostPort(hostport)
	if err != nil {
		host, ps = hostport, strconv.Itoa(defPort)
	}
	port, err := strconv.Atoi(ps)
	if err != nil || port < 0 || port > 65535 {
		return release
	}
	var ips []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		ips = []netip.Addr{ip}
	} else if ips, err = net.DefaultResolver.LookupNetIP(ctx, "ip4", host); err != nil {
		m.log.Warn("egress: resolving destination failed", "host", host, "err", err)
		return release
	}
	src := m.serverSubnet(ctx, uuid)
	var rels []func()
	for _, ip := range ips {
		ip = ip.Unmap()
		if !ip.Is4() || !egress.IsBlocked(ip) {
			continue
		}
		r, err := m.egress.AllowTemp(ctx, src, netip.AddrPortFrom(ip, uint16(port)))
		if err != nil {
			m.log.Warn("egress: temporary allow failed", "dst", fmt.Sprintf("%s:%d", ip, port), "err", err)
			continue
		}
		rels = append(rels, r)
	}
	return func() {
		for _, r := range rels {
			r()
		}
	}
}
