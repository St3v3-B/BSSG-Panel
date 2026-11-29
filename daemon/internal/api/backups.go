package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"panel/daemon/internal/backup"
	"panel/daemon/internal/server"
)

// Backups is wat de API van het backup-pakket nodig heeft.
type Backups interface {
	StartBackup(sv *server.Server, req backup.BackupRequest) error
	StartRestore(sv *server.Server, backupID int, req backup.RestoreRequest) error
	// StartVerify: hersteltest van een volledige backup (ErrBusy als er al een loopt op deze node).
	StartVerify(sv *server.Server, backupID int, req backup.VerifyRequest) error
	Progress(uuid string) (backup.Progress, bool)
	Cancel(uuid string, backupID int) error
	// Incrementeel (restic).
	StartResticBackup(sv *server.Server, req backup.ResticBackupRequest) error
	StartResticRestore(sv *server.Server, backupID int, req backup.ResticRestoreRequest) error
	ResticLs(ctx context.Context, sv *server.Server, req backup.ResticLsRequest) ([]backup.LsEntry, bool, error)
	ResticForget(ctx context.Context, sv *server.Server, req backup.ResticForgetRequest) error
	// StartResticCheck: hersteltest van de repository (restic check + proefherstel); ErrBusy als er al een loopt.
	StartResticCheck(sv *server.Server, backupID int, req backup.ResticCheckRequest) error
}

// SetBackups koppelt de backup-service (zonder: 501).
func (a *API) SetBackups(b Backups) { a.backups = b }

