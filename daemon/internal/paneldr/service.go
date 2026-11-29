package paneldr

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"panel/daemon/internal/agecrypt"
	"panel/daemon/internal/backup"
)

// Panelbackups vanuit het panel (PUT /api/panel-backups/{id}): de daemon op de panelmachine draait
// deploy/panel-backup.sh --stream (dat de tar met dumps, panel.env, daemon-state en volumes op stdout schrijft), en
// streamt die door zstd + age (Sealer) naar de backuplocatie, met SHA-256 en MD5 tijdens het streamen (één pass, over
// de versleutelde bytes) en daarna `<sleutel>.sha256` en `<sleutel>.md5` ernaast (formaat van sha256sum/md5sum). Het panel vraagt de status op (GET); de daemon rapporteert niet terug.

var (
	// ErrNotLocal: geen panel-checkout op deze node.
	ErrNotLocal = errors.New("panel backups are only made on the panel machine (PANEL_REPO_DIR)")
	// ErrRunning: er loopt al een panelbackup.
	ErrRunning = errors.New("a panel backup is already running")
	// ErrInvalid: ongeldig verzoek.
	ErrInvalid = errors.New("invalid panel backup request")
	// ErrNotFound: onbekende job.
	ErrNotFound = errors.New("unknown panel backup (daemon restarted?)")
)

// Request is PanelBackupRequest uit openapi.yaml.
type Request struct {
	S3        backup.S3 `json:"s3"`
	Key       string    `json:"key"`
	Recipient string    `json:"recipient"`
	// PostfixSpool: ook de mailwachtrij (standaard niet; mail in de wachtrij wordt opnieuw aangeboden door de afzender).
	PostfixSpool bool `json:"postfix_spool"`
}

// Status is PanelBackupJob uit openapi.yaml.
type Status struct {
	ID         int             `json:"id"`
	State      string          `json:"state"` // running | completed | failed | cancelled
	Phase      string          `json:"phase"` // collecting | uploading | done
	Bytes      int64           `json:"bytes"`
	SHA256     string          `json:"sha256,omitempty"`
	MD5        string          `json:"md5,omitempty"`
	Size       int64           `json:"size,omitempty"`
	Manifest   json.RawMessage `json:"manifest,omitempty"`
	Error      string          `json:"error,omitempty"`
	LogTail    string          `json:"log_tail"`
	StartedAt  time.Time       `json:"started_at"`
	FinishedAt *time.Time      `json:"finished_at"`
}

// Runner start het verzamelscript: tar naar stdout, voortgang/fouten naar stderr, manifest naar manifestPath.
type Runner func(ctx context.Context, stdout, stderr io.Writer, manifestPath string, req Request) error

// Service beheert de panelbackups van deze daemon (één tegelijk).
type Service struct {
	RepoDir string // PANEL_REPO_DIR
	EnvFile string // PANEL_ENV_FILE
	TmpDir  string // $DATA_DIR/tmp (manifest)
	Sealer  Sealer
	Run     Runner // nil = deploy/panel-backup.sh --stream

	mu   sync.Mutex
	jobs map[int]*job
}

type job struct {
	mu     sync.Mutex
	st     Status
	cancel context.CancelFunc
	log    tailBuffer
}

// Enabled: er is een checkout met deploy/panel-backup.sh.
func (s *Service) Enabled() bool {
	if s == nil {
		return false
	}
	if s.Run != nil {
		return true
	}
	if s.RepoDir == "" {
		return false
	}
	st, err := os.Stat(filepath.Join(s.RepoDir, "deploy", "panel-backup.sh"))
	return err == nil && !st.IsDir()
}

func (s *Service) sealer() Sealer {
	if s.Sealer != nil {
		return s.Sealer
	}
	return AgeSealer{}
}

