package backup

// Hersteltest van een volledige backup (docs/backups.md, "Automatic restore tests").
//
//  1. De daemon downloadt het object naar een tijdelijke map en controleert lengte en SHA-256 (over de versleutelde
//     bytes, net als bij een herstel).
//  2. Een wegwerpcontainer (`panel-<uuid>-verify-<hex>`, labels van een tijdelijke container, **geen netwerk**,
//     read-only rootfs, uid 1000, geen capabilities, geheugenlimiet) krijgt het object read-only en een lege werkmap.
//     Daarin draait dit programma zelf (`panel-daemon backup-tool verify-archive`, read-only gemount): ontsleutelen
//     (age, met de sleutel alleen in de omgeving van die container), uitpakken met dezelfde veilige extract als een
//     herstel, en de database-dumps controleren (volledig geschreven) en, als dat gevraagd is en mariadbd in de
//     image zit, kort laden in een tijdelijke MariaDB in de container (zonder netwerk, alleen een socket in /tmp).
//  3. Het resultaat gaat naar het panel (`POST /api/remote/backups/{id}/verify`); alles wordt opgeruimd.
//
// De serverdata en de server zelf worden niet aangeraakt, en een hersteltest houdt geen backup of herstel van de
// server tegen. Eén hersteltest tegelijk per node.

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"panel/daemon/internal/engine"
	"panel/daemon/internal/server"
)

// VerifyRequest is BackupVerifyRequest uit openapi.yaml.
type VerifyRequest struct {
	S3        S3     `json:"s3"`
	Key       string `json:"key"`
	SHA256    string `json:"sha256"`
	Size      int64  `json:"size_bytes,omitempty"`
	Encrypted bool   `json:"encrypted,omitempty"`
	Identity  string `json:"identity,omitempty"`
	// LoadDatabases: dumps in een tijdelijke MariaDB laden (anders alleen controleren dat ze volledig zijn).
	LoadDatabases bool `json:"load_databases,omitempty"`
}

// String houdt de sleutel en credentials uit logs.
func (VerifyRequest) String() string { return "VerifyRequest{…}" }

// DatabaseCheck is het resultaat per database-dump.
type DatabaseCheck struct {
	Name   string `json:"name"`
	OK     bool   `json:"ok"`
	Bytes  int64  `json:"bytes"`
	Loaded bool   `json:"loaded"`
	Tables int    `json:"tables"`
	Error  string `json:"error,omitempty"`
}

// VerifyResult is BackupVerifyReport uit panel-remote.yaml.
type VerifyResult struct {
	Successful  bool            `json:"successful"`
	Error       string          `json:"error,omitempty"`
	Encrypted   bool            `json:"encrypted"`
	ObjectBytes int64           `json:"object_bytes"`
	Files       int             `json:"files"`
	Dirs        int             `json:"dirs"`
	Symlinks    int             `json:"symlinks"`
	Bytes       int64           `json:"bytes"`
	Databases   []DatabaseCheck `json:"databases"`
	DurationMS  int64           `json:"duration_ms"`
}

// VerifyReporter meldt het resultaat van een hersteltest (panel.Client).
type VerifyReporter interface {
	ReportVerify(id int, r any) // r is een VerifyResult
}

// ResultPrefix staat voor de JSON-regel met het resultaat in de uitvoer van de testcontainer.
const ResultPrefix = "PANEL-VERIFY-RESULT "

// VerifyMemory is de geheugenlimiet van de testcontainer (MariaDB met een kleine buffer pool past erin).
const VerifyMemory = 1 << 30

// StartVerify start een hersteltest op de achtergrond. ErrBusy als er al een loopt op deze node.
func (s *Service) StartVerify(sv *server.Server, backupID int, req VerifyRequest) error {
	if backupID < 1 || !ValidKey(req.Key) || !reSHA.MatchString(req.SHA256) || !req.S3.Valid() || !ValidIdentity(req.Identity) || req.Size < 0 {
		return fmt.Errorf("%w: verify request", ErrInvalid)
	}
	if !s.verifying.CompareAndSwap(false, true) {
		return ErrBusy
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer s.verifying.Store(false)
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Hour)
		defer cancel()
		start := time.Now()
		res, err := s.runVerify(ctx, sv, backupID, req)
		res.DurationMS = time.Since(start).Milliseconds()
		if err != nil {
			res.Successful = false
			res.Error = scrubKey(scrub(err.Error(), req.S3, nil), req.Identity)
			s.Log.Warn("backup verification failed", "uuid", sv.UUID(), "backup", backupID, "err", res.Error)
		} else {
			s.Log.Info("backup verified", "uuid", sv.UUID(), "backup", backupID, "files", res.Files, "bytes", res.Bytes)
		}
		if vr, ok := s.Rep.(VerifyReporter); ok {
			vr.ReportVerify(backupID, res)
		}
	}()
	return nil
}

func (s *Service) toolBinary() (string, error) {
	if s.ToolBinary != "" {
		return s.ToolBinary, nil
	}
	return os.Executable()
}

