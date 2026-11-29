package api

import (
	"context"
	"net/http"

	"panel/daemon/internal/mail"
)

// MailSecurity is het deel van de mailbeheerder voor uitgaande limieten, postscreen en de relay-host. De mailbeheerder
// van SetMail moet het ook implementeren (mail.Service doet dat); anders 404 not_local.
type MailSecurity interface {
	PutRateLimits(ctx context.Context, def *mail.RateLimitPair, items []mail.RateLimit) error
	PutPostscreen(ctx context.Context, allow, deny []string) error
	PutRelay(ctx context.Context, r mail.Relay) error
	TestRelay(ctx context.Context, r mail.Relay) (mail.RelayTestResult, error)
}

func (a *API) mailSecurityRoutes(mux *http.ServeMux) {
	p := func(h func(MailSecurity, http.ResponseWriter, *http.Request)) http.Handler {
		return a.protect(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ms, ok := a.mail.(MailSecurity)
			if a.mail == nil || !ok {
				writeErr(w, http.StatusNotFound, "not_local", "mail is only available on the local node")
				return
			}
			h(ms, w, r)
		}))
	}
	mux.Handle("PUT /api/mail/ratelimits", p(mailRateLimits))
	mux.Handle("PUT /api/mail/postscreen", p(mailPostscreen))
	mux.Handle("PUT /api/mail/relay", p(mailRelayPut))
	mux.Handle("POST /api/mail/relay/test", p(mailRelayTest))
}

func mailRateLimits(m MailSecurity, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Default   *mail.RateLimitPair `json:"default"`
		Mailboxes []mail.RateLimit    `json:"mailboxes"`
	}
	if !decodeBig(w, r, &body, 32<<20) {
		return
	}
	if err := m.PutRateLimits(r.Context(), body.Default, body.Mailboxes); err != nil {
		mailErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func mailPostscreen(m MailSecurity, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Allow []string `json:"allow"`
		Deny  []string `json:"deny"`
	}
	if !decodeBig(w, r, &body, 4<<20) {
		return
	}
	if err := m.PutPostscreen(r.Context(), body.Allow, body.Deny); err != nil {
		mailErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func mailRelayPut(m MailSecurity, w http.ResponseWriter, r *http.Request) {
	var body mail.Relay
	if !decode(w, r, &body) {
		return
	}
	if err := m.PutRelay(r.Context(), body); err != nil {
		mailErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func mailRelayTest(m MailSecurity, w http.ResponseWriter, r *http.Request) {
	var body mail.Relay
	if !decode(w, r, &body) {
		return
	}
	res, err := m.TestRelay(r.Context(), body)
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}
