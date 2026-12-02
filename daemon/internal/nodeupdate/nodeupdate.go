// Package nodeupdate werkt een remote node bij naar een panelrelease (POST /api/node-update). De daemon kan zichzelf
// niet vervangen en daarna nog controleren of de nieuwe versie draait; dat doet deploy/node-update.sh op de host, als
// eigen systemd-unit (systemd-run, zoals de panel-upgrade), zodat een herstart van panel-daemon hem niet stopt.
//
// Start haalt de node-bestanden van het panel (/join/files.tar.gz, sha256 van het panel; daarin node-update.sh,
// lib/release-verify.sh en rebrand-migrate.sh), pakt ze uit in <StateDir>/files-<tijd> en start de helper. De helper
// controleert de release met cosign, vervangt daemon en Caddy, herstart de daemon (containers blijven draaien) en rolt
// terug als de nieuwe daemon niet binnen de timeout antwoordt. Voortgang: <StateDir>/status.json en de log.
package nodeupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	// ErrRunning: er loopt al een node-update.
	ErrRunning = errors.New("a node update is already running")
	// ErrBadRequest: ongeldige versie, commit of timeout.
	ErrBadRequest = errors.New("version must be MAJOR.MINOR.PATCH, commit a hex sha (7-40), timeout_seconds 30-1800")
)

var (
	versionRe = regexp.MustCompile(`^\d+\.\d+\.\d+$`)
	commitRe  = regexp.MustCompile(`^[0-9a-f]{7,40}$`)
)

// Runner voert een commando uit (tests vervangen dit).
type Runner func(ctx context.Context, name string, args ...string) (string, error)

func execRunner(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return out.String(), fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(errb.String()))
	}
	return out.String(), nil
}

// Service bundelt de instellingen.
type Service struct {
	PanelURL string // PANEL_URL
	StateDir string // $DATA_DIR/node-update
	EnvFile  string // PANEL_ENV_FILE (gaat mee naar de helper)
	Run      Runner
	HTTP     *http.Client
	Now      func() time.Time
	// PidAlive controleert of het pid van de helper nog leeft (tests vervangen dit).
	PidAlive func(pid int) bool

	mu sync.Mutex
}

// Request is het NodeUpdateRequest-schema.
type Request struct {
	Version        string `json:"version"`
	Commit         string `json:"commit,omitempty"`
	TimeoutSeconds int    `json:"timeout_seconds,omitempty"`
}

// Status is het NodeUpdateStatus-schema (zonder daemonversie; die vult de API in).
type Status struct {
	State    string  `json:"state"` // idle | running | success | failed | rolled_back
	From     string  `json:"from"`
	To       string  `json:"to"`
	Commit   string  `json:"commit"`
	Step     string  `json:"step"`
	Started  *string `json:"started"`
	Finished *string `json:"finished"`
	Error    *string `json:"error"`
	LogTail  string  `json:"log_tail"`
}

// Started is het antwoord op een gestarte update.
type Started struct {
	Unit      string    `json:"unit"`
	StartedAt time.Time `json:"started_at"`
}

type fileStatus struct {
	Status
	PID int `json:"pid"`
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Service) client() *http.Client {
	if s.HTTP != nil {
		return s.HTTP
	}
	return &http.Client{Timeout: 2 * time.Minute}
}

func (s *Service) alive(pid int) bool {
	if s.PidAlive != nil {
		return s.PidAlive(pid)
	}
	_, err := os.Stat("/proc/" + strconv.Itoa(pid))
	return err == nil
}

func (s *Service) read() (fileStatus, bool) {
	b, err := os.ReadFile(filepath.Join(s.StateDir, "status.json"))
	if err != nil {
		return fileStatus{}, false
	}
	var st fileStatus
	if json.Unmarshal(b, &st) != nil || st.State == "" {
		return fileStatus{}, false
	}
	return st, true
}

// queuedGrace: zo lang telt een run zonder pid (de helper is nog niet begonnen) als lopend.
const queuedGrace = 5 * time.Minute

func (s *Service) running(st fileStatus) bool {
	if st.State != "running" {
		return false
	}
	if st.PID > 0 {
		return s.alive(st.PID)
	}
	if st.Started == nil {
		return false
	}
	t, err := time.Parse(time.RFC3339, *st.Started)
	return err == nil && s.now().Sub(t) < queuedGrace
}

// Status geeft de laatste run (state idle als er nog geen was). Een run die "running" zegt maar waarvan de helper
// niet meer leeft, wordt failed.
func (s *Service) Status() Status {
	st, ok := s.read()
	if !ok {
		return Status{State: "idle"}
	}
	if st.State == "running" && !s.running(st) {
		st.State = "failed"
		e := "the update helper stopped unexpectedly (step " + st.Step + ")"
		st.Error = &e
	}
	st.LogTail = s.logTail(60)
	return st.Status
}

func (s *Service) logTail(lines int) string {
	logs, _ := filepath.Glob(filepath.Join(s.StateDir, "node-update-*.log"))
	if len(logs) == 0 {
		return ""
	}
	sort.Strings(logs)
	b, err := os.ReadFile(logs[len(logs)-1])
	if err != nil {
		return ""
	}
	if len(b) > 64<<10 {
		b = b[len(b)-64<<10:]
	}
	l := strings.Split(strings.TrimRight(string(b), "\n"), "\n")
	if len(l) > lines {
		l = l[len(l)-lines:]
	}
	return strings.Join(l, "\n")
}

