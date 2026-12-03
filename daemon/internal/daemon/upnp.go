package daemon

import (
	"net/netip"

	"panel/daemon/internal/spec"
	"panel/daemon/internal/upnp"
)

// upnpPorts: de poorten die in de router open moeten. Alleen gameservers en diensten voor buiten; nooit de daemon-API,
// databases of het beheer.
func (d *Daemon) upnpPorts(set upnp.Settings) []upnp.Port {
	var out []upnp.Port
	add := func(kind string, proto string, ports ...int) {
		for _, p := range ports {
			out = append(out, upnp.Port{Port: p, Proto: proto, Kind: kind})
		}
	}
	if set.SFTP && d.cfg.SFTPPort != 0 {
		add("sftp", "tcp", d.cfg.SFTPPort)
	}
	if set.Web {
		if d.cfg.HTTPMode == "direct" && d.cfg.TLSPort == 0 {
			add("web", "tcp", 80, 443)
			add("web", "udp", 443)
		}
		if d.cfg.TLSPort != 0 {
			add("web", "tcp", d.cfg.TLSPort)
		}
	}
	if set.Mail && d.mail != nil && d.mail.Hostname() != "" {
		add("mail", "tcp", 25, 465, 587, 993, 4190)
	}
	if set.Games {
		lan := outboundIP()
		for _, s := range d.mgr.List() {
			out = append(out, gamePorts(s.Spec(), lan)...)
		}
	}
	return out
}

func gamePorts(sp spec.ServerSpec, lan string) []upnp.Port {
	if sp.Type == "web" {
		return nil
	}
	var out []upnp.Port
	for _, a := range sp.Allocations {
		// Alleen poorten die op het LAN-adres luisteren (niet bv. 127.0.0.1 of een ander adres).
		if ip, err := netip.ParseAddr(a.IP); err != nil || (!ip.IsUnspecified() && a.IP != lan) {
			continue
		}
		for _, proto := range a.Protocols() {
			out = append(out, upnp.Port{Port: a.Port, Proto: proto, Kind: "game", ServerUUID: sp.UUID})
		}
	}
	return out
}
