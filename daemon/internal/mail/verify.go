package mail

// Hersteltest van een mailbackup (één mailbox; docs/backups.md "Automatic restore tests"). Net als bij serverbackups:
//
//  1. het object downloaden naar een tijdelijke map op de host en lengte, SHA-256 en MD5 controleren;
//  2. een wegwerpcontainer zonder netwerk (read-only rootfs, geen capabilities, geheugenlimiet, labels van een
//     importcontainer zodat de daemon hem na een herstart opruimt) met het object read-only: daarin ontsleutelt
//     `panel-daemon backup-tool verify-maildir` (de sleutel alleen in de omgeving van die container), pakt alles uit en
//     controleert dat het een geldige Maildir is;
//  3. het resultaat staat in de job (`GET /api/mail/verifies/{id}`, veld `verify`); alles wordt opgeruimd.
//
// De mailbox zelf en panel-dovecot worden niet aangeraakt.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"panel/daemon/internal/backup"
	"panel/daemon/internal/engine"
)

// JobVerify: hersteltest van één mailbox-object.
const JobVerify = "verify"

// LabelVerifyID is het label met het id van de hersteltest (backup-item van het panel).
const LabelVerifyID = "panel.mail_verify_id"

// verifyUID: de testcontainer draait als nobody.
const verifyUID = 65534

// VerifyRequest is MailVerifyRequest uit openapi.yaml.
type VerifyRequest struct {
	S3        backup.S3 `json:"s3"`
	Key       string    `json:"key"`
	SHA256    string    `json:"sha256"`
	MD5       string    `json:"md5,omitempty"`
	Size      int64     `json:"size"`
	Encrypted bool      `json:"encrypted,omitempty"`
	Identity  string    `json:"identity,omitempty"`
}

// String houdt de sleutel en credentials uit logs.
func (VerifyRequest) String() string { return "MailVerifyRequest{…}" }

func (s *Service) toolBinary() (string, error) {
	if s.ToolBinary != "" {
		return s.ToolBinary, nil
	}
	return os.Executable()
}

func (s *Service) verifyImage() string {
	if s.cfg.VerifyImage != "" {
		return s.cfg.VerifyImage
	}
	return backup.DefaultDBImage
}

// StartVerify start een hersteltest van een mailbox-object op de achtergrond (id = backup-item van het panel).
func (s *Service) StartVerify(id int, req VerifyRequest) error {
	if s.Engine == nil {
		return fmt.Errorf("%w: restore tests need a container engine", ErrNoCompose)
	}
	if !req.S3.Valid() || !backup.ValidKey(req.Key) || !reSHA256.MatchString(req.SHA256) || !backup.ValidMD5(req.MD5) || req.Size < 0 || !backup.ValidIdentity(req.Identity) {
		return fmt.Errorf("%w: verify request", ErrInvalid)
	}
	return s.startJob(JobVerify, id, 6*time.Hour, func(ctx context.Context, j *job) error {
		start := time.Now()
		res, err := s.runVerify(ctx, id, req)
		res.DurationMS = time.Since(start).Milliseconds()
		if err != nil {
			res.Successful = false
			res.Error = trim(backup.Scrub(err.Error(), req.S3))
			if len(req.Identity) >= 16 {
				res.Error = strings.ReplaceAll(res.Error, req.Identity, "***")
			}
		} else {
			res.Successful = true
		}
		j.update(func(st *JobStatus) { st.Verify = &res })
		if err != nil {
			s.log.Warn("mail backup restore test failed", "id", id, "err", res.Error)
			return errors.New(res.Error)
		}
		s.log.Info("mail backup verified", "id", id, "messages", res.Messages, "folders", res.Folders)
		return nil
	})
}

