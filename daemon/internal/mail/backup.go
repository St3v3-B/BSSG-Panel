package mail

// Mailboxen in de backups (docs/mail.md, "Mailboxen in de backups").
//
// Backup: per mailbox `docker exec panel-dovecot tar -C <vmail>/<domein>/<local> -cf - .` → zstd → SHA-256 →
// backuplocatie via internal/backup (S3 multipart; SFTP/FTP/SMB met `.part` en hernoemen). De checksum is die van het
// object zoals het geüpload is, net als bij serverbackups.
//
// Herstel: eerst het hele object downloaden naar een tijdelijk bestand op de host en SHA-256 + lengte controleren;
// pas daarna verandert er iets. Het archief wordt in Go gelezen en opnieuw geschreven (alleen mappen en gewone
// bestanden, geen absolute paden of `..`, eigenaar vmail), uitgepakt in een staging-map in panel-dovecot, en dan
// omgewisseld met `mv -T` (hele mailbox of één map). Tot het omwisselen is annuleren of een fout onschadelijk.

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"panel/daemon/internal/backup"
	"panel/daemon/internal/engine"
)

// Limieten.
const (
	MaxBackupItems = 5000
	vmailUID       = 5000
)

var reSHA256 = regexp.MustCompile(`^[a-f0-9]{64}$`)

// BackupItemRequest is één mailbox in een backup.
type BackupItemRequest struct {
	Address string `json:"address"`
	Key     string `json:"key"`
}

// BackupRequest is MailBackupRequest uit openapi.yaml.
type BackupRequest struct {
	S3    backup.S3           `json:"s3"`
	Items []BackupItemRequest `json:"items"`
	// Recipients: publieke age-sleutels; leeg = onversleuteld (zie internal/backup/crypt.go).
	Recipients []string `json:"recipients,omitempty"`
}

// RestoreRequest is MailRestoreRequest uit openapi.yaml.
type RestoreRequest struct {
	S3      backup.S3 `json:"s3"`
	Address string    `json:"address"`
	Key     string    `json:"key"`
	SHA256  string    `json:"sha256"`
	// MD5: extra controle naast de SHA-256 (leeg bij oude backups).
	MD5    string  `json:"md5,omitempty"`
	Size   int64   `json:"size"`
	Folder *string `json:"folder"`
	// Encrypted en Identity: zoals backup.RestoreRequest (sleutel alleen voor de duur van het verzoek).
	Encrypted bool   `json:"encrypted,omitempty"`
	Identity  string `json:"identity,omitempty"`
}

// String houdt de sleutel en credentials uit logs.
func (RestoreRequest) String() string { return "MailRestoreRequest{…}" }

// mailboxDir: <vmail>/<domein>/<local> (gecontroleerd zoals DeleteMailboxData).
func (s *Service) mailboxDir(address string) (string, error) {
	address = lower(address)
	if !ValidAddress(address) {
		return "", fmt.Errorf("%w: address %q", ErrInvalid, address)
	}
	local, domain, _ := strings.Cut(address, "@")
	dir := path.Join(s.cfg.VmailDir, domain, local)
	if path.Dir(path.Dir(dir)) != path.Clean(s.cfg.VmailDir) || path.Base(dir) != local {
		return "", fmt.Errorf("%w: address", ErrInvalid)
	}
	return dir, nil
}

// StartBackup start een backup van de mailboxen in req op de achtergrond.
func (s *Service) StartBackup(id int, req BackupRequest) error {
	if !req.S3.Valid() || len(req.Items) == 0 || len(req.Items) > MaxBackupItems || !backup.ValidRecipients(req.Recipients) {
		return fmt.Errorf("%w: location, items or recipients", ErrInvalid)
	}
	for _, it := range req.Items {
		if _, err := s.mailboxDir(it.Address); err != nil {
			return err
		}
		if !backup.ValidKey(it.Key) {
			return fmt.Errorf("%w: key %q", ErrInvalid, it.Key)
		}
	}
	if _, err := s.container(context.Background(), s.cfg.Dovecot); err != nil {
		return err
	}
	return s.startJob(JobBackup, id, 12*time.Hour, func(ctx context.Context, j *job) error {
		j.update(func(st *JobStatus) {
			for _, it := range req.Items {
				st.Items = append(st.Items, JobItem{Address: lower(it.Address), Status: "pending"})
			}
		})
		failed := 0
		for i, it := range req.Items {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			j.update(func(st *JobStatus) { st.Items[i].Status = "running" })
			sums, err := s.backupMailbox(ctx, req.S3, req.Recipients, lower(it.Address), it.Key)
			j.update(func(st *JobStatus) {
				if err != nil {
					failed++
					st.Items[i].Status, st.Items[i].Error = "failed", trim(backup.Scrub(err.Error(), req.S3))
				} else {
					st.Items[i].Status, st.Items[i].SHA256, st.Items[i].MD5, st.Items[i].Size = "completed", sums.SHA256, sums.MD5, sums.Size
				}
			})
		}
		if failed == len(req.Items) {
			return fmt.Errorf("all %d mailboxes failed", failed)
		}
		return nil
	})
}

