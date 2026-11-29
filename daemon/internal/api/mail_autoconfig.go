package api

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"path/filepath"
	"sort"
	"strings"

	"panel/daemon/internal/store"
	"panel/daemon/proxy"
)

// Automatische configuratie van mailprogramma's (zie docs/mail.md, "Mailprogramma's automatisch instellen").
//
// Het panel geeft de set geverifieerde, actieve maildomeinen (PUT /api/mail/autoconfig). Per domein zet de daemon
// twee dynamische routes, autoconfig.<domein> en autodiscover.<domein>, naar het panel (dial panel:3000, zoals de
// vaste panel-site in de Caddyfile). Het panel serveert daar alleen config-v1.1.xml en autodiscover.xml en geeft
// voor al het andere 404 (server/mail/autoconfig.ts). Zo krijgt Caddy alleen certificaten voor hostnamen van
// geverifieerde domeinen, zonder on-demand TLS.

// MailAutoconfigUpstream: waar Caddy de autoconfig-hosts aflevert (de compose-service van het panel).
const MailAutoconfigUpstream = "panel:3000"

// maxAutoconfigDomains: bovengrens van de set (openapi: maxItems 10000).
const maxAutoconfigDomains = 10000

// MailAutoconfig is het MailAutoconfig-schema. Domains krijgen autoconfig./autodiscover.-routes, MTASTS (een eigen
// set) een route mta-sts.<domein> (de MTA-STS-policy, ook door het panel geserveerd).
type MailAutoconfig struct {
	Domains []string `json:"domains"`
	MTASTS  []string `json:"mta_sts,omitempty"`
}

// autoconfigHosts: de twee hostnamen van een maildomein.
func autoconfigHosts(domain string) []string {
	return []string{"autoconfig." + domain, "autodiscover." + domain}
}

func (r *Routes) mailPath() string {
	return filepath.Join(filepath.Dir(r.path), "mail-autoconfig.json")
}

// loadMail leest mail-autoconfig.json (als die bestaat). Aangeroepen vanuit NewRoutes.
func (r *Routes) loadMail() error {
	var m MailAutoconfig
	if err := store.ReadJSON(r.mailPath(), &m); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	r.mail, r.mtaSts = map[string]bool{}, map[string]bool{}
	for _, d := range m.Domains {
		if d = normHost(d); validMailDomain(d) {
			r.mail[d] = true
		}
	}
	for _, d := range m.MTASTS {
		if d = normHost(d); validMailDomain(d) {
			r.mtaSts[d] = true
		}
	}
	return nil
}

func validMailDomain(d string) bool {
	// Geen wildcard, minstens één punt, en "autodiscover." + d moet nog een geldige hostnaam zijn.
	return d != "" && !strings.HasPrefix(d, "*.") && strings.Contains(d, ".") && len(d) <= 253-len("autodiscover.") && hostRe.MatchString(d)
}

// SetMailAutoconfig zet de autoconfig-routes aan of uit (de daemon: alleen op de lokale node met HTTP_MODE=direct;
// achter NPM of een relay haalt deze Caddy geen certificaten). Uit: de set wordt wel bewaard, maar niet gerouteerd.
func (r *Routes) SetMailAutoconfig(on bool) {
	r.mu.Lock()
	r.mailOn = on
	r.mu.Unlock()
}

func mailRoute(host string) proxy.Route {
	return proxy.Route{Host: host, Upstream: proxy.Upstream{Dial: MailAutoconfigUpstream}}
}

// mailHostsLocked: alle hostnamen met een mailroute (autoconfig., autodiscover. en mta-sts.), r.mu vast.
func mailHosts(mail, sts map[string]bool) map[string]bool {
	out := make(map[string]bool, 2*len(mail)+len(sts))
	for d := range mail {
		for _, h := range autoconfigHosts(d) {
			out[h] = true
		}
	}
	for d := range sts {
		out["mta-sts."+d] = true
	}
	return out
}

// mailRouteForLocked: de mailroute voor host als die bij een maildomein uit de set hoort (r.mu vast).
func (r *Routes) mailRouteForLocked(host string) (proxy.Route, bool) {
	if !r.mailOn {
		return proxy.Route{}, false
	}
	for _, pre := range []string{"autoconfig.", "autodiscover."} {
		if d, ok := strings.CutPrefix(host, pre); ok && r.mail[d] {
			return mailRoute(host), true
		}
	}
	if d, ok := strings.CutPrefix(host, "mta-sts."); ok && r.mtaSts[d] {
		return mailRoute(host), true
	}
	return proxy.Route{}, false
}

// restoreMail zet na het weghalen van eigen routes de mailroute terug op die hostnamen (als ze bij een
// maildomein horen): de website ging voor, nu is de hostnaam weer vrij.
func (r *Routes) restoreMail(ctx context.Context, hosts []string) {
	r.mu.Lock()
	var list []proxy.Route
	for _, h := range hosts {
		if _, own := r.routes[h]; own {
			continue
		}
		if pr, ok := r.mailRouteForLocked(h); ok {
			list = append(list, pr)
		}
	}
	r.mu.Unlock()
	for _, pr := range list {
		if err := r.router.SetRoute(ctx, pr); err != nil {
			r.log.Warn("autoconfig-route naar Caddy mislukt", "host", pr.Host, "err", err)
		}
	}
}

