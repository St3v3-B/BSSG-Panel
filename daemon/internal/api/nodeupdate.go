package api

import (
	"context"
	"errors"
	"net/http"

	"panel/daemon/internal/nodeupdate"
)

// NodeUpdater werkt deze (remote) node bij naar een panelrelease (zie internal/nodeupdate).
type NodeUpdater interface {
	Status() nodeupdate.Status
	Start(ctx context.Context, req nodeupdate.Request, from string) (nodeupdate.Started, error)
}

// SetNodeUpdate koppelt de node-update (zonder: 404 not_supported, bv. op de panelmachine zelf).
func (a *API) SetNodeUpdate(u NodeUpdater) { a.nodeUpd = u }

type nodeUpdateStatusOut struct {
	nodeupdate.Status
	DaemonVersion string `json:"daemon_version"`
	DaemonCommit  string `json:"daemon_commit"`
}

func (a *API) nodeUpdateStatus(w http.ResponseWriter, r *http.Request) {
	if a.nodeUpd == nil {
		writeErr(w, http.StatusNotFound, "not_supported", "this node is updated together with the panel (deploy/upgrade.sh)")
		return
	}
	si := a.system(r.Context())
	writeJSON(w, http.StatusOK, nodeUpdateStatusOut{Status: a.nodeUpd.Status(), DaemonVersion: si.Version, DaemonCommit: si.Commit})
}

func (a *API) startNodeUpdate(w http.ResponseWriter, r *http.Request) {
	if a.nodeUpd == nil {
		writeErr(w, http.StatusNotFound, "not_supported", "this node is updated together with the panel (deploy/upgrade.sh)")
		return
	}
	var req nodeupdate.Request
	if !decode(w, r, &req) {
		return
	}
	st, err := a.nodeUpd.Start(r.Context(), req, a.system(r.Context()).Commit)
	switch {
	case err == nil:
		writeJSON(w, http.StatusAccepted, st)
	case errors.Is(err, nodeupdate.ErrBadRequest):
		writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
	case errors.Is(err, nodeupdate.ErrRunning):
		writeErr(w, http.StatusConflict, "conflict", err.Error())
	default:
		a.log.Warn("node update failed to start", "err", err)
		writeErr(w, http.StatusBadGateway, "update_failed", err.Error())
	}
}