// backupMailbox streamt één mailbox naar de locatie en geeft grootte, SHA-256 en MD5 van het object.
func (s *Service) backupMailbox(ctx context.Context, loc backup.S3, recipients []string, address, key string) (backup.Sums, error) {
	dir, err := s.mailboxDir(address)
	if err != nil {
		return backup.Sums{}, err
	}
	c, err := s.container(ctx, s.cfg.Dovecot)
	if err != nil {
		return backup.Sums{}, err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	exists := true
	if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "test", "-d", dir); err != nil {
		var ee *ExecError
		if !errors.As(err, &ee) {
			return backup.Sums{}, err
		}
		exists = false // nog nooit mail ontvangen: leeg archief
	}
	tarR, tarW := io.Pipe()
	go func() {
		if !exists {
			tarW.CloseWithError(tar.NewWriter(tarW).Close())
			return
		}
		r, err := s.dock.Exec(ctx, c.ID, engine.ExecIO{
			Cmd:    []string{"tar", "--numeric-owner", "--warning=no-file-changed", "--warning=no-file-removed", "--warning=no-file-shrank", "-C", dir, "-cf", "-", "."},
			User:   "0",
			Stdout: tarW,
		})
		// GNU tar: 1 = bestanden veranderden tijdens het lezen (Maildir onder een draaiende Dovecot); dat is goed.
		if err == nil && r.ExitCode > 1 {
			err = &ExecError{Cmd: "tar", Code: r.ExitCode, Stderr: r.Stderr}
		}
		tarW.CloseWithError(err)
	}()
	objR, objW := io.Pipe()
	encDone := make(chan error, 1)
	go func() {
		// tar → zstd → age (met recipients) → upload (PutObjectSums: SHA-256 + MD5 in dezelfde pass).
		enc, err := backup.EncryptWriter(objW, recipients)
		var zw io.WriteCloser
		if err == nil {
			zw, err = backup.NewZstdWriter(enc)
		}
		if err == nil {
			_, err = io.Copy(zw, tarR)
			if cerr := zw.Close(); err == nil {
				err = cerr
			}
			if cerr := enc.Close(); err == nil {
				err = cerr
			}
		}
		tarR.CloseWithError(err)
		objW.CloseWithError(err)
		encDone <- err
	}()
	sums, putErr := backup.PutObjectSums(ctx, loc, key, objR)
	objR.CloseWithError(errors.New("upload ended"))
	encErr := <-encDone
	if putErr != nil {
		return backup.Sums{}, fmt.Errorf("upload: %w", putErr)
	}
	if encErr != nil {
		_ = backup.RemoveObject(context.Background(), loc, key)
		return backup.Sums{}, fmt.Errorf("archiving: %w", encErr)
	}
	return sums, nil
}

// ---------- herstel ----------

// MaildirName: de map op schijf (Maildir++) van een IMAP-map: `.` + gemodificeerde UTF-7 met `/` → `.`; INBOX = "".
func MaildirName(folder string) string {
	if strings.EqualFold(folder, "INBOX") {
		return ""
	}
	parts := strings.Split(folder, "/")
	for i, p := range parts {
		parts[i] = encodeMUTF7(p)
	}
	return "." + strings.Join(parts, ".")
}

// encodeMUTF7 codeert volgens RFC 3501 §5.1.3 (de mapnamen van Dovecot op schijf).
func encodeMUTF7(s string) string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+,"
	var b strings.Builder
	var pending []rune
	flush := func() {
		if len(pending) == 0 {
			return
		}
		u := utf16.Encode(pending)
		raw := make([]byte, 0, len(u)*2)
		for _, c := range u {
			raw = append(raw, byte(c>>8), byte(c))
		}
		b.WriteByte('&')
		var acc uint32
		bits := 0
		for _, c := range raw {
			acc = acc<<8 | uint32(c)
			bits += 8
			for bits >= 6 {
				bits -= 6
				b.WriteByte(alphabet[(acc>>uint(bits))&0x3f])
			}
		}
		if bits > 0 {
			b.WriteByte(alphabet[(acc<<uint(6-bits))&0x3f])
		}
		b.WriteByte('-')
		pending = pending[:0]
	}
	for _, r := range s {
		switch {
		case r == '&':
			flush()
			b.WriteString("&-")
		case r >= 0x20 && r <= 0x7e:
			flush()
			b.WriteRune(r)
		default:
			pending = append(pending, r)
		}
	}
	flush()
	return b.String()
}

