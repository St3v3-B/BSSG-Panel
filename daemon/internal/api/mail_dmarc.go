package api

import (
	"context"
	"net/http"
	"strconv"

	"panel/daemon/internal/mail"
)

// MailDMARC haalt DMARC-aggregaterapporten op (internal/mail/dmarc.go). Apart van Mail, zodat een Mail zonder
// DMARC (bv. een oude fake) gewoon blijft werken: dan 404 not_local.
type MailDMARC interface {
	DMARCFetch(ctx context.Context, limit int) (mail.DMARCBatch, error)
	DMARCAck(ctx context.Context, ids []string) error
}

func (a *API) mailDMARCRoutes(mux *http.ServeMux, p func(http.HandlerFunc) http.Handler) {
	mux.Handle("GET /api/mail/dmarc/reports", p(a.mailDMARCFetch))
	mux.Handle("POST /api/mail/dmarc/reports/ack", p(a.mailDMARCAck))
}

func (a *API) dmarc(w http.ResponseWriter) (MailDMARC, bool) {
	d, ok := a.mail.(MailDMARC)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_local", "dmarc reports are not available on this node")
	}
	return d, ok
}

func (a *API) mailDMARCFetch(w http.ResponseWriter, r *http.Request) {
	d, ok := a.dmarc(w)
	if !ok {
		return
	}
	limit := 0
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > mail.DMARCFetchMax {
			writeErr(w, http.StatusBadRequest, "bad_request", "limit must be 1.."+strconv.Itoa(mail.DMARCFetchMax))
			return
		}
		limit = n
	}
	b, err := d.DMARCFetch(r.Context(), limit)
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, b)
}

func (a *API) mailDMARCAck(w http.ResponseWriter, r *http.Request) {
	d, ok := a.dmarc(w)
	if !ok {
		return
	}
	var body struct {
		IDs []string `json:"ids"`
	}
	if !decode(w, r, &body) {
		return
	}
	a.mailNoContent(func(ctx context.Context) error { return d.DMARCAck(ctx, body.IDs) })(w, r)
}
