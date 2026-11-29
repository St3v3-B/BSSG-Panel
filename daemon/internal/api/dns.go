package api

import (
	"context"
	"errors"
	"net/http"
)

// DNS is de secundaire nameserver van deze node (internal/dnsnode, aangesloten in internal/daemon).
type DNS interface {
	// State is GET /api/dns.
	State(ctx context.Context) any
	// Refresh haalt de configuratie bij het panel, past hem toe en meldt de toestand (POST /api/dns/refresh).
	Refresh(ctx context.Context) (any, error)
}

// ErrDNSPanel: de configuratie kon niet bij het panel opgehaald worden (502 panel_unreachable).
var ErrDNSPanel = errors.New("panel unreachable")

// SetDNS koppelt de DNS-dienst (zonder: 501 op /api/dns*).
func (a *API) SetDNS(d DNS) { a.dns = d }

func (a *API) dnsState(w http.ResponseWriter, r *http.Request) {
	if a.dns == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "dns not available")
		return
	}
	writeJSON(w, http.StatusOK, a.dns.State(r.Context()))
}

func (a *API) dnsRefresh(w http.ResponseWriter, r *http.Request) {
	if a.dns == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "dns not available")
		return
	}
	st, err := a.dns.Refresh(r.Context())
	if errors.Is(err, ErrDNSPanel) {
		writeErr(w, http.StatusBadGateway, "panel_unreachable", err.Error())
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "dns_apply_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}
