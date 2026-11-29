package backup

// Hersteltest van incrementele backups (restic; docs/backups.md "Automatic restore tests").
//
//  1. `restic check --read-data-subset=<n>%` in de gewone restic-container van de server (zelfde netwerk, cache,
//     sftp-/rclone-route voor SFTP, FTP en SMB): de structuur van de repository plus n% van de data-packs wordt
//     gelezen en tegen hun hashes gecontroleerd. Zonder percentage alleen de structuur.
//  2. Proefherstel: een klein willekeurig bestand (≤ 1 MiB) uit de opgegeven (laatste) snapshot wordt met
//     `restic restore --include` naar een tijdelijke map gezet en de grootte vergeleken; restic controleert de hash
//     van elk blob dat het terugzet. Daarna is de map weg; de serverdata wordt niet aangeraakt.
//  3. Het resultaat gaat naar het panel als hersteltest van die snapshot (`POST /api/remote/backups/{id}/verify`).
//
// De test neemt de plek van de server in (één restic-operatie tegelijk, zodat het opruimen van verweesde locks veilig
// blijft), maar wijkt voor een backup, herstel of forget: die breekt hem af (het panel probeert het later opnieuw).
// Eén hersteltest van repositories tegelijk per node.

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"panel/daemon/internal/engine"
	"panel/daemon/internal/server"
)

// opCheck is de job van een hersteltest van een restic-repository (wijkt voor elke andere operatie).
const opCheck = "check"

// MaxSampleBytes: het proefbestand is hooguit zo groot.
const MaxSampleBytes = 1 << 20

// ResticCheckRequest is ResticCheckRequest uit openapi.yaml.
type ResticCheckRequest struct {
	ResticRepo
	// SnapshotID: snapshot voor het proefherstel (de laatste); leeg = geen proefherstel.
	SnapshotID string `json:"snapshot_id"`
	// ReadDataPercent: zoveel procent van de data lezen en controleren (0 = alleen de structuur).
	ReadDataPercent int `json:"read_data_percent"`
}

// String houdt het wachtwoord en de credentials uit logs.
func (ResticCheckRequest) String() string { return "ResticCheckRequest{…}" }

// ResticCheckResult is het rapport (BackupVerifyReport met kind=restic in panel-remote.yaml).
type ResticCheckResult struct {
	Successful      bool   `json:"successful"`
	Error           string `json:"error,omitempty"`
	Kind            string `json:"kind"` // restic
	SnapshotID      string `json:"snapshot_id,omitempty"`
	ReadDataPercent int    `json:"read_data_percent"`
	// SampleFile: het teruggezette proefbestand (relatief aan de serverroot); leeg = geen geschikt bestand.
	SampleFile  string `json:"sample_file,omitempty"`
	SampleBytes int64  `json:"sample_bytes"`
	// Cancelled: afgebroken omdat er een backup of herstel begon (geen fout; het panel probeert het opnieuw).
	Cancelled  bool  `json:"cancelled,omitempty"`
	DurationMS int64 `json:"duration_ms"`
}

// checkArgs is het restic-commando van de repositorycontrole.
func checkArgs(percent int) []string {
	args := []string{"check"}
	if percent > 0 {
		args = append(args, "--read-data-subset="+strconv.Itoa(percent)+"%")
	}
	return args
}

// StartResticCheck start de hersteltest van de repository van sv op de achtergrond (backupID = de snapshot in het
// panel). ErrBusy als er al een loopt op deze node of als de server bezig is.
func (s *Service) StartResticCheck(sv *server.Server, backupID int, req ResticCheckRequest) error {
	if backupID < 1 || req.ReadDataPercent < 0 || req.ReadDataPercent > 100 {
		return fmt.Errorf("%w: check request", ErrInvalid)
	}
	if err := req.ResticRepo.Validate(); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if req.SnapshotID != "" && !ValidSnapshotID(req.SnapshotID) {
		return fmt.Errorf("%w: invalid snapshot id", ErrInvalid)
	}
	if !s.checking.CompareAndSwap(false, true) {
		return ErrBusy
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Hour)
	j := s.begin(sv.UUID(), backupID, opCheck, "checking", cancel)
	if j == nil {
		cancel()
		s.checking.Store(false)
		return ErrBusy
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer s.checking.Store(false)
		defer s.endIf(sv.UUID(), j)
		defer cancel()
		start := time.Now()
		res, err := s.runResticCheck(ctx, sv, req)
		res.DurationMS = time.Since(start).Milliseconds()
		switch {
		case j.isCancelled():
			res.Successful, res.Cancelled, res.Error = false, true, "interrupted by a backup or restore of this server"
			s.Log.Info("restic check interrupted", "uuid", sv.UUID(), "backup", backupID)
		case err != nil:
			res.Successful, res.Error = false, scrubRepo(err.Error(), req.ResticRepo, nil)
			s.Log.Warn("restic check failed", "uuid", sv.UUID(), "backup", backupID, "err", res.Error)
		default:
			res.Successful = true
			s.Log.Info("restic repository checked", "uuid", sv.UUID(), "backup", backupID, "percent", req.ReadDataPercent, "sample", res.SampleFile)
		}
		if vr, ok := s.Rep.(VerifyReporter); ok {
			vr.ReportVerify(backupID, res)
		}
	}()
	return nil
}

