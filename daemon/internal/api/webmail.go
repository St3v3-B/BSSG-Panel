package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"time"

	"panel/daemon/internal/mail"
	"panel/daemon/internal/webmail"
)

// SetWebmail koppelt de webmail-backend (zonder: 404 not_local, bv. op een remote node).
func (a *API) SetWebmail(w *webmail.Service) { a.webmail = w }

func (a *API) webmailRoutes(mux *http.ServeMux) {
	p := func(h http.HandlerFunc) http.Handler { return a.protect(a.webmailReady(h)) }
	mux.Handle("GET /api/webmail/folders", p(a.wmFolders))
	mux.Handle("POST /api/webmail/folders", p(a.wmCreateFolder))
	mux.Handle("DELETE /api/webmail/folders", p(a.wmDeleteFolder))
	mux.Handle("POST /api/webmail/folders/rename", p(a.wmRenameFolder))
	mux.Handle("GET /api/webmail/messages", p(a.wmMessages))
	mux.Handle("GET /api/webmail/message", p(a.wmMessage))
	mux.Handle("GET /api/webmail/attachment", p(a.wmAttachment))
	mux.Handle("POST /api/webmail/flags", p(a.wmFlags))
	mux.Handle("POST /api/webmail/move", p(a.wmMove))
	mux.Handle("POST /api/webmail/delete", p(a.wmDelete))
	mux.Handle("POST /api/webmail/learn", p(a.wmLearn))
	mux.Handle("POST /api/webmail/send", p(a.wmSend))
	mux.Handle("POST /api/webmail/draft", p(a.wmDraft))
	mux.Handle("GET /api/webmail/vacation", p(a.wmGetVacation))
	mux.Handle("PUT /api/webmail/vacation", p(a.wmPutVacation))
	mux.Handle("DELETE /api/webmail/vacation", p(a.wmDeleteVacation))
	mux.HandleFunc("GET /api/webmail/ws", a.webmailWS)
}

func (a *API) webmailReady(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if a.webmail == nil {
			writeErr(w, http.StatusNotFound, "not_local", "webmail is only available on the local node")
			return
		}
		h(w, r)
	}
}

func webmailErr(w http.ResponseWriter, err error) {
	var ie *webmail.IMAPError
	var se *webmail.SMTPError
	var ee *mail.ExecError
	switch {
	case errors.Is(err, webmail.ErrInvalid):
		writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
	case errors.Is(err, webmail.ErrNotConfigured), errors.Is(err, mail.ErrNotConfigured):
		writeErr(w, http.StatusConflict, "mail_not_configured", err.Error())
	case errors.Is(err, webmail.ErrNotRunning), errors.Is(err, mail.ErrNotRunning):
		writeErr(w, http.StatusConflict, "mail_not_running", err.Error())
	case errors.Is(err, webmail.ErrAuth):
		writeErr(w, http.StatusForbidden, "mail_auth_failed", err.Error())
	case errors.Is(err, webmail.ErrNotFound):
		writeErr(w, http.StatusNotFound, "not_found", err.Error())
	case errors.Is(err, webmail.ErrTooLarge):
		writeErr(w, http.StatusRequestEntityTooLarge, "too_large", err.Error())
	case errors.As(err, &se):
		writeErr(w, http.StatusBadGateway, "smtp_error", se.Msg)
	case errors.As(err, &ie):
		writeErr(w, http.StatusBadGateway, "imap_error", ie.Msg)
	case errors.As(err, &ee):
		writeErr(w, http.StatusBadGateway, "mail_command_failed", ee.Error())
	case errors.Is(err, context.DeadlineExceeded):
		writeErr(w, http.StatusGatewayTimeout, "timeout", "mail server did not answer in time")
	default:
		writeErr(w, http.StatusInternalServerError, "internal", err.Error())
	}
}

func wmCtx(r *http.Request, d time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(r.Context(), d)
}

