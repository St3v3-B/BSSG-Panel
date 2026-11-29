package api

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"panel/daemon/internal/mail"
)

// MailQuarantine is het deel van de mailbeheerder voor quarantaine en message trace. De mailbeheerder van
// SetMail moet het ook implementeren (mail.Service doet dat); anders 404 not_local.
type MailQuarantine interface {
	Quarantine(ctx context.Context) (mail.Quarantine, error)
	QuarantinePreview(ctx context.Context, id string) (mail.Preview, error)
	ReleaseQuarantined(ctx context.Context, id string) error
	DeleteQuarantined(ctx context.Context, id string) error
	PruneQuarantine(ctx context.Context, maxAge time.Duration, maxBytes int64) ([]string, error)
	PutAllowlist(ctx context.Context, entries []mail.AllowEntry) error
	Events(ctx context.Context, since time.Time, limit int) (mail.Events, error)
}

func (a *API) mailQuarantineRoutes(mux *http.ServeMux) {
	p := func(h func(MailQuarantine, http.ResponseWriter, *http.Request)) http.Handler {
		return a.protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mq, ok := a.mail.(MailQuarantine)
			if a.mail == nil || !ok {
				writeErr(w, http.StatusNotFound, "not_local", "mail is only available on the local node")
				return
			}
			h(mq, w, r)
		}))
	}
	mux.Handle("GET /api/mail/quarantine", p(mailQuarantineList))
	mux.Handle("GET /api/mail/quarantine/{queue_id}/preview", p(mailQuarantinePreview))
	mux.Handle("POST /api/mail/quarantine/{queue_id}/release", p(mailQuarantineRelease))
	mux.Handle("DELETE /api/mail/quarantine/{queue_id}", p(mailQuarantineDelete))
	mux.Handle("POST /api/mail/quarantine/prune", p(mailQuarantinePrune))
	mux.Handle("PUT /api/mail/quarantine/allowlist", p(mailAllowlist))
	mux.Handle("GET /api/mail/events", p(mailEvents))
}

func mailQuarantineList(m MailQuarantine, w http.ResponseWriter, r *http.Request) {
	q, err := m.Quarantine(r.Context())
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, q)
}

func mailQuarantinePreview(m MailQuarantine, w http.ResponseWriter, r *http.Request) {
	p, err := m.QuarantinePreview(r.Context(), r.PathValue("queue_id"))
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, p)
}

func mailQuarantineRelease(m MailQuarantine, w http.ResponseWriter, r *http.Request) {
	if err := m.ReleaseQuarantined(r.Context(), r.PathValue("queue_id")); err != nil {
		mailErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func mailQuarantineDelete(m MailQuarantine, w http.ResponseWriter, r *http.Request) {
	if err := m.DeleteQuarantined(r.Context(), r.PathValue("queue_id")); err != nil {
		mailErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func mailQuarantinePrune(m MailQuarantine, w http.ResponseWriter, r *http.Request) {
	var body struct {
		MaxAgeSeconds int64 `json:"max_age_seconds"`
		MaxBytes      int64 `json:"max_bytes"`
	}
	if !decode(w, r, &body) {
		return
	}
	del, err := m.PruneQuarantine(r.Context(), time.Duration(body.MaxAgeSeconds)*time.Second, body.MaxBytes)
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": del})
}

func mailAllowlist(m MailQuarantine, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Entries []mail.AllowEntry `json:"entries"`
	}
	if !decodeBig(w, r, &body, 16<<20) {
		return
	}
	if err := m.PutAllowlist(r.Context(), body.Entries); err != nil {
		mailErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func mailEvents(m MailQuarantine, w http.ResponseWriter, r *http.Request) {
	var since time.Time
	if v := r.URL.Query().Get("since"); v != "" {
		t, err := time.Parse(time.RFC3339Nano, v)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "since: RFC 3339 expected")
			return
		}
		since = t
	}
	limit := 5000
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 20000 {
			writeErr(w, http.StatusBadRequest, "bad_request", "limit: 1..20000")
			return
		}
		limit = n
	}
	ev, err := m.Events(r.Context(), since, limit)
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, ev)
}
