package mail

// Certificaat van MAIL_HOSTNAME bewaken (docs/mail.md, "Certificaat").
//
// Twee problemen uit de praktijk, zonder dat iemand `docker restart panel-caddy` hoeft te doen:
//
//  1. Caddy haalt het certificaat niet (meteen). panel-env-apply.sh maakt Caddy opnieuw aan op het moment dat
//     MAIL_HOSTNAME gezet wordt, tegelijk met het panel; de A-record van MAIL_HOSTNAME zet het panel pas daarna
//     (dns-auto, na zijn herstart) of de beheerder zet hem later met de hand. De eerste aanvragen van Caddy mislukken dan
//     en Caddy wacht steeds langer (1, 2, 2, 5, 10 … minuten, tot 6 uur) voor het opnieuw probeert. Klopt de DNS
//     inmiddels wel (gevraagd aan een publieke resolver, niet /etc/hosts), dan laat de daemon Caddy zijn config
//     opnieuw laden (proxy.Reloader): Caddy vraagt een ontbrekend certificaat dan meteen aan. Zelf met een eigen
//     wachttijd (2, 5, 10, 30, 60 minuten), zodat Let's Encrypt niet overspoeld wordt.
//  2. Postfix en Dovecot zien het nieuwe certificaat niet. Ze lezen het alleen bij hun start of bij `mail-reload`
//     (voorheen alleen dagelijks vanuit het panel). De daemon kijkt elke minuut welk certificaat Caddy voor
//     MAIL_HOSTNAME serveert; verandert het (eerste uitgifte of vernieuwing), dan meteen `mail-reload`.

import (
	"context"
	"errors"
	"net/netip"
	"sync"
	"time"
)

// CertKickBackoff: minimale tijd tussen twee Caddy-reloads zolang het certificaat ontbreekt.
var CertKickBackoff = []time.Duration{2 * time.Minute, 5 * time.Minute, 10 * time.Minute, 30 * time.Minute, time.Hour}

// CertNudgeMin: na een handmatige controle (systeemcheck) mag de daemon Caddy weer meteen laten herladen, maar niet
// vaker dan dit.
const CertNudgeMin = 2 * time.Minute

type certWatch struct {
	mu       sync.Mutex
	servedFP string // certificaat waarvoor de mailcontainers herladen zijn
	lastKick time.Time
	kicks    int
	nudge    chan struct{}
}

func (w *certWatch) ch() chan struct{} {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.nudge == nil {
		w.nudge = make(chan struct{}, 1)
	}
	return w.nudge
}

// CertState is de uitslag van één CertTick (tests, log).
type CertState struct {
	Host        string
	Valid       bool
	Fingerprint string
	Reloaded    bool // mailcontainers herladen
	Kicked      bool // Caddy opnieuw laten laden
	DNSOK       bool
}

// NudgeCert: de systeemcheck zag geen geldig certificaat; de wachttijd terugzetten en meteen een ronde doen.
func (s *Service) NudgeCert() {
	s.cert.mu.Lock()
	s.cert.kicks = 0
	s.cert.mu.Unlock()
	select {
	case s.cert.ch() <- struct{}{}:
	default:
	}
}

// RunCertWatch draait CertTick elke interval (standaard 1 min) en na NudgeCert, tot ctx klaar is.
func (s *Service) RunCertWatch(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = time.Minute
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	nudge := s.cert.ch()
	for {
		tctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		st := s.CertTick(tctx)
		cancel()
		if st.Kicked {
			s.log.Info("mail: no valid certificate for the mail host yet; Caddy reloaded its config to request it now", "host", st.Host)
		}
		if st.Reloaded {
			s.log.Info("mail: new certificate for the mail host; postfix/dovecot reloaded", "host", st.Host, "sha256", st.Fingerprint)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-nudge:
		}
	}
}

// CertTick: één ronde (zie boven).
func (s *Service) CertTick(ctx context.Context) CertState {
	host := s.Hostname()
	st := CertState{Host: host}
	if host == "" {
		return st
	}
	e := s.env()
	c := checkCertificate(ctx, &e, s.cfg.CaddyTLSAddr, host)
	fp, _ := c.Data["sha256"].(string)
	st.Valid, st.Fingerprint = c.OK, fp
	now := e.Now()
	w := &s.cert
	if st.Valid {
		w.mu.Lock()
		w.kicks = 0
		changed := fp != "" && fp != w.servedFP
		w.mu.Unlock()
		if changed {
			err := s.Reload(ctx)
			if err == nil || isNotRunning(err) {
				w.mu.Lock()
				w.servedFP = fp
				w.mu.Unlock()
				st.Reloaded = err == nil
			} else {
				s.log.Warn("mail: reload after a new certificate failed", "err", err)
			}
		}
		return st
	}
	if s.CaddyReload == nil {
		return st
	}
	st.DNSOK = s.hostPointsHere(ctx, &e, host)
	if !st.DNSOK {
		return st
	}
	w.mu.Lock()
	// Na k pogingen wachten we CertKickBackoff[k-1]; na NudgeCert (k = 0) alleen CertNudgeMin.
	wait := CertNudgeMin
	if w.kicks > 0 {
		wait = CertKickBackoff[min(w.kicks-1, len(CertKickBackoff)-1)]
	}
	due := w.lastKick.IsZero() || now.Sub(w.lastKick) >= wait
	w.mu.Unlock()
	if !due {
		return st
	}
	if err := s.CaddyReload(ctx); err != nil {
		s.log.Warn("mail: Caddy reload for the mail certificate failed", "err", err)
		return st
	}
	w.mu.Lock()
	w.lastKick = now
	w.kicks++
	w.mu.Unlock()
	st.Kicked = true
	return st
}

func isNotRunning(err error) bool { return errors.Is(err, ErrNotRunning) }

// hostPointsHere: wijst de A/AAAA van host (publieke DNS) naar deze machine? Zonder bekend publiek IP: naar een publiek
// adres (achter NAT is het eigen adres privé).
func (s *Service) hostPointsHere(ctx context.Context, e *CheckEnv, host string) bool {
	r := e.CertResolver
	if r == nil {
		r = resolverAt("1.1.1.1:53")
	}
	addrs, err := r.LookupHost(ctx, host)
	if err != nil || len(addrs) == 0 {
		return false
	}
	known := map[netip.Addr]bool{}
	for _, v := range []string{s.envOr("MAIL_PUBLIC_IPV4", s.cfg.PublicIPv4), s.envOr("MAIL_PUBLIC_IPV6", s.cfg.PublicIPv6)} {
		if a, err := netip.ParseAddr(v); err == nil {
			known[a.Unmap()] = true
		}
	}
	for _, a := range e.LocalIPs() {
		known[a.Unmap()] = true
	}
	for _, v := range addrs {
		a, err := netip.ParseAddr(v)
		if err != nil {
			continue
		}
		a = a.Unmap()
		if known[a] {
			return true
		}
		if s.envOr("MAIL_PUBLIC_IPV4", s.cfg.PublicIPv4) == "" && a.IsGlobalUnicast() && !a.IsPrivate() {
			return true
		}
	}
	return false
}