func decodeBig(w http.ResponseWriter, r *http.Request, v any, max int64) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, max))
	if err := dec.Decode(v); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeErr(w, http.StatusRequestEntityTooLarge, "too_large", "request body too large")
			return false
		}
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid JSON: "+err.Error())
		return false
	}
	return true
}

func queryUID(w http.ResponseWriter, r *http.Request, key string, required bool) (uint32, bool) {
	s := r.URL.Query().Get(key)
	if s == "" && !required {
		return 0, true
	}
	n, err := strconv.ParseUint(s, 10, 32)
	if err != nil || (required && n == 0) {
		writeErr(w, http.StatusBadRequest, "bad_request", key+" must be a positive 32-bit integer")
		return 0, false
	}
	return uint32(n), true
}

func (a *API) wmFolders(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := wmCtx(r, time.Minute)
	defer cancel()
	fs, err := a.webmail.Folders(ctx, r.URL.Query().Get("mailbox"))
	if err != nil {
		webmailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"folders": fs})
}

type wmFolderBody struct {
	Mailbox string `json:"mailbox"`
	Name    string `json:"name"`
	NewName string `json:"new_name"`
}

func (a *API) wmNoContent(w http.ResponseWriter, err error) {
	if err != nil {
		webmailErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *API) wmCreateFolder(w http.ResponseWriter, r *http.Request) {
	var b wmFolderBody
	if !decode(w, r, &b) {
		return
	}
	ctx, cancel := wmCtx(r, time.Minute)
	defer cancel()
	a.wmNoContent(w, a.webmail.CreateFolder(ctx, b.Mailbox, b.Name))
}

func (a *API) wmDeleteFolder(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := wmCtx(r, time.Minute)
	defer cancel()
	q := r.URL.Query()
	a.wmNoContent(w, a.webmail.DeleteFolder(ctx, q.Get("mailbox"), q.Get("name")))
}

func (a *API) wmRenameFolder(w http.ResponseWriter, r *http.Request) {
	var b wmFolderBody
	if !decode(w, r, &b) {
		return
	}
	ctx, cancel := wmCtx(r, time.Minute)
	defer cancel()
	a.wmNoContent(w, a.webmail.RenameFolder(ctx, b.Mailbox, b.Name, b.NewName))
}

func (a *API) wmMessages(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cursor, ok := queryUID(w, r, "cursor", false)
	if !ok {
		return
	}
	limit := 0
	if s := q.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > webmail.MaxLimit {
			writeErr(w, http.StatusBadRequest, "bad_request", "limit must be 1-200")
			return
		}
		limit = n
	}
	ctx, cancel := wmCtx(r, time.Minute)
	defer cancel()
	l, err := a.webmail.Messages(ctx, q.Get("mailbox"), q.Get("folder"), cursor, limit, q.Get("search"))
	if err != nil {
		webmailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, l)
}

func (a *API) wmMessage(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	uid, ok := queryUID(w, r, "uid", true)
	if !ok {
		return
	}
	ctx, cancel := wmCtx(r, 2*time.Minute)
	defer cancel()
	m, err := a.webmail.Message(ctx, q.Get("mailbox"), q.Get("folder"), uid)
	if err != nil {
		webmailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m)
}

func (a *API) wmAttachment(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	uid, ok := queryUID(w, r, "uid", true)
	if !ok {
		return
	}
	ctx, cancel := wmCtx(r, 10*time.Minute)
	defer cancel()
	started := false
	err := a.webmail.Attachment(ctx, q.Get("mailbox"), q.Get("folder"), uid, q.Get("part"), func(m webmail.AttachmentMeta) io.Writer {
		started = true
		disp := "attachment"
		if q.Get("inline") == "1" {
			disp = "inline"
		}
		h := w.Header()
		h.Set("Content-Type", m.ContentType)
		h.Set("Content-Disposition", mime.FormatMediaType(disp, map[string]string{"filename": m.Filename}))
		h.Set("X-Content-Type-Options", "nosniff")
		if m.ContentType != "application/pdf" {
			// Geen scripts/HTML uitvoeren als iemand het deel direct opent (PDF-viewers weigeren sandbox).
			h.Set("Content-Security-Policy", "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox")
		}
		h.Set("Cache-Control", "private, no-store")
		w.WriteHeader(http.StatusOK)
		return w
	})
	if err != nil && !started {
		webmailErr(w, err)
	}
}