// Start begint panelbackup id op de achtergrond.
func (s *Service) Start(id int, req Request) error {
	if !s.Enabled() {
		return ErrNotLocal
	}
	if id < 1 || !req.S3.Valid() || !backup.ValidKey(req.Key) || !agecrypt.ValidRecipient(strings.TrimSpace(req.Recipient)) {
		return ErrInvalid
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.jobs == nil {
		s.jobs = map[int]*job{}
	}
	for jid, j := range s.jobs {
		j.mu.Lock()
		running := j.st.State == "running"
		j.mu.Unlock()
		if running {
			if jid == id {
				return nil // al gestart (herhaald verzoek)
			}
			return ErrRunning
		}
	}
	// Oude afgelopen jobs vergeten (het panel heeft ze dan al lang opgehaald).
	for jid, j := range s.jobs {
		j.mu.Lock()
		old := j.st.FinishedAt != nil && time.Since(*j.st.FinishedAt) > 24*time.Hour
		j.mu.Unlock()
		if old {
			delete(s.jobs, jid)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Hour)
	j := &job{st: Status{ID: id, State: "running", Phase: "collecting", StartedAt: time.Now().UTC()}, cancel: cancel}
	s.jobs[id] = j
	go func() {
		defer cancel()
		err := s.run(ctx, j, req)
		now := time.Now().UTC()
		j.mu.Lock()
		defer j.mu.Unlock()
		j.st.FinishedAt = &now
		j.st.LogTail = backup.Scrub(j.log.String(), req.S3)
		switch {
		case err == nil:
			j.st.State, j.st.Phase = "completed", "done"
		case errors.Is(ctx.Err(), context.Canceled):
			j.st.State, j.st.Error = "cancelled", "cancelled"
		default:
			j.st.State, j.st.Error = "failed", trim(backup.Scrub(err.Error(), req.S3), 1000)
		}
	}()
	return nil
}

func (s *Service) run(ctx context.Context, j *job, req Request) error {
	if err := os.MkdirAll(s.TmpDir, 0o700); err != nil {
		return err
	}
	mf, err := os.CreateTemp(s.TmpDir, "panel-backup-manifest-*.json")
	if err != nil {
		return err
	}
	mf.Close()
	defer os.Remove(mf.Name())

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	tarR, tarW := io.Pipe()
	runErr := make(chan error, 1)
	go func() {
		err := s.runner()(ctx, tarW, &j.log, mf.Name(), req)
		if err != nil {
			err = fmt.Errorf("collecting: %w%s", err, lastLine(j.log.String()))
		}
		tarW.CloseWithError(err)
		runErr <- err
	}()
	objR, objW := io.Pipe()
	packed := make(chan Packed, 1)
	go func() {
		p, err := Pack(s.sealer(), objW, &progressReader{r: tarR, j: j}, req.Recipient)
		tarR.CloseWithError(err)
		objW.CloseWithError(err)
		packed <- p
	}()
	j.set(func(st *Status) { st.Phase = "uploading" })
	sums, putErr := backup.PutObjectSums(ctx, req.S3, req.Key, objR)
	objR.CloseWithError(errors.New("upload ended"))
	p := <-packed
	if putErr != nil {
		cancel()
		if err := <-runErr; err != nil && !errors.Is(err, context.Canceled) {
			return err
		}
		return fmt.Errorf("upload: %w", putErr)
	}
	if err := <-runErr; err != nil {
		_ = backup.RemoveObject(context.Background(), req.S3, req.Key)
		return err
	}
	if sums.SHA256 != p.SHA256 || sums.MD5 != p.MD5 {
		_ = backup.RemoveObject(context.Background(), req.S3, req.Key)
		return errors.New("checksum of the upload differs from the archive")
	}
	if err := putSidecars(ctx, req.S3, req.Key, p.SHA256, p.MD5); err != nil {
		return err
	}
	man, _ := os.ReadFile(mf.Name())
	j.set(func(st *Status) {
		st.SHA256, st.MD5, st.Size = p.SHA256, p.MD5, p.Size
		if json.Valid(man) {
			st.Manifest = man
		}
	})
	return nil
}

// sidecarLine is een regel in het formaat van sha256sum/md5sum (`<hex>  <bestandsnaam>`).
func sidecarLine(sum, key string) string { return sum + "  " + filepath.Base(key) + "\n" }

// putSidecars zet `<key>.sha256` en (als md5 bekend is) `<key>.md5` naast het archief.
func putSidecars(ctx context.Context, loc backup.S3, key, sha, md5 string) error {
	if _, err := backup.PutObject(ctx, loc, key+".sha256", strings.NewReader(sidecarLine(sha, key))); err != nil {
		return fmt.Errorf("upload checksum: %w", err)
	}
	if md5 != "" {
		if _, err := backup.PutObject(ctx, loc, key+".md5", strings.NewReader(sidecarLine(md5, key))); err != nil {
			return fmt.Errorf("upload checksum: %w", err)
		}
	}
	return nil
}

func (s *Service) runner() Runner {
	if s.Run != nil {
		return s.Run
	}
	return func(ctx context.Context, stdout, stderr io.Writer, manifestPath string, req Request) error {
		args := []string{filepath.Join(s.RepoDir, "deploy", "panel-backup.sh"), "--stream", "--manifest-out", manifestPath}
		if req.PostfixSpool {
			args = append(args, "--postfix-spool")
		}
		cmd := exec.CommandContext(ctx, "bash", args...)
		cmd.Env = append(os.Environ(), "PANEL_ENV_FILE="+s.EnvFile)
		cmd.Stdout, cmd.Stderr = stdout, stderr
		cmd.WaitDelay = 10 * time.Second
		return cmd.Run()
	}
}

// Get geeft de status van job id.
func (s *Service) Get(id int) (Status, error) {
	s.mu.Lock()
	j := s.jobs[id]
	s.mu.Unlock()
	if j == nil {
		return Status{}, ErrNotFound
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	st := j.st
	if st.State == "running" {
		st.LogTail = j.log.String()
	}
	return st, nil
}

// Cancel breekt job id af (het half geüploade object wordt verwijderd).
func (s *Service) Cancel(id int) error {
	s.mu.Lock()
	j := s.jobs[id]
	s.mu.Unlock()
	if j == nil {
		return ErrNotFound
	}
	j.cancel()
	return nil
}

func (j *job) set(f func(*Status)) {
	j.mu.Lock()
	f(&j.st)
	j.mu.Unlock()
}

type progressReader struct {
	r io.Reader
	j *job
}

func (p *progressReader) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	if n > 0 {
		p.j.set(func(st *Status) { st.Bytes += int64(n) })
	}
	return n, err
}

// tailBuffer bewaart de laatste 8 KiB van stderr van het script.
type tailBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf.Write(p)
	if t.buf.Len() > 8192 {
		b := t.buf.Bytes()[t.buf.Len()-8192:]
		nb := make([]byte, len(b))
		copy(nb, b)
		t.buf.Reset()
		t.buf.Write(nb)
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.buf.String()
}

func lastLine(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	if i := strings.LastIndexByte(s, '\n'); i >= 0 {
		s = s[i+1:]
	}
	return ": " + trim(s, 300)
}

func trim(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