func (s *Service) runVerify(ctx context.Context, id int, req VerifyRequest) (backup.MaildirResult, error) {
	res := backup.MaildirResult{Encrypted: req.Encrypted, MD5Checked: req.MD5 != ""}
	if err := os.MkdirAll(s.cfg.TmpDir, 0o700); err != nil {
		return res, err
	}
	dir, err := os.MkdirTemp(s.cfg.TmpDir, "mail-verify-")
	if err != nil {
		return res, err
	}
	defer os.RemoveAll(dir)
	src, work := filepath.Join(dir, "src"), filepath.Join(dir, "work")
	for _, d := range []string{src, work} {
		if err := os.Mkdir(d, 0o700); err != nil {
			return res, err
		}
		if err := os.Chown(d, verifyUID, verifyUID); err != nil {
			return res, err
		}
	}
	_ = os.Chmod(dir, 0o711)

	// 1. Downloaden en controleren.
	n, encrypted, err := backup.FetchChecked(ctx, req.S3, req.Key, req.SHA256, req.MD5, req.Size, filepath.Join(src, "object"), verifyUID, verifyUID)
	res.ObjectBytes = n
	if err != nil {
		return res, err
	}
	res.Encrypted = encrypted
	if req.Encrypted && !encrypted {
		return res, backup.ErrNotEncrypted
	}
	if encrypted && req.Identity == "" {
		return res, backup.ErrNeedIdentity
	}

	// 2. Wegwerpcontainer zonder netwerk.
	bin, err := s.toolBinary()
	if err != nil {
		return res, fmt.Errorf("verify tool: %w", err)
	}
	eng := s.Engine
	if err := eng.EnsureImage(ctx, s.verifyImage()); err != nil {
		return res, fmt.Errorf("image %s: %w", s.verifyImage(), err)
	}
	args := []string{"/panel-tool", "backup-tool", "verify-maildir", "--in", "/src/object", "--out", "/work"}
	if req.Encrypted {
		args = append(args, "--encrypted")
	}
	var env []string
	if req.Identity != "" {
		env = append(env, "PANEL_BACKUP_IDENTITY="+req.Identity)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	labels := s.importLabels(id)
	delete(labels, LabelImportID)
	labels[LabelVerifyID] = strconv.Itoa(id)
	cid, err := eng.Create(ctx, engine.ContainerConfig{
		Name: "panel-mail-verify-" + strconv.Itoa(id) + "-" + hex.EncodeToString(rnd[:]), Image: s.verifyImage(),
		Entrypoint: args, Env: env, Labels: labels, User: strconv.Itoa(verifyUID) + ":" + strconv.Itoa(verifyUID),
		Mounts: []engine.Mount{
			{Source: bin, Target: "/panel-tool", ReadOnly: true},
			{Source: src, Target: "/src", ReadOnly: true},
			{Source: work, Target: "/work"},
		},
		ReadOnlyRootfs: true,
		Tmpfs:          map[string]string{"/tmp": "rw,nosuid,nodev,size=64m,mode=1777"},
		CapDrop:        []string{"ALL"},
		SecurityOpt:    []string{"no-new-privileges"},
		Resources:      engine.Resources{Memory: 512 << 20, MemorySwap: 512 << 20, PidsLimit: 64},
		NetworkMode:    "none",
	})
	if err != nil {
		return res, fmt.Errorf("creating container: %w", err)
	}
	defer func() {
		rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = eng.Remove(rctx, cid)
	}()
	if err := eng.Start(ctx, cid); err != nil {
		return res, fmt.Errorf("starting container: %w", err)
	}
	code, err := eng.Wait(ctx, cid)
	if err != nil {
		return res, err
	}
	out := ""
	if rc, err := eng.Logs(context.Background(), cid, false); err == nil {
		b, _ := io.ReadAll(io.LimitReader(rc, 4<<20))
		rc.Close()
		out = string(b)
	}
	var got backup.MaildirResult
	if !backup.ParseResultLine(out, &got) {
		tail := strings.TrimSpace(out)
		if len(tail) > 400 {
			tail = tail[len(tail)-400:]
		}
		return res, fmt.Errorf("verify container exit code %d: %s", code, tail)
	}
	got.ObjectBytes, got.Encrypted, got.MD5Checked = res.ObjectBytes, res.Encrypted, res.MD5Checked
	if !got.Successful {
		return got, errors.New(got.Error)
	}
	return got, nil
}
