package api

import (
	"context"
	"errors"
	"net/http"

	"panel/daemon/internal/setupenv"
)

// PanelEnv wijzigt toegestane sleutels van panel.env (internal/setupenv). Alleen op de lokale node.
type PanelEnv interface {
	Values() (map[string]string, error)
	Set(ctx context.Context, values map[string]string) (setupenv.Result, error)
}

// SetPanelEnv koppelt de panel.env-service (zonder: 404 not_local).
func (a *API) SetPanelEnv(p PanelEnv) { a.panelEnv = p }

func panelEnvErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, setupenv.ErrNotLocal):
		writeErr(w, http.StatusNotFound, "not_local", err.Error())
	case errors.Is(err, setupenv.ErrInvalid):
		writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
	default:
		writeErr(w, http.StatusInternalServerError, "internal", err.Error())
	}
}

func (a *API) getPanelEnv(w http.ResponseWriter, _ *http.Request) {
	if a.panelEnv == nil {
		panelEnvErr(w, setupenv.ErrNotLocal)
		return
	}
	v, err := a.panelEnv.Values()
	if err != nil {
		panelEnvErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"values": v})
}

func (a *API) putPanelEnv(w http.ResponseWriter, r *http.Request) {
	if a.panelEnv == nil {
		panelEnvErr(w, setupenv.ErrNotLocal)
		return
	}
	var body struct {
		Values map[string]string `json:"values"`
	}
	if !decode(w, r, &body) {
		return
	}
	res, err := a.panelEnv.Set(r.Context(), body.Values)
	if err != nil {
		panelEnvErr(w, err)
		return
	}
	if res.Changed == nil {
		res.Changed = []string{}
	}
	writeJSON(w, http.StatusOK, res)
}
