package proxy

// Caddy opnieuw laten laden zonder herstart (mailcertificaat, docs/mail.md "Certificaat").
//
// Caddy (certmagic) probeert een mislukte certificaataanvraag opnieuw met een oplopende wachttijd
// (1, 2, 2, 5, 10, … minuten, oplopend tot 6 uur). Stond de A-record van een vaste site (zoals MAIL_HOSTNAME) nog niet
// goed toen Caddy startte, dan kan het uren duren voor de volgende poging. Bij elke config-load start Caddy het beheer
// van alle namen opnieuw en vraagt het een ontbrekend certificaat meteen aan (certmagic ManageAsync: een nieuwe
// obtain-taak per load). Reload laadt daarom de huidige config ongewijzigd opnieuw: GET /config/ en POST /load met
// `Cache-Control: must-revalidate` (anders slaat Caddy een identieke config over). Bestaande verbindingen blijven
// open; de dynamische routes zitten in de huidige config en gaan dus mee.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
)

// Reloader is optioneel naast Router: de huidige config opnieuw laden (nieuwe certificaatpoging).
type Reloader interface {
	Reload(ctx context.Context) error
}

var _ Reloader = (*Caddy)(nil)

// Reload laadt de huidige Caddy-config opnieuw (zie boven).
func (c *Caddy) Reload(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	resp, b, err := c.do(ctx, http.MethodGet, "/config/", nil, nil)
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("proxy: Caddy GET /config/: %s", resp.Status)
	}
	var cfg map[string]any
	if err := json.Unmarshal(b, &cfg); err != nil || len(cfg) == 0 {
		return fmt.Errorf("proxy: Caddy config is empty or unreadable")
	}
	resp, b, err = c.do(ctx, http.MethodPost, "/load", json.RawMessage(b), map[string]string{"Cache-Control": "must-revalidate"})
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		// Zonder de body: daarin kan een stuk config met DNS-API-tokens staan.
		return fmt.Errorf("proxy: Caddy refused the reload: %s", resp.Status)
	}
	return nil
}