func (a *API) createBackup(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	var req backup.BackupRequest
	if !decode(w, r, &req) {
		return
	}
	if req.BackupID < 1 || req.Key == "" || !req.S3.Valid() || !backup.ValidRecipients(req.Recipients) {
		writeErr(w, http.StatusBadRequest, "bad_request", "backup_id, key, valid recipients and a valid s3 (backup location) are required")
		return
	}
	if err := backup.ValidateDatabases(req.Databases); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	if err := a.backups.StartBackup(s, req); err != nil {
		backupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

func (a *API) restoreBackup(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	id, err := strconv.Atoi(r.PathValue("backup_id"))
	if err != nil || id < 1 {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid backup_id")
		return
	}
	var req backup.RestoreRequest
	if !decode(w, r, &req) {
		return
	}
	if req.Key == "" || !req.S3.Valid() || len(req.SHA256) != 64 || !backup.ValidIdentity(req.Identity) {
		writeErr(w, http.StatusBadRequest, "bad_request", "key, sha256, a valid identity and a valid s3 (backup location) are required")
		return
	}
	if err := backup.ValidateDatabases(req.Databases); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	if st := s.State(); st == server.StateInstalling {
		writeErr(w, http.StatusConflict, "invalid_state", "installation is running")
		return
	}
	if err := a.backups.StartRestore(s, id, req); err != nil {
		backupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

// verifyBackup start een hersteltest (downloaden, controleren, ontsleutelen, uitpakken in een wegwerpcontainer).
func (a *API) verifyBackup(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	id, err := strconv.Atoi(r.PathValue("backup_id"))
	if err != nil || id < 1 {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid backup_id")
		return
	}
	var req backup.VerifyRequest
	if !decode(w, r, &req) {
		return
	}
	if req.Key == "" || !req.S3.Valid() || len(req.SHA256) != 64 {
		writeErr(w, http.StatusBadRequest, "bad_request", "key, sha256 and a valid s3 (backup location) are required")
		return
	}
	if err := a.backups.StartVerify(s, id, req); err != nil {
		backupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

// backupProgress geeft de lopende backup of het lopende herstel (progress: null als er niets loopt).
func (a *API) backupProgress(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	if p, ok := a.backups.Progress(s.UUID()); ok {
		writeJSON(w, http.StatusOK, map[string]any{"progress": p})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"progress": nil})
}

func (a *API) cancelBackup(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	id, err := strconv.Atoi(r.PathValue("backup_id"))
	if err != nil || id < 1 {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid backup_id")
		return
	}
	if err := a.backups.Cancel(s.UUID(), id); err != nil {
		backupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

// ---------- incrementeel (restic) ----------

func (a *API) createResticBackup(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	var req backup.ResticBackupRequest
	if !decode(w, r, &req) {
		return
	}
	if req.BackupID < 1 {
		writeErr(w, http.StatusBadRequest, "bad_request", "backup_id is required")
		return
	}
	if err := req.ResticRepo.Validate(); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	if err := backup.ValidateDatabases(req.Databases); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	if req.Retention != nil && (req.Retention.KeepLast < 0 || req.Retention.KeepDaily < 0 || req.Retention.KeepWeekly < 0 || req.Retention.KeepLast > 1000 || req.Retention.KeepDaily > 1000 || req.Retention.KeepWeekly > 1000) {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid retention")
		return
	}
	if err := a.backups.StartResticBackup(s, req); err != nil {
		backupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

func (a *API) restoreResticBackup(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	id, err := strconv.Atoi(r.PathValue("backup_id"))
	if err != nil || id < 1 {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid backup_id")
		return
	}
	var req backup.ResticRestoreRequest
	if !decode(w, r, &req) {
		return
	}
	if len(req.Paths) == 0 && s.State() == server.StateInstalling {
		writeErr(w, http.StatusConflict, "invalid_state", "installation is running")
		return
	}
	if len(req.Paths) > 0 && s.DiskExceeded() {
		writeErr(w, http.StatusInsufficientStorage, "disk_exceeded", "server disk limit reached")
		return
	}
	if err := a.backups.StartResticRestore(s, id, req); err != nil {
		backupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

func (a *API) resticLs(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	var req backup.ResticLsRequest
	if !decode(w, r, &req) {
		return
	}
	entries, truncated, err := a.backups.ResticLs(r.Context(), s, req)
	if err != nil {
		backupErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"entries": entries, "truncated": truncated})
}

func (a *API) resticForget(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	var req backup.ResticForgetRequest
	if !decode(w, r, &req) {
		return
	}
	if err := a.backups.ResticForget(r.Context(), s, req); err != nil {
		backupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// resticCheck start een hersteltest van de restic-repository van de server (resultaat via /api/remote/backups/{id}/verify).
func (a *API) resticCheck(w http.ResponseWriter, r *http.Request, s *server.Server) {
	if a.backups == nil {
		writeErr(w, http.StatusNotImplemented, "not_implemented", "backups are not enabled")
		return
	}
	id, err := strconv.Atoi(r.PathValue("backup_id"))
	if err != nil || id < 1 {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid backup_id")
		return
	}
	var req backup.ResticCheckRequest
	if !decode(w, r, &req) {
		return
	}
	if err := a.backups.StartResticCheck(s, id, req); err != nil {
		backupErr(w, err)
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

func backupErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, backup.ErrInvalid):
		writeErr(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	case errors.Is(err, backup.ErrBusy):
		writeErr(w, http.StatusConflict, "conflict", err.Error())
		return
	case errors.Is(err, backup.ErrNotRunning):
		writeErr(w, http.StatusNotFound, "not_running", err.Error())
		return
	case errors.Is(err, backup.ErrNotCancellable):
		writeErr(w, http.StatusConflict, "not_cancellable", err.Error())
		return
	}
	writeErr(w, http.StatusInternalServerError, "internal", err.Error())
}

// locationRequest: een backuplocatie (S3Credentials) plus, voor remove/download, de sleutel.
type locationRequest struct {
	S3  backup.S3 `json:"s3"`
	Key string    `json:"key"`
	// Download: met identity wordt een versleutelde backup onderweg ontsleuteld (de gebruiker krijgt tar.zst).
	Identity  string `json:"identity,omitempty"`
	Encrypted bool   `json:"encrypted,omitempty"`
	// Download: verwachte SHA-256 en MD5 van het object (leeg = niet controleren; MD5 leeg bij oude backups). Klopt
	// er iets niet, dan breekt de daemon de verbinding af in plaats van de download netjes af te sluiten.
	SHA256 string `json:"sha256,omitempty"`
	MD5    string `json:"md5,omitempty"`
}

// testBackupLocation schrijft, leest en verwijdert een testobject op de locatie (ook S3); voor SFTP komt de
// host-sleutel terug zodat het panel hem kan vastleggen.
func (a *API) testBackupLocation(w http.ResponseWriter, r *http.Request) {
	var req locationRequest
	if !decode(w, r, &req) {
		return
	}
	if !req.S3.Valid() {
		writeErr(w, http.StatusBadRequest, "bad_request", "a valid s3 (backup location) is required")
		return
	}
	writeJSON(w, http.StatusOK, backup.TestLocation(r.Context(), req.S3))
}

// removeBackupObject verwijdert een backup op een SFTP-, FTP- of SMB-locatie (S3 doet het panel zelf).
func (a *API) removeBackupObject(w http.ResponseWriter, r *http.Request) {
	var req locationRequest
	if !decode(w, r, &req) {
		return
	}
	if !req.S3.Valid() || req.Key == "" {
		writeErr(w, http.StatusBadRequest, "bad_request", "s3 (backup location) and key are required")
		return
	}
	if err := backup.RemoveObject(r.Context(), req.S3, req.Key); err != nil {
		writeErr(w, http.StatusBadGateway, "location_error", backup.Scrub(err.Error(), req.S3))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// downloadBackupObject streamt een backup van een SFTP-, FTP- of SMB-locatie (het panel geeft hem door).
func (a *API) downloadBackupObject(w http.ResponseWriter, r *http.Request) {
	var req locationRequest
	if !decode(w, r, &req) {
		return
	}
	if !req.S3.Valid() || req.Key == "" {
		writeErr(w, http.StatusBadRequest, "bad_request", "s3 (backup location) and key are required")
		return
	}
	if !backup.ValidIdentity(req.Identity) {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid identity")
		return
	}
	decrypt := req.Identity != "" || req.Encrypted
	obj, size, err := backup.OpenObjectChecked(r.Context(), req.S3, req.Key, req.SHA256, req.MD5, decrypt, req.Identity, req.Encrypted)
	if err != nil {
		if errors.Is(err, backup.ErrNeedIdentity) || errors.Is(err, backup.ErrNotEncrypted) || errors.Is(err, backup.ErrInvalid) {
			writeErr(w, http.StatusUnprocessableEntity, "decrypt_failed", err.Error())
			return
		}
		writeErr(w, http.StatusBadGateway, "location_error", backup.Scrub(err.Error(), req.S3))
		return
	}
	defer obj.Close()
	ct := "application/zstd"
	if !decrypt && strings.HasSuffix(req.Key, ".age") {
		ct = "application/octet-stream" // versleuteld (age)
	}
	w.Header().Set("Content-Type", ct)
	if size > 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	}
	w.WriteHeader(http.StatusOK)
	// De laatste byte gaat pas weg als de controle klopt: zo ziet de ontvanger (ook met Content-Length) een
	// afwijkend object nooit als volledig.
	hw := &holdLast{w: w}
	_, err = io.Copy(hw, obj)
	if err == nil {
		err = obj.Finish()
	}
	if err == nil {
		err = hw.flush()
	}
	if err != nil {
		// Afbreken (geen nette afsluiting): de ontvanger mag een beschadigde of afgekapte backup nooit als compleet zien.
		a.log.Warn("backup download aborted", "key", req.Key, "err", backup.Scrub(err.Error(), req.S3))
		panic(http.ErrAbortHandler)
	}
}

// holdLast schrijft alles door behalve de laatste byte, die flush pas schrijft.
type holdLast struct {
	w    io.Writer
	last []byte
}

func (h *holdLast) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if len(h.last) == 1 {
		if _, err := h.w.Write(h.last); err != nil {
			return 0, err
		}
	}
	if _, err := h.w.Write(p[:len(p)-1]); err != nil {
		return 0, err
	}
	h.last = append(h.last[:0], p[len(p)-1])
	return len(p), nil
}

func (h *holdLast) flush() error {
	if len(h.last) == 0 {
		return nil
	}
	_, err := h.w.Write(h.last)
	h.last = nil
	return err
}