// inboxFiles: wat bij herstel van INBOX uit het archief komt (de rest van Maildir/ zijn submappen).
var inboxDirs = []string{"cur", "new"}

// StartRestore start een herstel op de achtergrond.
func (s *Service) StartRestore(id int, req RestoreRequest) error {
	if !req.S3.Valid() || !backup.ValidKey(req.Key) || !reSHA256.MatchString(req.SHA256) || !backup.ValidMD5(req.MD5) || req.Size < 0 || !backup.ValidIdentity(req.Identity) {
		return fmt.Errorf("%w: restore request", ErrInvalid)
	}
	if _, err := s.mailboxDir(req.Address); err != nil {
		return err
	}
	if req.Folder != nil && *req.Folder != "" && !ValidFolder(*req.Folder) {
		return fmt.Errorf("%w: folder", ErrInvalid)
	}
	if _, err := s.container(context.Background(), s.cfg.Dovecot); err != nil {
		return err
	}
	return s.startJob(JobRestore, id, 12*time.Hour, func(ctx context.Context, j *job) error {
		return s.runRestore(ctx, id, req)
	})
}

func (s *Service) runRestore(ctx context.Context, id int, req RestoreRequest) error {
	address := lower(req.Address)
	target, _ := s.mailboxDir(address)
	folder := ""
	if req.Folder != nil {
		folder = *req.Folder
	}
	// 1. Downloaden + controleren.
	if err := os.MkdirAll(s.cfg.TmpDir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(s.cfg.TmpDir, "mail-restore-*.tar.zst")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	rc, _, err := backup.OpenObject(ctx, req.S3, req.Key)
	if err != nil {
		return fmt.Errorf("download: %s", backup.Scrub(err.Error(), req.S3))
	}
	h := backup.NewChecksums()
	n, err := io.Copy(io.MultiWriter(f, h), rc)
	rc.Close()
	if err != nil {
		return fmt.Errorf("download: %s", backup.Scrub(err.Error(), req.S3))
	}
	if n != req.Size {
		return fmt.Errorf("download incomplete: %d of %d bytes", n, req.Size)
	}
	if err := h.Verify(req.SHA256, req.MD5); err != nil {
		return err
	}
	// 2. Uitpakken in staging.
	staging := path.Join(s.cfg.VmailDir, ".panel-restore", strconv.Itoa(id))
	if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "rm", "-rf", "--", staging); err != nil {
		return err
	}
	if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "mkdir", "-p", "--", staging); err != nil {
		return err
	}
	defer func() { _, _ = s.exec(context.WithoutCancel(ctx), s.cfg.Dovecot, nil, "rm", "-rf", "--", staging) }()
	var keep func(name string) bool
	md := MaildirName(folder)
	switch {
	case folder == "":
		keep = func(string) bool { return true }
	case md == "":
		keep = func(n string) bool {
			for _, d := range inboxDirs {
				if n == "Maildir/"+d || strings.HasPrefix(n, "Maildir/"+d+"/") {
					return true
				}
			}
			return n == "Maildir" || n == "Maildir/dovecot-uidlist"
		}
	default:
		keep = func(n string) bool {
			return n == "Maildir" || n == "Maildir/"+md || strings.HasPrefix(n, "Maildir/"+md+"/")
		}
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	plain, err := backup.Plain(f, req.Identity, req.Encrypted)
	if err != nil {
		return err
	}
	matched, err := s.extractTo(ctx, plain, staging, keep)
	if err != nil {
		return err
	}
	if folder != "" && matched == 0 {
		return fmt.Errorf("%w: folder %q is not in this backup", ErrNotFound, folder)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// 3. Omwisselen (vanaf hier niet meer annuleren).
	ctx = context.WithoutCancel(ctx)
	_, _ = s.exec(ctx, s.cfg.Dovecot, nil, "doveadm", "kick", address)
	suffix := ".old-restore-" + strconv.Itoa(id)
	swap := func(src, dst string) error {
		if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "mkdir", "-p", "--", path.Dir(dst)); err != nil {
			return err
		}
		if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "test", "-e", dst); err == nil {
			if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "rm", "-rf", "--", dst+suffix); err != nil {
				return err
			}
			if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "mv", "-T", "--", dst, dst+suffix); err != nil {
				return err
			}
		}
		if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "mv", "-T", "--", src, dst); err != nil {
			_, _ = s.exec(ctx, s.cfg.Dovecot, nil, "mv", "-T", "--", dst+suffix, dst)
			return err
		}
		_, _ = s.exec(ctx, s.cfg.Dovecot, nil, "rm", "-rf", "--", dst+suffix)
		return nil
	}
	exists := func(p string) bool { _, err := s.exec(ctx, s.cfg.Dovecot, nil, "test", "-e", p); return err == nil }
	switch {
	case folder == "":
		if err := swap(staging, target); err != nil {
			return err
		}
	case md == "":
		for _, d := range inboxDirs {
			if exists(path.Join(staging, "Maildir", d)) {
				if err := swap(path.Join(staging, "Maildir", d), path.Join(target, "Maildir", d)); err != nil {
					return err
				}
			}
		}
		// Indexen van INBOX weg (Dovecot bouwt ze opnieuw op); de uidlist uit de backup houdt de UID's gelijk.
		_, _ = s.exec(ctx, s.cfg.Dovecot, nil, "find", path.Join(target, "Maildir"), "-maxdepth", "1", "-type", "f", "-name", "dovecot.index*", "-delete")
		if exists(path.Join(staging, "Maildir", "dovecot-uidlist")) {
			_, _ = s.exec(ctx, s.cfg.Dovecot, nil, "mv", "-f", "-T", "--", path.Join(staging, "Maildir", "dovecot-uidlist"), path.Join(target, "Maildir", "dovecot-uidlist"))
		}
	default:
		if err := swap(path.Join(staging, "Maildir", md), path.Join(target, "Maildir", md)); err != nil {
			return err
		}
	}
	own := strconv.Itoa(vmailUID) + ":" + strconv.Itoa(vmailUID)
	if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "chown", "-R", own, "--", target); err != nil {
		return err
	}
	_, _ = s.exec(ctx, s.cfg.Dovecot, nil, "chown", own, "--", path.Dir(target))
	if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "doveadm", "force-resync", "-u", address, "*"); err != nil {
		s.log.Warn("mail restore: force-resync failed", "address", address, "err", err)
	}
	if _, err := s.exec(ctx, s.cfg.Dovecot, nil, "doveadm", "quota", "recalc", "-u", address); err != nil {
		s.log.Warn("mail restore: quota recalc failed", "address", address, "err", err)
	}
	s.log.Info("mailbox restored", "address", address, "folder", folder, "restore", id)
	return nil
}

