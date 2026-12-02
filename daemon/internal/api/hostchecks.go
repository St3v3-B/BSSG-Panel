package api

import (
	"context"
	"errors"
	"net/http"
	"slices"

	"panel/daemon/internal/hostcheck"
)

// HostChecks is de checklist na installatie (internal/hostcheck): alleen lezen, plus een vaste lijst veilige herstelacties.
type HostChecks interface {
	RunAll(ctx context.Context) hostcheck.Report
	Fix(ctx context.Context, action string) error
}

// SetHostChecks koppelt de host-checks (zonder: 404 not_found).
func (a *API) SetHostChecks(h HostChecks) { a.hostChecks = h }

func (a *API) getHostChecks(w http.ResponseWriter, r *http.Request) {
	if a.hostChecks == nil {
		writeErr(w, http.StatusNotFound, "not_found", "host checks unavailable")
		return
	}
	writeJSON(w, http.StatusOK, a.hostChecks.RunAll(r.Context()))
}

func (a *API) postHostFix(w http.ResponseWriter, r *http.Request) {
	if a.hostChecks == nil {
		writeErr(w, http.StatusNotFound, "not_found", "host checks unavailable")
		return
	}
	var body struct {
		Action string `json:"action"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !slices.Contains(hostcheck.FixActions, body.Action) {
		writeErr(w, http.StatusBadRequest, "bad_request", "unknown fix action")
		return
	}
	if err := a.hostChecks.Fix(r.Context(), body.Action); err != nil {
		if errors.Is(err, hostcheck.ErrUnknownFix) {
			writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, "fix_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, a.hostChecks.RunAll(r.Context()))
}
