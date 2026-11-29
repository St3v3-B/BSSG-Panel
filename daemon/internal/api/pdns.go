package api

import (
	"context"
	"errors"
	"net/http"

	"panel/daemon/internal/pdns"
)

// PDNS zet de eigen DNS-server van het panel aan/uit (internal/pdns, deploy/dns-primary.sh). Alleen op de lokale node.
type PDNS interface {
	Enable(ctx context.Context) error
	Disable(ctx context.Context) error
}

// SetPDNS koppelt de DNS-dienst (zonder: 404 not_local).
func (a *API) SetPDNS(p PDNS) { a.pdns = p }

func (a *API) pdnsRoutes(mux *http.ServeMux) {
	mux.Handle("POST /api/pdns/enable", a.protect(a.pdnsRun(func(ctx context.Context) error { return a.pdns.Enable(ctx) })))
	mux.Handle("POST /api/pdns/disable", a.protect(a.pdnsRun(func(ctx context.Context) error { return a.pdns.Disable(ctx) })))
}

func (a *API) pdnsRun(fn func(context.Context) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if a.pdns == nil {
			writeErr(w, http.StatusNotFound, "not_local", "own DNS is only available on the local node")
			return
		}
		err := fn(r.Context())
		switch {
		case err == nil:
			w.WriteHeader(http.StatusNoContent)
		case errors.Is(err, pdns.ErrNotConfigured):
			writeErr(w, http.StatusConflict, "dns_not_configured", err.Error())
		case errors.Is(err, pdns.ErrPortInUse):
			writeErr(w, http.StatusConflict, "port_53_in_use", err.Error())
		case errors.Is(err, pdns.ErrNoScript):
			writeErr(w, http.StatusNotFound, "not_local", err.Error())
		default:
			writeErr(w, http.StatusInternalServerError, "internal", err.Error())
		}
	}
}