// extractTo leest het tar.zst-archief r, houdt alleen veilige mappen en gewone bestanden waarvoor keep waar is, en
// pakt ze via `tar -x` uit in dst (in panel-dovecot). Geeft het aantal overgenomen entries.
func (s *Service) extractTo(ctx context.Context, r io.Reader, dst string, keep func(string) bool) (int, error) {
	c, err := s.container(ctx, s.cfg.Dovecot)
	if err != nil {
		return 0, err
	}
	zr, err := backup.NewZstdReader(r)
	if err != nil {
		return 0, err
	}
	defer zr.Close()
	pr, pw := io.Pipe()
	matched := 0
	filterDone := make(chan error, 1)
	go func() {
		err := func() error {
			tr := tar.NewReader(zr)
			tw := tar.NewWriter(pw)
			for {
				hdr, err := tr.Next()
				if err == io.EOF {
					return tw.Close()
				}
				if err != nil {
					return fmt.Errorf("reading backup: %w", err)
				}
				// Altijd relatief en binnen dst: "/" ervoor en Clean haalt elke ".." weg.
				name := strings.TrimPrefix(path.Clean("/"+hdr.Name), "/")
				if name == "" || name == "." {
					continue
				}
				if hdr.Typeflag != tar.TypeDir && hdr.Typeflag != tar.TypeReg {
					continue // geen links, apparaten of fifo's
				}
				if !keep(name) {
					continue
				}
				out := &tar.Header{Name: name, Typeflag: hdr.Typeflag, Mode: hdr.Mode & 0o777, Size: hdr.Size, ModTime: hdr.ModTime, Uid: vmailUID, Gid: vmailUID, Format: tar.FormatPAX}
				if hdr.Typeflag == tar.TypeDir {
					out.Name += "/"
					out.Size = 0
				}
				if err := tw.WriteHeader(out); err != nil {
					return err
				}
				if hdr.Typeflag == tar.TypeReg {
					if _, err := io.Copy(tw, tr); err != nil {
						return err
					}
				}
				matched++
			}
		}()
		pw.CloseWithError(err)
		filterDone <- err
	}()
	res, execErr := s.dock.Exec(ctx, c.ID, engine.ExecIO{Cmd: []string{"tar", "--numeric-owner", "--same-owner", "-C", dst, "-xf", "-"}, User: "0", Stdin: pr})
	pr.CloseWithError(errors.New("extract ended"))
	ferr := <-filterDone
	if ferr != nil && !errors.Is(ferr, io.ErrClosedPipe) {
		return 0, ferr
	}
	if execErr != nil {
		return 0, execErr
	}
	if res.ExitCode != 0 {
		return 0, &ExecError{Cmd: "tar", Code: res.ExitCode, Stderr: res.Stderr}
	}
	return matched, nil
}
