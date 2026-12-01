package backup

import (
	"archive/tar"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"panel/daemon/internal/engine"
	"panel/daemon/internal/server"
)

// DefaultDBImage bevat mariadb-dump en mariadb (dezelfde als de MariaDB in compose).
const DefaultDBImage = "mariadb:11"

// Database zijn de credentials uit DatabaseCredentials (openapi.yaml).
type Database struct {
	Name     string `json:"name"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username"`
	Password string `json:"password"`
}

// String houdt het wachtwoord uit logs.
func (d Database) String() string { return "Database{" + d.Name + "}" }

// BackupRequest is BackupRequest uit openapi.yaml.
type BackupRequest struct {
	BackupID  int        `json:"backup_id"`
	S3        S3         `json:"s3"`
	Key       string     `json:"key"`
	Ignore    []string   `json:"ignore"`
	Databases []Database `json:"databases"`
	// Recipients: publieke age-sleutels (`age1…`); leeg = onversleuteld (zoals oude panels).
	Recipients []string `json:"recipients,omitempty"`
}

// RestoreRequest is RestoreRequest uit openapi.yaml.
type RestoreRequest struct {
	S3     S3     `json:"s3"`
	Key    string `json:"key"`
	SHA256 string `json:"sha256"`
	// MD5: extra controle naast de SHA-256 (leeg bij oude backups: dan alleen de SHA-256).
	MD5       string     `json:"md5,omitempty"`
	Databases []Database `json:"databases"`
	// Encrypted: het panel weet dat de backup versleuteld is (een onversleuteld object wordt dan geweigerd).
	Encrypted bool `json:"encrypted,omitempty"`
	// Identity: de privésleutel (`AGE-SECRET-KEY-1…`), alleen voor de duur van het verzoek; nooit in logs.
	Identity string `json:"identity,omitempty"`
}

// String houdt de sleutel en credentials uit logs.
func (RestoreRequest) String() string { return "RestoreRequest{…}" }

// Reporter meldt het resultaat aan het panel.
type Reporter interface {
	// ReportBackup: sums alleen bij ok (grootte, SHA-256 en MD5 van het object op de locatie).
	ReportBackup(id int, ok bool, sums Sums, errMsg string)
	ReportRestore(id int, ok bool, errMsg string)
}

// ErrBusy: er loopt al een backup of herstel voor deze server.
var ErrBusy = errors.New("a backup or restore is already running for this server")

// Service voert backups en herstel uit.
type Service struct {
	Mgr     *server.Manager
	Rep     Reporter
	Log     *slog.Logger
	DBImage string
	// ProgressEvery is het interval van backup_progress (standaard 1 s).
	ProgressEvery time.Duration
	// ResticImage is de restic-image voor incrementele backups (standaard DefaultResticImage).
	ResticImage string
	// RcloneImage is de rclone-image voor incrementele backups naar FTP en SMB (standaard DefaultRcloneImage).
	RcloneImage string
	// ResticLocalRepo (alleen tests): hostmap met per server een lokale repository in plaats van S3.
	ResticLocalRepo string
	// ToolBinary is het programma dat in de testcontainer van een hersteltest draait (`backup-tool verify-archive`);
	// standaard de daemon zelf (os.Executable, statisch gebouwd).
	ToolBinary string

	verifying atomic.Bool
	checking  atomic.Bool // hersteltest van een restic-repository (restic_check.go)
	mu        sync.Mutex
	jobs      map[string]*job
	wg        sync.WaitGroup
}

// Wait wacht op lopende taken (tests).
func (s *Service) Wait() { s.wg.Wait() }

