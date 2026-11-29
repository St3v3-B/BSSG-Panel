package api

import (
	"errors"
	"net/http"
	"strconv"

	"panel/daemon/internal/paneldr"
)

// PanelBackups is de panelbackup-service (disaster recovery; alleen op de panelmachine).
type PanelBackups interface {
	Enabled() bool
	Start(id int, req paneldr.Request) error
	Get(id int) (paneldr.Status, error)
	Cancel(id int) error
}

// SetPanelBackups koppelt de panelbackups (zonder: 404 not_local).
func (a *API) SetPanelBackups(p PanelBackups) { a.panelBak = p }

func (a *API) panelBackupID(w http.ResponseWriter, r *http.Request) (int, bool) {
	if a.panelBak == nil || !a.panelBak.Enabled() {
		writeErr(w, http.StatusNotFound, "not_local", paneldr.ErrNotLocal.Error())
		return 0, false
	}
	id, err := strconv.Atoi(r.PathValue("id"))
	if err != nil || id < 1 {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid id")
		return 0, false
	}
	return id, true
}

func panelBackupErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, paneldr.ErrNotLocal):
		writeErr(w, http.StatusNotFound, "not_local", err.Error())
	case errors.Is(err, paneldr.ErrNotFound):
		writeErr(w, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, paneldr.ErrRunning):
		writeErr(w, http.StatusConflict, "conflict", err.Error())
	case errors.Is(err, paneldr.ErrInvalid):
		writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
	default:
		writeErr(w, http.StatusInternalServerError, "internal", err.Error())
	}
}

func (a *API) startPanelBackup(w http.ResponseWriter, r *http.Request) {
	id, ok := a.panelBackupID(w, r)
	if !ok {
		return
	}
	var req paneldr.Request
	if !decode(w, r, &req) {
		return
	}
	if err := a.panelBak.Start(id, req); err != nil {
		panelBackupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

func (a *API) panelBackupStatus(w http.ResponseWriter, r *http.Request) {
	id, ok := a.panelBackupID(w, r)
	if !ok {
		return
	}
	st, err := a.panelBak.Get(id)
	if err != nil {
		panelBackupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (a *API) cancelPanelBackup(w http.ResponseWriter, r *http.Request) {
	id, ok := a.panelBackupID(w, r)
	if !ok {
		return
	}
	if err := a.panelBak.Cancel(id); err != nil {
		panelBackupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
