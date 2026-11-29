package mail

// Achtergrondtaken van de mailmodule (import, backup, herstel). Het panel start ze met een eigen id en vraagt de
// voortgang op (polling); de staat leeft alleen in het geheugen. Na een herstart van de daemon is een taak onbekend
// (404) en zet het panel hem op mislukt; opnieuw starten is veilig (import: incrementeel; backup: nieuw object).

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"panel/daemon/internal/backup"
)

// ErrBusy: deze taak loopt al (409 busy).
var ErrBusy = errors.New("job is already running")

// Soorten taken.
const (
	JobImport  = "import"
	JobBackup  = "backup"
	JobRestore = "restore"
	// JobVerify (verify.go): hersteltest van een mailbox-object.
)

// JobItem is het resultaat per mailbox (backup).
type JobItem struct {
	Address string `json:"address"`
	Status  string `json:"status"`
	SHA256  string `json:"sha256,omitempty"`
	MD5     string `json:"md5,omitempty"`
	Size    int64  `json:"size,omitempty"`
	Error   string `json:"error,omitempty"`
}

// ImportProgress zijn de tellers uit de imapsync-uitvoer.
type ImportProgress struct {
	MessagesTotal       int   `json:"messages_total,omitempty"`
	MessagesTransferred int   `json:"messages_transferred"`
	MessagesSkipped     int   `json:"messages_skipped"`
	BytesTransferred    int64 `json:"bytes_transferred"`
	FoldersTotal        int   `json:"folders_total,omitempty"`
	FoldersDone         int   `json:"folders_done"`
}

// JobStatus is het MailJobStatus-schema.
type JobStatus struct {
	ID               int             `json:"id"`
	Kind             string          `json:"kind"`
	State            string          `json:"state"`
	Error            string          `json:"error,omitempty"`
	StartedAt        time.Time       `json:"started_at"`
	FinishedAt       *time.Time      `json:"finished_at,omitempty"`
	Items            []JobItem       `json:"items,omitempty"`
	Progress         *ImportProgress `json:"progress,omitempty"`
	Log              string          `json:"log,omitempty"`
	EgressRestricted bool            `json:"egress_restricted,omitempty"`
	// Verify: resultaat van een hersteltest (JobVerify), gezet als de test klaar is.
	Verify *backup.MaildirResult `json:"verify,omitempty"`
}

type job struct {
	mu     sync.Mutex
	st     JobStatus
	cancel context.CancelFunc
	log    *ringLog
}

func (j *job) update(fn func(st *JobStatus)) {
	j.mu.Lock()
	defer j.mu.Unlock()
	fn(&j.st)
}

func (j *job) snapshot() JobStatus {
	j.mu.Lock()
	defer j.mu.Unlock()
	st := j.st
	st.Items = append([]JobItem(nil), j.st.Items...)
	if j.st.Progress != nil {
		p := *j.st.Progress
		st.Progress = &p
	}
	if j.st.Verify != nil {
		v := *j.st.Verify
		st.Verify = &v
	}
	if j.log != nil {
		st.Log = j.log.String()
	}
	return st
}

type jobKey struct {
	kind string
	id   int
}

type jobs struct {
	mu sync.Mutex
	m  map[jobKey]*job
	wg sync.WaitGroup
}

// maxFinishedJobs: zoveel afgelopen taken blijven bewaard tot het panel ze vergeet (DELETE).
const maxFinishedJobs = 500

// start begint fn op de achtergrond (hoogstens maxDur). ErrBusy als dezelfde taak nog loopt; een afgelopen taak met
// hetzelfde id wordt vervangen.
func (s *Service) startJob(kind string, id int, maxDur time.Duration, fn func(ctx context.Context, j *job) error) error {
	if id <= 0 {
		return fmt.Errorf("%w: id", ErrInvalid)
	}
	js := &s.jobs
	js.mu.Lock()
	if js.m == nil {
		js.m = map[jobKey]*job{}
	}
	k := jobKey{kind, id}
	if old, ok := js.m[k]; ok && old.snapshot().State == "running" {
		js.mu.Unlock()
		return ErrBusy
	}
	if len(js.m) >= maxFinishedJobs {
		for kk, jj := range js.m {
			if jj.snapshot().State != "running" {
				delete(js.m, kk)
				break
			}
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), maxDur)
	j := &job{st: JobStatus{ID: id, Kind: kind, State: "running", StartedAt: time.Now().UTC()}, cancel: cancel}
	js.m[k] = j
	js.mu.Unlock()
	js.wg.Add(1)
	go func() {
		defer js.wg.Done()
		defer cancel()
		err := fn(ctx, j)
		now := time.Now().UTC()
		j.update(func(st *JobStatus) {
			st.FinishedAt = &now
			switch {
			case st.State == "cancelled":
			case err != nil && errors.Is(ctx.Err(), context.Canceled):
				st.State = "cancelled"
			case err != nil:
				st.State, st.Error = "failed", trim(err.Error())
			default:
				st.State = "completed"
			}
		})
		if err != nil {
			s.log.Warn("mail job failed", "kind", kind, "id", id, "err", err)
		}
	}()
	return nil
}

// Job geeft de status van een taak (ok=false: onbekend).
func (s *Service) Job(kind string, id int) (JobStatus, bool) {
	s.jobs.mu.Lock()
	j, ok := s.jobs.m[jobKey{kind, id}]
	s.jobs.mu.Unlock()
	if !ok {
		return JobStatus{}, false
	}
	return j.snapshot(), true
}

// CancelJob annuleert een lopende taak of vergeet een afgelopen taak (ok=false: onbekend). Een herstel kan alleen
// vóór het omwisselen geannuleerd worden; daarna loopt het af.
func (s *Service) CancelJob(kind string, id int) bool {
	s.jobs.mu.Lock()
	defer s.jobs.mu.Unlock()
	j, ok := s.jobs.m[jobKey{kind, id}]
	if !ok {
		return false
	}
	if j.snapshot().State == "running" {
		j.update(func(st *JobStatus) { st.State = "cancelled" })
		j.cancel()
		return true
	}
	delete(s.jobs.m, jobKey{kind, id})
	return true
}

// WaitJobs wacht tot alle taken klaar zijn (tests).
func (s *Service) WaitJobs() { s.jobs.wg.Wait() }

// ringLog bewaart de laatste max bytes uitvoer, per regel.
type ringLog struct {
	mu    sync.Mutex
	lines []string
	size  int
	max   int
}

func newRingLog(max int) *ringLog { return &ringLog{max: max} }

func (r *ringLog) add(line string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(line) > 2000 {
		line = line[:2000]
	}
	r.lines = append(r.lines, line)
	r.size += len(line) + 1
	for r.size > r.max && len(r.lines) > 1 {
		r.size -= len(r.lines[0]) + 1
		r.lines = r.lines[1:]
	}
}

func (r *ringLog) String() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, l := range r.lines {
		n += len(l) + 1
	}
	b := make([]byte, 0, n)
	for _, l := range r.lines {
		b = append(b, l...)
		b = append(b, '\n')
	}
	return string(b)
}