var (
	reDBName = regexp.MustCompile(`^[A-Za-z0-9_]{1,64}$`)
	reSafe   = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,255}$`)
	reSHA    = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// ValidateDatabases controleert de dumpgegevens (ze komen in een container-omgeving).
func ValidateDatabases(dbs []Database) error {
	for _, d := range dbs {
		if !reDBName.MatchString(d.Name) || !reSafe.MatchString(d.Host) || !reSafe.MatchString(d.Username) || d.Port < 1 || d.Port > 65535 {
			return fmt.Errorf("invalid database credentials for %q", d.Name)
		}
	}
	return nil
}

func (s *Service) progressEvery() time.Duration {
	if s.ProgressEvery > 0 {
		return s.ProgressEvery
	}
	return time.Second
}

func (s *Service) dbImage() string {
	if s.DBImage != "" {
		return s.DBImage
	}
	return DefaultDBImage
}

// StartBackup start een backup op de achtergrond; het resultaat gaat naar het panel.
func (s *Service) StartBackup(sv *server.Server, req BackupRequest) error {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Hour)
	j := s.begin(sv.UUID(), req.BackupID, "backup", PhasePreparing, cancel)
	if j == nil {
		cancel()
		return ErrBusy
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer s.end(sv.UUID())
		defer cancel()
		stop := s.ticker(sv, j)
		sums, err := s.runBackup(ctx, sv, j, req)
		stop()
		s.finish(sv, j, err)
		if err != nil {
			msg := scrub(err.Error(), req.S3, req.Databases)
			if j.isCancelled() {
				msg = CancelledMsg
			}
			s.Log.Warn("backup failed", "uuid", sv.UUID(), "backup", req.BackupID, "err", msg)
			s.Rep.ReportBackup(req.BackupID, false, Sums{}, msg)
			return
		}
		s.Rep.ReportBackup(req.BackupID, true, sums, "")
	}()
	return nil
}

// StartRestore start een herstel op de achtergrond.
func (s *Service) StartRestore(sv *server.Server, backupID int, req RestoreRequest) error {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Hour)
	j := s.begin(sv.UUID(), backupID, "restore", PhaseStopping, cancel)
	if j == nil {
		cancel()
		return ErrBusy
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer s.end(sv.UUID())
		defer cancel()
		stop := s.ticker(sv, j)
		err := s.runRestore(ctx, sv, j, req)
		stop()
		s.finish(sv, j, err)
		if err != nil {
			msg := scrubKey(scrub(err.Error(), req.S3, req.Databases), req.Identity)
			if j.isCancelled() {
				s.Log.Info("restore cancelled", "uuid", sv.UUID(), "backup", backupID)
				sv.DaemonMessage("info", "restore cancelled; the server data was not changed")
				s.Rep.ReportRestore(backupID, false, CancelledMsg)
				return
			}
			s.Log.Warn("restore failed", "uuid", sv.UUID(), "backup", backupID, "err", msg)
			sv.DaemonMessage("error", "restore failed: "+msg)
			s.Rep.ReportRestore(backupID, false, msg)
			return
		}
		s.Rep.ReportRestore(backupID, true, "")
	}()
	return nil
}

// scrub haalt geheimen uit een foutmelding.
func scrub(msg string, s3 S3, dbs []Database) string {
	for _, secret := range append([]string{s3.SecretKey, s3.AccessKey, s3.Password}, passwords(dbs)...) {
		if len(secret) >= 4 {
			msg = strings.ReplaceAll(msg, secret, "***")
		}
	}
	if len(msg) > 1000 {
		msg = msg[:1000]
	}
	return msg
}

// scrubKey haalt een privésleutel uit een foutmelding (age noemt hem nooit, maar voor de zekerheid).
func scrubKey(msg, identity string) string {
	if len(identity) >= 16 {
		msg = strings.ReplaceAll(msg, identity, "***")
	}
	return msg
}

func passwords(dbs []Database) []string {
	var out []string
	for _, d := range dbs {
		out = append(out, d.Password)
	}
	return out
}

func (s *Service) tmpDir(pattern string) (string, error) {
	base := filepath.Join(s.Mgr.DataDir(), "tmp")
	if err := os.MkdirAll(base, 0o700); err != nil {
		return "", err
	}
	return os.MkdirTemp(base, pattern)
}

// ---------- backup ----------

func (s *Service) runBackup(ctx context.Context, sv *server.Server, j *job, req BackupRequest) (Sums, error) {
	if !reSafe2.MatchString(req.Key) || strings.Contains(req.Key, "..") {
		return Sums{}, errors.New("invalid S3 key")
	}
	if err := ValidateDatabases(req.Databases); err != nil {
		return Sums{}, err
	}
	if !ValidRecipients(req.Recipients) {
		return Sums{}, fmt.Errorf("%w: recipients", ErrInvalid)
	}
	store, err := newStore(req.S3)
	if err != nil {
		return Sums{}, err
	}
	handedOff := false // true: putStream ruimt store op de achtergrond op (annulering)
	defer func() {
		if !handedOff {
			store.Close()
		}
	}()
	var dumpDir string
	if len(req.Databases) > 0 {
		if err := j.enter(PhaseDumping, 0); err != nil {
			return Sums{}, err
		}
		dumpDir, err = s.tmpDir("backup-" + sv.UUID() + "-")
		if err != nil {
			return Sums{}, err
		}
		defer os.RemoveAll(dumpDir)
		uid, gid := s.Mgr.Owner()
		if err := os.Chown(dumpDir, uid, gid); err != nil {
			return Sums{}, err
		}
		for _, db := range req.Databases {
			if err := s.dump(ctx, sv, db, dumpDir); err != nil {
				return Sums{}, fmt.Errorf("dump of database %s: %w", db.Name, err)
			}
		}
		if err := j.enter(PhasePreparing, 0); err != nil {
			return Sums{}, err
		}
	}
	vol := s.Mgr.Volume(sv.UUID())
	root, err := os.OpenRoot(vol)
	if err != nil {
		return Sums{}, fmt.Errorf("opening server data: %w", err)
	}
	defer root.Close()
	ig := NewIgnore(req.Ignore)
	total := measure(ctx, root, ig)
	if dumpDir != "" {
		if ents, err := os.ReadDir(dumpDir); err == nil {
			for _, e := range ents {
				if info, err := e.Info(); err == nil {
					total += info.Size()
				}
			}
		}
	}
	if err := j.enter(PhaseArchiving, total); err != nil {
		return Sums{}, err
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	sums := NewChecksums()
	pr, pw := io.Pipe()
	encDone := make(chan error, 1)
	go func() {
		// tar → zstd → age (als er recipients zijn) → SHA-256 + MD5 (één pass) + upload.
		enc, err := EncryptWriter(io.MultiWriter(sums, pw), req.Recipients)
		if err == nil {
			err = compressTar(enc, func(tw *tar.Writer) error {
				return writeTar(ctx, tw, root, ig, dumpDir, &j.bytes)
			})
			if cerr := enc.Close(); err == nil {
				err = cerr // laatste age-stuk
			}
		}
		pw.CloseWithError(err) // nil = EOF
		encDone <- err
	}()
	var size int64
	var putErr error
	size, putErr, handedOff = putStream(ctx, locationID(req.S3), store, req.Key, pr)
	pr.CloseWithError(errUploadEnded) // maakt de encoder los bij een fout
	encErr := <-encDone
	if putErr == nil && encErr == nil {
		// Vanaf hier niet meer te annuleren; kwam de annulering net te laat binnen, dan toch weg ermee.
		if err := j.advance(PhaseFinishing); err != nil {
			putErr = err
		}
	}
	if putErr != nil || encErr != nil {
		if putErr == nil {
			// Geüpload, maar daarna afgebroken: het object weer weg (na een mislukte put is er al geen object).
			_ = store.remove(context.Background(), req.Key)
		}
		if j.isCancelled() {
			return Sums{}, errCancelled
		}
		// Een encoder die alleen stopte omdat de upload ophield, is niet de oorzaak: dan de fout van de upload melden.
		if encErr != nil && !errors.Is(encErr, io.ErrClosedPipe) && !(putErr != nil && errors.Is(encErr, errUploadEnded)) {
			return Sums{}, fmt.Errorf("archiving: %w", encErr)
		}
		return Sums{}, fmt.Errorf("upload: %w", putErr)
	}
	out := Sums{Size: size, SHA256: sums.SHA256(), MD5: sums.MD5()}
	annotateMD5(ctx, store, req.Key, out.MD5)
	return out, nil
}

// errUploadEnded sluit de pipe naar de encoder als de upload ophoudt.
var errUploadEnded = errors.New("upload ended")

var reSafe2 = regexp.MustCompile(`^[A-Za-z0-9_./=+-]{1,512}$`)

// ---------- databasetools ----------

// tool draait een tijdelijke container met de MariaDB-tools en geeft de exitcode en het
// laatste stuk van de uitvoer. dir wordt als /work gemount.
func (s *Service) tool(ctx context.Context, sv *server.Server, db Database, dir string, entrypoint []string, env []string) (string, error) {
	eng := s.Mgr.Engine()
	netw, err := s.Mgr.DBNetwork(ctx, sv, db.Host)
	if err != nil {
		return "", err
	}
	if db.Host != s.Mgr.MariaDBName() {
		port := db.Port
		if port == 0 {
			port = 3306
		}
		defer s.Mgr.AllowEgress(ctx, sv.UUID(), net.JoinHostPort(db.Host, strconv.Itoa(port)), 3306)()
	}
	if err := eng.EnsureImage(ctx, s.dbImage(), nil); err != nil {
		return "", fmt.Errorf("image %s: %w", s.dbImage(), err)
	}
	uid, gid := s.Mgr.Owner()
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	name := "panel-" + sv.UUID() + "-dbtool-" + hex.EncodeToString(rnd[:])
	env = append(env, "MYSQL_PWD="+db.Password)
	id, err := eng.Create(ctx, engine.ContainerConfig{
		Name: name, Image: s.dbImage(), Entrypoint: entrypoint,
		Env: env, Labels: s.Mgr.TempLabels(sv.UUID()),
		User:        strconv.Itoa(uid) + ":" + strconv.Itoa(gid),
		Mounts:      []engine.Mount{{Source: dir, Target: "/work"}},
		CapDrop:     []string{"ALL"},
		SecurityOpt: []string{"no-new-privileges"},
		Resources:   engine.Resources{Memory: 512 << 20, MemorySwap: 512 << 20, PidsLimit: 128},
		NetworkMode: netw,
	})
	if err != nil {
		return "", err
	}
	defer func() {
		rctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = eng.Remove(rctx, id)
	}()
	if err := eng.Start(ctx, id); err != nil {
		return "", err
	}
	code, err := eng.Wait(ctx, id)
	if err != nil {
		return "", err
	}
	if code != 0 {
		tail := ""
		if rc, err := eng.Logs(ctx, id, false); err == nil {
			b, _ := io.ReadAll(io.LimitReader(rc, 64<<10))
			rc.Close()
			tail = strings.TrimSpace(string(b))
			if len(tail) > 400 {
				tail = tail[len(tail)-400:]
			}
		}
		return "", fmt.Errorf("exit code %d: %s", code, scrub(tail, S3{}, []Database{db}))
	}
	return "", nil
}

func dbEnv(db Database) []string {
	return []string{"DB_HOST=" + db.Host, "DB_PORT=" + strconv.Itoa(db.Port), "DB_USER=" + db.Username, "DB_NAME=" + db.Name}
}

func (s *Service) dump(ctx context.Context, sv *server.Server, db Database, dir string) error {
	_, err := s.tool(ctx, sv, db, dir, []string{"/bin/sh", "-c",
		`exec mariadb-dump --host="$DB_HOST" --port="$DB_PORT" --user="$DB_USER" --single-transaction --skip-lock-tables --routines --events --result-file="/work/$DB_NAME.sql" "$DB_NAME"`},
		dbEnv(db))
	return err
}

func (s *Service) load(ctx context.Context, sv *server.Server, db Database, dir string) error {
	_, err := s.tool(ctx, sv, db, dir, []string{"/bin/sh", "-c",
		`exec mariadb --host="$DB_HOST" --port="$DB_PORT" --user="$DB_USER" "$DB_NAME" < "/work/$DB_NAME.sql"`},
		dbEnv(db))
	return err
}

// ---------- herstel ----------

func (s *Service) runRestore(ctx context.Context, sv *server.Server, j *job, req RestoreRequest) (err error) {
	if !reSafe2.MatchString(req.Key) || strings.Contains(req.Key, "..") || !reSHA.MatchString(req.SHA256) || !ValidMD5(req.MD5) || !ValidIdentity(req.Identity) {
		return errors.New("invalid restore request")
	}
	if err := ValidateDatabases(req.Databases); err != nil {
		return err
	}
	store, err := newStore(req.S3)
	if err != nil {
		return err
	}
	defer store.Close()
	uid, gid := s.Mgr.Owner()
	uuid := sv.UUID()
	vol := s.Mgr.Volume(uuid)
	parent := filepath.Dir(vol)

	// Stap 1: server stoppen en uit houden.
	wasRunning := sv.WasRunning()
	release, err := sv.HoldStopped()
	if err != nil {
		return fmt.Errorf("stopping server: %w", err)
	}
	defer func() {
		release()
		if wasRunning {
			sv.StartAfter() // ook na een mislukt herstel: de oude data is dan heel
		}
	}()
	if err := j.enter(PhaseDownloading, 0); err != nil {
		return err
	}

	// Stap 2+3: downloaden, checksum bijhouden en uitpakken naar een tijdelijke map naast de data.
	tmp, err := os.MkdirTemp(parent, ".restore-"+uuid+"-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp) // na een geslaagde swap bestaat hij niet meer
	dumpDir, err := s.tmpDir("restore-" + uuid + "-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dumpDir)
	if err := os.Chown(tmp, uid, gid); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o750); err != nil {
		return err
	}
	if err := os.Chown(dumpDir, uid, gid); err != nil {
		return err
	}
	if err := s.download(ctx, j, store, req, tmp, dumpDir, uid, gid); err != nil {
		if j.isCancelled() {
			return errCancelled
		}
		return err
	}
	// Vanaf hier geen annuleren meer: na deze controle wordt de data omgewisseld.
	if err := j.advance(PhaseApplying); err != nil {
		return err
	}

	// Stap 4: oude data opzij, nieuwe op zijn plek.
	old := ""
	if _, serr := os.Lstat(vol); serr == nil {
		old = filepath.Join(parent, ".old-"+uuid+"-"+strconv.FormatInt(time.Now().UnixNano(), 36))
		if err := os.Rename(vol, old); err != nil {
			return fmt.Errorf("moving old data aside: %w", err)
		}
	}
	if err := os.Rename(tmp, vol); err != nil {
		if old != "" {
			_ = os.Rename(old, vol)
		}
		return fmt.Errorf("moving restored data into place: %w", err)
	}
	for _, db := range req.Databases {
		if _, serr := os.Stat(filepath.Join(dumpDir, db.Name+".sql")); serr != nil {
			s.Log.Warn("database not in backup, skipped", "uuid", uuid, "db", db.Name)
			continue
		}
		if err := s.load(ctx, sv, db, dumpDir); err != nil {
			// Terugdraaien: de oude bestanden komen terug.
			if old != "" {
				failed := vol + ".failed"
				if os.Rename(vol, failed) == nil {
					if os.Rename(old, vol) == nil {
						_ = os.RemoveAll(failed)
					}
				}
			}
			return fmt.Errorf("restoring database %s (files rolled back): %w", db.Name, err)
		}
	}
	// Stap 5: oude data weg.
	if old != "" {
		if err := os.RemoveAll(old); err != nil {
			s.Log.Warn("removing old data failed", "dir", old, "err", err)
		}
	}
	_ = j.advance(PhaseFinishing)
	return nil
}

// download haalt het object op, pakt het uit en controleert de SHA-256 en de lengte.
// Pas als alles klopt geeft hij nil.
func (s *Service) download(ctx context.Context, j *job, store store, req RestoreRequest, tmp, dumpDir string, uid, gid int) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	body, size, err := store.get(ctx, req.Key)
	if err != nil {
		return fmt.Errorf("download: %w", err)
	}
	defer body.Close()
	j.setTotal(size)
	sums := NewChecksums()
	got := &j.bytes
	tee := io.TeeReader(&countReader{r: body, n: got}, sums)
	dst, err := os.OpenRoot(tmp)
	if err != nil {
		return err
	}
	defer dst.Close()
	dumps, err := os.OpenRoot(dumpDir)
	if err != nil {
		return err
	}
	defer dumps.Close()

	plain, err := Plain(tee, req.Identity, req.Encrypted)
	if err != nil {
		return err
	}
	if err := extract(ctx, plain, dst, dumps, uid, gid, nil); err != nil {
		return fmt.Errorf("download/extract: %w", err)
	}
	if _, err := io.Copy(io.Discard, tee); err != nil {
		return fmt.Errorf("download: %w", err)
	}
	if got.Load() != size {
		return fmt.Errorf("download incomplete: %d of %d bytes", got.Load(), size)
	}
	return sums.Verify(req.SHA256, req.MD5)
}