func (s *Service) runVerify(ctx context.Context, sv *server.Server, backupID int, req VerifyRequest) (VerifyResult, error) {
	res := VerifyResult{Encrypted: req.Encrypted}
	uid, gid := s.Mgr.Owner()
	dir, err := s.tmpDir("verify-" + sv.UUID() + "-")
	if err != nil {
		return res, err
	}
	defer os.RemoveAll(dir)
	src, work := filepath.Join(dir, "src"), filepath.Join(dir, "work")
	for _, d := range []string{src, work} {
		if err := os.Mkdir(d, 0o700); err != nil {
			return res, err
		}
		if err := os.Chown(d, uid, gid); err != nil {
			return res, err
		}
	}

	// 1. Downloaden met SHA-256 en lengte.
	n, encrypted, err := s.fetchChecked(ctx, req, filepath.Join(src, "object"), uid, gid)
	res.ObjectBytes = n
	if err != nil {
		return res, err
	}
	res.Encrypted = encrypted
	if req.Encrypted && !encrypted {
		return res, ErrNotEncrypted
	}
	if encrypted && req.Identity == "" {
		return res, ErrNeedIdentity
	}

	// 2. Wegwerpcontainer zonder netwerk.
	bin, err := s.toolBinary()
	if err != nil {
		return res, fmt.Errorf("verify tool: %w", err)
	}
	eng := s.Mgr.Engine()
	if err := eng.EnsureImage(ctx, s.dbImage(), nil); err != nil {
		return res, fmt.Errorf("image %s: %w", s.dbImage(), err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	args := []string{"/panel-tool", "backup-tool", "verify-archive", "--in", "/src/object", "--out", "/work"}
	if req.Encrypted {
		args = append(args, "--encrypted")
	}
	if req.LoadDatabases {
		args = append(args, "--load-databases")
	}
	var env []string
	if req.Identity != "" {
		env = append(env, "PANEL_BACKUP_IDENTITY="+req.Identity)
	}
	id, err := eng.Create(ctx, engine.ContainerConfig{
		Name: "panel-" + sv.UUID() + "-verify-" + hex.EncodeToString(rnd[:]), Image: s.dbImage(),
		Entrypoint: args, Env: env, Labels: s.Mgr.TempLabels(sv.UUID()),
		User: strconv.Itoa(uid) + ":" + strconv.Itoa(gid),
		Mounts: []engine.Mount{
			{Source: bin, Target: "/panel-tool", ReadOnly: true},
			{Source: src, Target: "/src", ReadOnly: true},
			{Source: work, Target: "/work"},
		},
		ReadOnlyRootfs: true,
		Tmpfs:          map[string]string{"/tmp": "rw,nosuid,nodev,size=256m,mode=1777"},
		CapDrop:        []string{"ALL"},
		SecurityOpt:    []string{"no-new-privileges"},
		Resources:      engine.Resources{Memory: VerifyMemory, MemorySwap: VerifyMemory, PidsLimit: 256},
		NetworkMode:    "none",
	})
	if err != nil {
		return res, err
	}
	defer func() {
		rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = eng.Remove(rctx, id)
	}()
	if err := eng.Start(ctx, id); err != nil {
		return res, err
	}
	code, err := eng.Wait(ctx, id)
	if err != nil {
		return res, err
	}
	out := ""
	if rc, err := eng.Logs(context.Background(), id, false); err == nil {
		b, _ := io.ReadAll(io.LimitReader(rc, 4<<20))
		rc.Close()
		out = string(b)
	}
	got, ok := parseToolResult(out)
	if !ok {
		tail := strings.TrimSpace(out)
		if len(tail) > 400 {
			tail = tail[len(tail)-400:]
		}
		return res, fmt.Errorf("verify container exit code %d: %s", code, tail)
	}
	got.ObjectBytes, got.Encrypted = res.ObjectBytes, res.Encrypted
	if !got.Successful {
		return got, errors.New(got.Error)
	}
	return got, nil
}

// parseToolResult zoekt de laatste resultaatregel in de uitvoer van de container.
func parseToolResult(out string) (VerifyResult, bool) {
	var res VerifyResult
	found := false
	sc := bufio.NewScanner(strings.NewReader(out))
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for sc.Scan() {
		line := sc.Text()
		if i := strings.Index(line, ResultPrefix); i >= 0 {
			var r VerifyResult
			if json.Unmarshal([]byte(line[i+len(ResultPrefix):]), &r) == nil {
				res, found = r, true
			}
		}
	}
	return res, found
}

// fetchChecked downloadt het object naar path (eigenaar uid:gid, alleen-lezen) en controleert lengte en SHA-256.
func (s *Service) fetchChecked(ctx context.Context, req VerifyRequest, path string, uid, gid int) (int64, bool, error) {
	st, err := newStore(req.S3)
	if err != nil {
		return 0, false, err
	}
	defer st.Close()
	body, size, err := st.get(ctx, req.Key)
	if err != nil {
		return 0, false, fmt.Errorf("download: %w", err)
	}
	defer body.Close()
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o400)
	if err != nil {
		return 0, false, err
	}
	h := sha256.New()
	head := &headWriter{n: len(AgeMagic)}
	n, err := io.Copy(io.MultiWriter(f, h, head), ctxReader{ctx, body})
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return n, false, fmt.Errorf("download: %w", err)
	}
	if err := os.Chown(path, uid, gid); err != nil {
		return n, false, err
	}
	if (size > 0 && n != size) || (req.Size > 0 && n != req.Size) {
		return n, false, fmt.Errorf("download incomplete: %d bytes", n)
	}
	if hex.EncodeToString(h.Sum(nil)) != req.SHA256 {
		return n, false, errors.New("checksum mismatch: the backup is corrupt or was changed")
	}
	return n, string(head.b) == AgeMagic, nil
}

// headWriter onthoudt de eerste n bytes.
type headWriter struct {
	n int
	b []byte
}

func (h *headWriter) Write(p []byte) (int, error) {
	if rest := h.n - len(h.b); rest > 0 {
		if rest > len(p) {
			rest = len(p)
		}
		h.b = append(h.b, p[:rest]...)
	}
	return len(p), nil
}