// Start haalt de node-bestanden van het panel en start de helper gedetacheerd. from = de commit die nu draait.
func (s *Service) Start(ctx context.Context, req Request, from string) (Started, error) {
	if !versionRe.MatchString(req.Version) || (req.Commit != "" && !commitRe.MatchString(req.Commit)) {
		return Started{}, ErrBadRequest
	}
	if req.TimeoutSeconds == 0 {
		req.TimeoutSeconds = 120
	}
	if req.TimeoutSeconds < 30 || req.TimeoutSeconds > 1800 {
		return Started{}, ErrBadRequest
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if st, ok := s.read(); ok && s.running(st) {
		return Started{}, ErrRunning
	}
	if err := os.MkdirAll(s.StateDir, 0o700); err != nil {
		return Started{}, err
	}
	now := s.now().UTC()
	stamp := now.Format("20060102T150405Z")
	dir := filepath.Join(s.StateDir, "files-"+stamp)
	if err := s.fetchFiles(ctx, dir); err != nil {
		_ = os.RemoveAll(dir)
		return Started{}, fmt.Errorf("node files from the panel: %w", err)
	}
	script := filepath.Join(dir, "node-update.sh")
	if fi, err := os.Stat(script); err != nil || !fi.Mode().IsRegular() {
		_ = os.RemoveAll(dir)
		return Started{}, errors.New("node files from the panel: node-update.sh is missing (panel too old?)")
	}
	s.pruneFiles(dir)
	if !commitRe.MatchString(from) {
		from = ""
	}
	started := now.Format(time.RFC3339)
	queued := fileStatus{Status: Status{State: "running", From: from, To: req.Version, Commit: req.Commit, Step: "queued", Started: &started}}
	if err := s.writeStatus(queued); err != nil {
		return Started{}, err
	}
	unit := "panel-node-update-" + stamp
	args := []string{"--unit", unit, "--collect", "--description=panel node update",
		"--setenv=PANEL_ENV_FILE=" + s.EnvFile,
		"/bin/bash", script, "--to", req.Version, "--files", dir, "--state-dir", s.StateDir,
		"--log", filepath.Join(s.StateDir, "node-update-"+stamp+".log"), "--timeout", strconv.Itoa(req.TimeoutSeconds)}
	if req.Commit != "" {
		args = append(args, "--commit", req.Commit)
	}
	if from != "" {
		args = append(args, "--from", from)
	}
	if s.PanelURL != "" {
		args = append(args, "--panel-url", strings.TrimRight(s.PanelURL, "/"))
	}
	run := s.Run
	if run == nil {
		run = execRunner
	}
	if _, err := run(ctx, "systemd-run", args...); err != nil {
		e := err.Error()
		queued.State, queued.Error = "failed", &e
		fin := s.now().UTC().Format(time.RFC3339)
		queued.Finished = &fin
		_ = s.writeStatus(queued)
		return Started{}, fmt.Errorf("systemd-run: %w", err)
	}
	return Started{Unit: unit, StartedAt: now}, nil
}

func (s *Service) writeStatus(st fileStatus) error {
	b, _ := json.Marshal(st)
	tmp := filepath.Join(s.StateDir, ".status.json.tmp")
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(s.StateDir, "status.json"))
}

// pruneFiles bewaart alleen de nieuwste twee files-*-mappen.
func (s *Service) pruneFiles(keep string) {
	dirs, _ := filepath.Glob(filepath.Join(s.StateDir, "files-*"))
	sort.Strings(dirs)
	for i := 0; i < len(dirs)-2; i++ {
		if dirs[i] != keep {
			_ = os.RemoveAll(dirs[i])
		}
	}
}

const maxFiles = 50 << 20

func (s *Service) get(ctx context.Context, path string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(s.PanelURL, "/")+path, nil)
	if err != nil {
		return nil, err
	}
	resp, err := s.client().Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("panel gave HTTP %d for %s", resp.StatusCode, path)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("%s is too large", path)
	}
	return b, nil
}

func (s *Service) fetchFiles(ctx context.Context, dir string) error {
	if s.PanelURL == "" {
		return errors.New("PANEL_URL is not set")
	}
	sum, err := s.get(ctx, "/join/files.tar.gz.sha256", 256)
	if err != nil {
		return err
	}
	want := strings.ToLower(strings.TrimSpace(strings.Fields(string(sum) + " ")[0]))
	if len(want) != 64 {
		return errors.New("panel served an invalid sha256")
	}
	b, err := s.get(ctx, "/join/files.tar.gz", maxFiles)
	if err != nil {
		return err
	}
	got := sha256.Sum256(b)
	if hex.EncodeToString(got[:]) != want {
		return errors.New("sha256 mismatch for files.tar.gz")
	}
	return extract(b, dir)
}

// extract pakt een tar.gz uit in dir: alleen gewone bestanden en mappen, geen paden buiten dir.
func extract(b []byte, dir string) error {
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return err
	}
	tr := tar.NewReader(zr)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	var total int64
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		name := filepath.Clean(h.Name)
		if name == "." {
			continue
		}
		if filepath.IsAbs(name) || name == ".." || strings.HasPrefix(name, "../") {
			return fmt.Errorf("unsafe path in files.tar.gz: %s", h.Name)
		}
		p := filepath.Join(dir, name)
		switch h.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(p, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			total += h.Size
			if total > 4*maxFiles {
				return errors.New("files.tar.gz unpacks too large")
			}
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				return err
			}
			f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(h.Mode)&0o755|0o600)
			if err != nil {
				return err
			}
			_, err = io.Copy(f, io.LimitReader(tr, h.Size))
			if cerr := f.Close(); err == nil {
				err = cerr
			}
			if err != nil {
				return err
			}
		default:
			// symlinks en dergelijke: overslaan
		}
	}
}