type wmUIDsBody struct {
	Mailbox string   `json:"mailbox"`
	Folder  string   `json:"folder"`
	UIDs    []uint32 `json:"uids"`
	Add     []string `json:"add"`
	Remove  []string `json:"remove"`
	To      string   `json:"to"`
	As      string   `json:"as"`
}

func (a *API) wmFlags(w http.ResponseWriter, r *http.Request) {
	var b wmUIDsBody
	if !decode(w, r, &b) {
		return
	}
	ctx, cancel := wmCtx(r, time.Minute)
	defer cancel()
	a.wmNoContent(w, a.webmail.SetFlags(ctx, b.Mailbox, b.Folder, b.UIDs, b.Add, b.Remove))
}

func (a *API) wmMove(w http.ResponseWriter, r *http.Request) {
	var b wmUIDsBody
	if !decode(w, r, &b) {
		return
	}
	ctx, cancel := wmCtx(r, 2*time.Minute)
	defer cancel()
	a.wmNoContent(w, a.webmail.Move(ctx, b.Mailbox, b.Folder, b.UIDs, b.To))
}

func (a *API) wmDelete(w http.ResponseWriter, r *http.Request) {
	var b wmUIDsBody
	if !decode(w, r, &b) {
		return
	}
	ctx, cancel := wmCtx(r, 2*time.Minute)
	defer cancel()
	a.wmNoContent(w, a.webmail.Delete(ctx, b.Mailbox, b.Folder, b.UIDs))
}

func (a *API) wmLearn(w http.ResponseWriter, r *http.Request) {
	var b wmUIDsBody
	if !decode(w, r, &b) {
		return
	}
	ctx, cancel := wmCtx(r, 5*time.Minute)
	defer cancel()
	a.wmNoContent(w, a.webmail.Learn(ctx, b.Mailbox, b.Folder, b.UIDs, b.As))
}

// maxSendBody: 25 MB aan bijlagen als base64 plus HTML/tekst.
const maxSendBody = 40 << 20

func (a *API) wmSend(w http.ResponseWriter, r *http.Request) {
	var o webmail.Outgoing
	if !decodeBig(w, r, &o, maxSendBody) {
		return
	}
	ctx, cancel := wmCtx(r, 3*time.Minute)
	defer cancel()
	res, err := a.webmail.Send(ctx, o)
	if err != nil {
		webmailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *API) wmDraft(w http.ResponseWriter, r *http.Request) {
	var o webmail.Outgoing
	if !decodeBig(w, r, &o, maxSendBody) {
		return
	}
	ctx, cancel := wmCtx(r, 3*time.Minute)
	defer cancel()
	uid, err := a.webmail.SaveDraft(ctx, o)
	if err != nil {
		webmailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"uid": uid})
}

func (a *API) wmGetVacation(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := wmCtx(r, time.Minute)
	defer cancel()
	v, err := a.webmail.GetVacation(ctx, r.URL.Query().Get("mailbox"))
	if err != nil {
		webmailErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (a *API) wmPutVacation(w http.ResponseWriter, r *http.Request) {
	var v struct {
		webmail.Vacation
		Mailbox string `json:"mailbox"`
	}
	if !decode(w, r, &v) {
		return
	}
	mb := r.URL.Query().Get("mailbox")
	if mb == "" {
		mb = v.Mailbox
	}
	ctx, cancel := wmCtx(r, time.Minute)
	defer cancel()
	a.wmNoContent(w, a.webmail.PutVacation(ctx, mb, v.Vacation))
}

func (a *API) wmDeleteVacation(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := wmCtx(r, time.Minute)
	defer cancel()
	a.wmNoContent(w, a.webmail.DeleteVacation(ctx, r.URL.Query().Get("mailbox")))
}