func (s *Service) runResticCheck(ctx context.Context, sv *server.Server, req ResticCheckRequest) (ResticCheckResult, error) {
	res := ResticCheckResult{Kind: "restic", SnapshotID: req.SnapshotID, ReadDataPercent: req.ReadDataPercent}
	uid, gid := s.Mgr.Owner()
	tmp, err := s.tmpDir("restic-check-" + sv.UUID() + "-")
	if err != nil {
		return res, err
	}
	defer os.RemoveAll(tmp)
	if err := os.Chown(tmp, uid, gid); err != nil {
		return res, err
	}

	// 1. restic check (eigen TMPDIR op de host: zonder --with-cache bouwt check een tijdelijke cache op).
	checkTmp := filepath.Join(tmp, "check")
	if err := mkOwned(checkTmp, uid, gid); err != nil {
		return res, err
	}
	sp, err := s.spec(ctx, sv, req.ResticRepo, checkArgs(req.ReadDataPercent), []engine.Mount{{Source: checkTmp, Target: "/check-tmp"}})
	if err != nil {
		return res, err
	}
	sp.Env = []string{"TMPDIR=/check-tmp"}
	if err := s.resticSpec(ctx, sv, sp); err != nil {
		if resticCode(err) == resticExitNoRepo {
			return res, errors.New("restic check: the repository does not exist")
		}
		return res, fmt.Errorf("restic check: %w", err)
	}
	if req.SnapshotID == "" {
		return res, nil
	}

	// 2. Proefherstel van een klein willekeurig bestand.
	rel, size, err := s.pickSample(ctx, sv, req)
	if err != nil {
		return res, err
	}
	if rel == "" {
		return res, nil // geen geschikt bestand in de snapshot (leeg, of alleen grote bestanden)
	}
	res.SampleFile = rel
	dst := filepath.Join(tmp, "restore")
	if err := mkOwned(dst, uid, gid); err != nil {
		return res, err
	}
	if err := s.restic(ctx, sv, req.ResticRepo, restoreArgs(req.SnapshotID, []string{rel}), []engine.Mount{{Source: dst, Target: resticRestore}}, nil); err != nil {
		return res, fmt.Errorf("restic restore of %s: %w", rel, err)
	}
	root, err := os.OpenRoot(filepath.Join(dst, strings.TrimPrefix(resticData, "/")))
	if err != nil {
		return res, fmt.Errorf("sample restore: %s was not restored", rel)
	}
	defer root.Close()
	info, err := root.Lstat(rel)
	switch {
	case err != nil:
		return res, fmt.Errorf("sample restore: %s was not restored", rel)
	case !info.Mode().IsRegular():
		return res, fmt.Errorf("sample restore: %s is not a regular file after the restore", rel)
	case info.Size() != size:
		return res, fmt.Errorf("sample restore: %s has %d bytes, the snapshot says %d", rel, info.Size(), size)
	}
	res.SampleBytes = size
	return res, nil
}

// resticSpec is restic() met een al gemaakte spec (extra omgeving); vergrendeld = verweesde lock, zoals restic().
func (s *Service) resticSpec(ctx context.Context, sv *server.Server, sp resticSpec) error {
	defer s.allowS3(ctx, sv, sp.Repo)()
	err := s.runRestic(ctx, sp, nil)
	if resticCode(err) == resticExitLocked {
		s.Log.Warn("restic repository locked; removing stale locks", "uuid", sv.UUID())
		if uerr := s.unlock(ctx, sv, sp.Repo); uerr == nil {
			err = s.runRestic(ctx, sp, nil)
		}
	}
	return err
}

// pickSample kiest met reservoir sampling een willekeurig gewoon bestand van 1 byte tot MaxSampleBytes uit de
// snapshot (alleen serverdata, geen dumps).
func (s *Service) pickSample(ctx context.Context, sv *server.Server, req ResticCheckRequest) (string, int64, error) {
	var pick string
	var size int64
	seen := 0
	err := s.restic(ctx, sv, req.ResticRepo, []string{"ls", "--json", "--no-lock", req.SnapshotID}, nil, func(m resticMsg) {
		if (m.StructType != "node" && m.MessageType != "node") || m.Type != "file" || m.Size < 1 || m.Size > MaxSampleBytes {
			return
		}
		if !strings.HasPrefix(m.Path, resticData+"/") {
			return
		}
		rel, err := CleanRel(strings.TrimPrefix(m.Path, resticData+"/"))
		if err != nil || rel == "." {
			return
		}
		seen++
		if rand.IntN(seen) == 0 {
			pick, size = rel, m.Size
		}
	})
	if err != nil {
		return "", 0, fmt.Errorf("restic ls: %w", err)
	}
	return pick, size, nil
}

func mkOwned(dir string, uid, gid int) error {
	if err := os.Mkdir(dir, 0o700); err != nil {
		return err
	}
	return os.Chown(dir, uid, gid)
}