// mailRoutesLocked: de proxy-routes voor de mail-autoconfig en MTA-STS (r.mu vast).
func (r *Routes) mailRoutesLocked() []proxy.Route {
	if !r.mailOn {
		return nil
	}
	hosts := mailHosts(r.mail, r.mtaSts)
	out := make([]proxy.Route, 0, len(hosts))
	for h := range hosts {
		out = append(out, mailRoute(h))
	}
	return out
}

// MailDomains geeft de huidige set (gesorteerd).
func (r *Routes) MailDomains() []string {
	return r.MailConfig().Domains
}

// MailConfig geeft de huidige set met de MTA-STS-domeinen (gesorteerd).
func (r *Routes) MailConfig() MailAutoconfig {
	r.mu.Lock()
	defer r.mu.Unlock()
	return MailAutoconfig{Domains: sortedKeys(r.mail), MTASTS: sortedKeys(r.mtaSts)}
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for d := range m {
		out = append(out, d)
	}
	sort.Strings(out)
	return out
}

// SetMailDomains vervangt de set zonder MTA-STS (zie SetMailConfig).
func (r *Routes) SetMailDomains(ctx context.Context, domains []string) error {
	return r.SetMailConfig(ctx, MailAutoconfig{Domains: domains})
}

// SetMailConfig vervangt de set, bewaart hem en zet alleen de verschillen in de Router (eigen routes op dezelfde
// hostnaam gaan voor en worden niet aangeraakt). Ongeldige of dubbele namen: fout, en er verandert niets.
func (r *Routes) SetMailConfig(ctx context.Context, cfg MailAutoconfig) error {
	if len(cfg.Domains) > maxAutoconfigDomains || len(cfg.MTASTS) > maxAutoconfigDomains {
		return fmt.Errorf("%w: more than %d domains", errInvalidAutoconfig, maxAutoconfigDomains)
	}
	next := make(map[string]bool, len(cfg.Domains))
	for _, raw := range cfg.Domains {
		d := normHost(raw)
		if !validMailDomain(d) {
			return fmt.Errorf("%w: invalid domain %q", errInvalidAutoconfig, raw)
		}
		if next[d] {
			return fmt.Errorf("%w: duplicate domain %q", errInvalidAutoconfig, d)
		}
		next[d] = true
	}
	nextSts := make(map[string]bool, len(cfg.MTASTS))
	for _, raw := range cfg.MTASTS {
		d := normHost(raw)
		if !validMailDomain(d) || nextSts[d] {
			return fmt.Errorf("%w: invalid or duplicate mta_sts domain %q", errInvalidAutoconfig, raw)
		}
		nextSts[d] = true
	}
	r.mu.Lock()
	prev, prevSts := r.mail, r.mtaSts
	r.mail, r.mtaSts = next, nextSts
	err := store.WriteJSON(r.mailPath(), MailAutoconfig{Domains: sortedKeys(next), MTASTS: sortedKeys(nextSts)})
	if err != nil {
		r.mail, r.mtaSts = prev, prevSts
		r.mu.Unlock()
		return err
	}
	if !r.mailOn {
		// Niet gerouteerd: alleen bewaren.
		r.mu.Unlock()
		return nil
	}
	own := func(h string) bool { _, ok := r.routes[h]; return ok }
	before, after := mailHosts(prev, prevSts), mailHosts(next, nextSts)
	var add, remove []string
	for h := range after {
		if !before[h] && !own(h) {
			add = append(add, h)
		}
	}
	for h := range before {
		if !after[h] && !own(h) {
			remove = append(remove, h)
		}
	}
	r.mu.Unlock()
	sort.Strings(add)
	sort.Strings(remove)
	for _, h := range add {
		if e := r.router.SetRoute(ctx, mailRoute(h)); e != nil {
			// Opgeslagen; de volgende Sync probeert het opnieuw.
			r.log.Warn("autoconfig-route naar Caddy mislukt", "host", h, "err", e)
		}
	}
	for _, h := range remove {
		if e := r.router.RemoveRoute(ctx, h); e != nil && !errors.Is(e, proxy.ErrNotFound) {
			r.log.Warn("autoconfig-route uit Caddy halen mislukt", "host", h, "err", e)
		}
	}
	return nil
}

var errInvalidAutoconfig = errors.New("invalid autoconfig")

// ---------- handlers ----------

func (a *API) mailGetAutoconfig(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, a.routes.MailConfig())
}

func (a *API) mailPutAutoconfig(w http.ResponseWriter, r *http.Request) {
	var body MailAutoconfig
	if !decode(w, r, &body) {
		return
	}
	if body.Domains == nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "domains is required")
		return
	}
	if err := a.routes.SetMailConfig(r.Context(), body); err != nil {
		if errors.Is(err, errInvalidAutoconfig) {
			writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, "internal", err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
