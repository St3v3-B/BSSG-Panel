package daemon

import (
	"net/netip"
	"sync"
	"time"

	"panel/daemon/internal/server"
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
		now := time.Now()
		uuids := map[string]bool{}
		for _, s := range d.mgr.List() {
			sp := s.Spec()
			uuids[sp.UUID] = true
			if d.upnpUp.needed(sp.UUID, s.State(), now) {
				out = append(out, gamePorts(sp, lan, d.mgr.BehindLocalProxy(sp.UUID))...)
			}
		}
		d.upnpUp.keep(uuids)
	}
	return out
}

// upnpGrace: een server die uitgaat houdt zijn poort nog even, zodat een herstart de router niet laat wisselen.
const upnpGrace = time.Minute

// upnpUptime onthoudt wanneer een server voor het laatst bereikbaar moest zijn.
type upnpUptime struct {
	mu   sync.Mutex
	last map[string]time.Time
}

// needed: de server draait, start, stopt of slaapt (dan luistert de daemon op de poort om hem wakker te maken).
func (u *upnpUptime) needed(uuid, state string, now time.Time) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	switch state {
	case server.StateStarting, server.StateOnline, server.StateStopping, server.StateSleeping:
		if u.last == nil {
			u.last = map[string]time.Time{}
		}
		u.last[uuid] = now
		return true
	}
	t, ok := u.last[uuid]
	return ok && now.Sub(t) < upnpGrace
}

// keep vergeet verwijderde servers.
func (u *upnpUptime) keep(uuids map[string]bool) {
	u.mu.Lock()
	defer u.mu.Unlock()
	for id := range u.last {
		if !uuids[id] {
			delete(u.last, id)
		}
	}
}

// gamePorts: behindProxy = een proxy op deze node stuurt de spelers door naar de hoofdpoort; die hoeft dan niet open. Extra
// poorten (Bedrock, voicechat, kaart) lopen niet via de proxy en blijven.
func gamePorts(sp spec.ServerSpec, lan string, behindProxy bool) []upnp.Port {
	if sp.Type == "web" {
		return nil
	}
	var out []upnp.Port
	for _, a := range sp.Allocations {
		if behindProxy && a.Primary {
			continue
		}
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
