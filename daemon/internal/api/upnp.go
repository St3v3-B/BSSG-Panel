package api

import (
	"net/http"

	"panel/daemon/internal/upnp"
)

// UPnP zet poorten open in de router van de node (internal/upnp).
type UPnP interface {
	Status() upnp.Status
	Set(upnp.Settings) (upnp.Status, error)
}

// SetUPnP koppelt UPnP (zonder: 501 op /api/upnp).
func (a *API) SetUPnP(u UPnP) { a.upnp = u }

func (a *API) getUPnP(w http.ResponseWriter, r *http.Request) {
	if a.upnp == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "upnp not available")
		return
	}
	writeJSON(w, http.StatusOK, a.upnp.Status())
}

func (a *API) putUPnP(w http.ResponseWriter, r *http.Request) {
	var b upnp.Settings
	if !decode(w, r, &b) {
		return
	}
	if a.upnp == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "upnp not available")
		return
	}
	st, err := a.upnp.Set(b)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "internal", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}
