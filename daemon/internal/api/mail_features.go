package api

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"panel/daemon/internal/mail"
)

// MailFeatures zijn de uitbreidingen van de mailmodule (internal/mail: tlsrpt.go, shared.go, import.go, backup.go,
// dav.go). Apart van Mail, zodat een Mail zonder deze functies (een oude fake) blijft werken: dan 404 not_local.
type MailFeatures interface {
	TLSFetch(ctx context.Context, limit int) (mail.TLSBatch, error)
	TLSAck(ctx context.Context, ids []string) error
	PutLists(ctx context.Context, lists []mail.MailList) error
	PutACL(ctx context.Context, owner string, members []mail.ACLMember) error
	Folders(ctx context.Context, address string) ([]mail.Folder, error)
	StartImport(id int, req mail.ImportRequest) error
	StartBackup(id int, req mail.BackupRequest) error
	StartRestore(id int, req mail.RestoreRequest) error
	StartVerify(id int, req mail.VerifyRequest) error
	Job(kind string, id int) (mail.JobStatus, bool)
	CancelJob(kind string, id int) bool
	DAV(ctx context.Context) (mail.DAVStatus, error)
	SetDAV(ctx context.Context, on bool) (mail.DAVStatus, error)
}

func (a *API) mailFeatureRoutes(mux *http.ServeMux, p func(http.HandlerFunc) http.Handler) {
	mux.Handle("GET /api/mail/tlsrpt/reports", p(a.mailTLSFetch))
	mux.Handle("POST /api/mail/tlsrpt/reports/ack", p(a.mailTLSAck))
	mux.Handle("PUT /api/mail/lists", p(a.mailPutLists))
	mux.Handle("PUT /api/mail/mailboxes/{address}/acl", p(a.mailPutACL))
	mux.Handle("GET /api/mail/mailboxes/{address}/folders", p(a.mailFolders))
	for _, k := range []struct{ path, kind string }{{"imports", mail.JobImport}, {"backups", mail.JobBackup}, {"restores", mail.JobRestore}, {"verifies", mail.JobVerify}} {
		kind := k.kind
		mux.Handle("PUT /api/mail/"+k.path+"/{id}", p(func(w http.ResponseWriter, r *http.Request) { a.mailStartJob(w, r, kind) }))
		mux.Handle("GET /api/mail/"+k.path+"/{id}", p(func(w http.ResponseWriter, r *http.Request) { a.mailGetJob(w, r, kind) }))
		mux.Handle("DELETE /api/mail/"+k.path+"/{id}", p(func(w http.ResponseWriter, r *http.Request) { a.mailCancelJob(w, r, kind) }))
	}
	mux.Handle("GET /api/mail/dav", p(a.mailGetDAV))
	mux.Handle("POST /api/mail/dav", p(a.mailSetDAV))
}

func (a *API) features(w http.ResponseWriter) (MailFeatures, bool) {
	f, ok := a.mail.(MailFeatures)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_local", "this mail feature is not available on this node")
	}
	return f, ok
}

func (a *API) mailTLSFetch(w http.ResponseWriter, r *http.Request) {
	f, ok := a.features(w)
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
	b, err := f.TLSFetch(r.Context(), limit)
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, b)
}

func (a *API) mailTLSAck(w http.ResponseWriter, r *http.Request) {
	f, ok := a.features(w)
	if !ok {
		return
	}
	var body struct {
		IDs []string `json:"ids"`
	}
	if !decode(w, r, &body) {
		return
	}
	a.mailNoContent(func(ctx context.Context) error { return f.TLSAck(ctx, body.IDs) })(w, r)
}

func (a *API) mailPutLists(w http.ResponseWriter, r *http.Request) {
	f, ok := a.features(w)
	if !ok {
		return
	}
	var body struct {
		Lists []mail.MailList `json:"lists"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Lists == nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "lists is required")
		return
	}
	a.mailNoContent(func(ctx context.Context) error { return f.PutLists(ctx, body.Lists) })(w, r)
}

func (a *API) mailPutACL(w http.ResponseWriter, r *http.Request) {
	f, ok := a.features(w)
	if !ok {
		return
	}
	var body struct {
		Members []mail.ACLMember `json:"members"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Members == nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "members is required")
		return
	}
	a.mailNoContent(func(ctx context.Context) error { return f.PutACL(ctx, r.PathValue("address"), body.Members) })(w, r)
}

func (a *API) mailFolders(w http.ResponseWriter, r *http.Request) {
	f, ok := a.features(w)
	if !ok {
		return
	}
	list, err := f.Folders(r.Context(), r.PathValue("address"))
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"folders": list})
}

func jobID(w http.ResponseWriter, r *http.Request) (int, bool) {
	id, err := strconv.Atoi(r.PathValue("id"))
	if err != nil || id < 1 {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid id")
		return 0, false
	}
	return id, true
}

func (a *API) mailStartJob(w http.ResponseWriter, r *http.Request, kind string) {
	f, ok := a.features(w)
	if !ok {
		return
	}
	id, ok := jobID(w, r)
	if !ok {
		return
	}
	var err error
	switch kind {
	case mail.JobImport:
		var req mail.ImportRequest
		if !decode(w, r, &req) {
			return
		}
		err = f.StartImport(id, req)
	case mail.JobBackup:
		var req mail.BackupRequest
		if !decode(w, r, &req) {
			return
		}
		err = f.StartBackup(id, req)
	case mail.JobRestore:
		var req mail.RestoreRequest
		if !decode(w, r, &req) {
			return
		}
		err = f.StartRestore(id, req)
	case mail.JobVerify:
		var req mail.VerifyRequest
		if !decode(w, r, &req) {
			return
		}
		err = f.StartVerify(id, req)
	}
	switch {
	case errors.Is(err, mail.ErrBusy):
		writeErr(w, http.StatusConflict, "busy", err.Error())
	case errors.Is(err, mail.ErrImportHostForbidden):
		writeErr(w, http.StatusBadRequest, "import_host_forbidden", err.Error())
	case err != nil:
		mailErr(w, err)
	default:
		w.WriteHeader(http.StatusAccepted)
	}
}

func (a *API) mailGetJob(w http.ResponseWriter, r *http.Request, kind string) {
	f, ok := a.features(w)
	if !ok {
		return
	}
	id, ok := jobID(w, r)
	if !ok {
		return
	}
	st, found := f.Job(kind, id)
	if !found {
		writeErr(w, http.StatusNotFound, "not_found", kind+" not found")
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (a *API) mailCancelJob(w http.ResponseWriter, r *http.Request, kind string) {
	f, ok := a.features(w)
	if !ok {
		return
	}
	id, ok := jobID(w, r)
	if !ok {
		return
	}
	if !f.CancelJob(kind, id) {
		writeErr(w, http.StatusNotFound, "not_found", kind+" not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *API) mailGetDAV(w http.ResponseWriter, r *http.Request) {
	f, ok := a.features(w)
	if !ok {
		return
	}
	st, err := f.DAV(r.Context())
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (a *API) mailSetDAV(w http.ResponseWriter, r *http.Request) {
	f, ok := a.features(w)
	if !ok {
		return
	}
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Enabled == nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "enabled is required")
		return
	}
	st, err := f.SetDAV(r.Context(), *body.Enabled)
	if err != nil {
		mailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}
