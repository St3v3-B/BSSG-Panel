package engine

// Stats rechtstreeks uit cgroup v2 en /proc in plaats van de stats-stream van Docker.
//
// De Docker-stream (GET /containers/<id>/stats?stream=1) laat dockerd per container elke seconde alle
// cgroup-bestanden lezen, de netwerktellers via netlink in de netwerk-namespace van de container ophalen
// (dat is het duurste deel), er een groot JSON-object van maken en dat over een HTTP-verbinding sturen die de
// daemon weer decodeert. Met twintig servers zijn dat twintig open streams en twintig keer per seconde dat
// werk. Hier leest de daemon zelf drie kleine bestanden per container (cpu.stat, memory.current/stat en
// /proc/<pid>/net/dev) met dezelfde semantiek:
//
//   - cpu_pct: Δ usage_usec / Δ wandklok × 100 (100 = één core); Docker rekent Δcpu/Δsystem × online-cpu's,
//     wat hetzelfde is omdat Δsystem = Δwandklok × online-cpu's.
//   - geheugen: memory.current − inactive_file (zoals de Docker-CLI en convertStats), limiet memory.max
//     (of het RAM van de host bij "max", zoals Docker).
//   - netwerk: som van rx/tx van alle interfaces behalve lo in de netwerk-namespace van de container
//     (Docker telt de interfaces van zijn endpoints, dus ook zonder lo).
//
// Valt iets daarvan weg (cgroup v1, een daemon in een container zonder de cgroup-map van de host, een pad dat
// niet klopt), dan blijft de Docker-stream de fallback.

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// cgroupRoot en procRoot zijn te vervangen in tests.
var (
	cgroupRoot = "/sys/fs/cgroup"
	procRoot   = "/proc"
)

// cgroupStatsEvery is het interval van een sample (zoals de Docker-stream: één per seconde).
const cgroupStatsEvery = time.Second

// errCgroupGone: de container is gestopt (cgroup-map weg).
var errCgroupGone = errors.New("cgroup gone")

type cgroupReader struct {
	dir     string // cgroup-map van de container
	netDev  string // /proc/<pid>/net/dev
	hostMem int64

	lastUsage int64 // µs
	lastAt    time.Time
	buf       []byte
	files     map[string]*os.File
	clock     func() time.Time // tests; nil = time.Now
}

// cgroupPath leest het cgroup-v2-pad van pid ("0::/system.slice/docker-<id>.scope").
func cgroupPath(pid int) (string, error) {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "cgroup"))
	if err != nil {
		return "", err
	}
	for _, line := range strings.Split(string(b), "\n") {
		if p, ok := strings.CutPrefix(line, "0::"); ok && strings.HasPrefix(p, "/") {
			return p, nil
		}
	}
	return "", errors.New("no cgroup v2 entry")
}

// newCgroupReader opent de cgroup van een draaiende container (pid = de init van de container) en controleert
// dat het echt de cgroup van die container is (de id staat in het pad).
func newCgroupReader(id string, pid int) (*cgroupReader, error) {
	if pid <= 0 {
		return nil, errors.New("container not running")
	}
	if _, err := os.Stat(filepath.Join(cgroupRoot, "cgroup.controllers")); err != nil {
		return nil, errors.New("no cgroup v2")
	}
	rel, err := cgroupPath(pid)
	if err != nil {
		return nil, err
	}
	if id != "" && !strings.Contains(rel, id) {
		// Een cgroup-namespace (daemon in een container) of een onbekende indeling: niet raden.
		return nil, errors.New("cgroup path does not name the container")
	}
	r := &cgroupReader{dir: filepath.Join(cgroupRoot, filepath.Clean(rel)), netDev: filepath.Join(procRoot, strconv.Itoa(pid), "net", "dev"), hostMem: hostMemory()}
	if _, _, err := r.usage(); err != nil {
		return nil, err
	}
	if _, _, err := r.memory(); err != nil {
		return nil, err
	}
	if _, _, err := r.network(); err != nil {
		return nil, err
	}
	return r, nil
}

func hostMemory() int64 {
	b, err := os.ReadFile(filepath.Join(procRoot, "meminfo"))
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(b), "\n") {
		if rest, ok := strings.CutPrefix(line, "MemTotal:"); ok {
			f := strings.Fields(rest)
			if len(f) >= 1 {
				kb, _ := strconv.ParseInt(f[0], 10, 64)
				return kb * 1024
			}
		}
	}
	return 0
}

// read leest een heel bestand in de vaste buffer. De bestanden blijven open (pread op 0 leest cgroup- en
// seq-bestanden opnieuw), zodat een meting één systeemaanroep per bestand kost in plaats van open/read/close.
func (r *cgroupReader) read(name string) ([]byte, error) {
	if r.files == nil {
		r.files = map[string]*os.File{}
	}
	f := r.files[name]
	if f == nil {
		var err error
		if f, err = os.Open(name); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, errCgroupGone
			}
			return nil, err
		}
		r.files[name] = f
	}
	if r.buf == nil {
		r.buf = make([]byte, 16<<10)
	}
	n := 0
	var err error
	for n < len(r.buf) {
		var m int
		m, err = f.ReadAt(r.buf[n:], int64(n))
		n += m
		if err != nil || m == 0 {
			break
		}
	}
	if n == 0 {
		// Leeg of een fout: een verwijderde cgroup (ENODEV) of een beëindigd proces.
		if _, serr := os.Stat(r.dir); errors.Is(serr, os.ErrNotExist) {
			return nil, errCgroupGone
		}
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
		return nil, errors.New("empty " + filepath.Base(name))
	}
	return r.buf[:n], nil
}

func (r *cgroupReader) close() {
	for _, f := range r.files {
		f.Close()
	}
	r.files = nil
}

// field zoekt "key value" in een regelbestand (cpu.stat, memory.stat).
func field(b []byte, key string) (int64, bool) {
	for len(b) > 0 {
		line := b
		if i := bytes.IndexByte(b, '\n'); i >= 0 {
			line, b = b[:i], b[i+1:]
		} else {
			b = nil
		}
		if len(line) > len(key) && line[len(key)] == ' ' && string(line[:len(key)]) == key {
			v, err := strconv.ParseInt(string(bytes.TrimSpace(line[len(key)+1:])), 10, 64)
			return v, err == nil
		}
	}
	return 0, false
}

func (r *cgroupReader) usage() (int64, time.Time, error) {
	b, err := r.read(filepath.Join(r.dir, "cpu.stat"))
	if err != nil {
		return 0, time.Time{}, err
	}
	now := time.Now()
	if r.clock != nil {
		now = r.clock()
	}
	v, ok := field(b, "usage_usec")
	if !ok {
		return 0, now, errors.New("cpu.stat without usage_usec")
	}
	return v, now, nil
}

func (r *cgroupReader) memory() (used, limit int64, err error) {
	b, err := r.read(filepath.Join(r.dir, "memory.current"))
	if err != nil {
		return 0, 0, err
	}
	used, err = strconv.ParseInt(string(bytes.TrimSpace(b)), 10, 64)
	if err != nil {
		return 0, 0, err
	}
	b, err = r.read(filepath.Join(r.dir, "memory.stat"))
	if err != nil {
		return 0, 0, err
	}
	if v, ok := field(b, "inactive_file"); ok && v < used {
		used -= v
	}
	b, err = r.read(filepath.Join(r.dir, "memory.max"))
	if err != nil {
		return 0, 0, err
	}
	limit = r.hostMem
	if s := string(bytes.TrimSpace(b)); s != "max" {
		if v, err := strconv.ParseInt(s, 10, 64); err == nil && (limit == 0 || v < limit) {
			limit = v
		}
	}
	return used, limit, nil
}

// network telt rx/tx van alle interfaces behalve lo uit /proc/<pid>/net/dev.
func (r *cgroupReader) network() (rx, tx int64, err error) {
	b, err := r.read(r.netDev)
	if err != nil {
		return 0, 0, err
	}
	return parseNetDev(b)
}

func parseNetDev(b []byte) (rx, tx int64, err error) {
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		line := sc.Text()
		i := strings.IndexByte(line, ':')
		if i < 0 {
			continue // kopregels
		}
		name := strings.TrimSpace(line[:i])
		if name == "lo" {
			continue
		}
		f := strings.Fields(line[i+1:])
		if len(f) < 9 {
			return 0, 0, errors.New("unexpected net/dev line")
		}
		r, err1 := strconv.ParseInt(f[0], 10, 64)
		t, err2 := strconv.ParseInt(f[8], 10, 64)
		if err1 != nil || err2 != nil {
			return 0, 0, errors.New("unexpected net/dev line")
		}
		rx += r
		tx += t
	}
	return rx, tx, nil
}

// sample leest één meting; de eerste (zonder vorige CPU-stand) geeft cpu_pct 0.
func (r *cgroupReader) sample() (StatsSample, error) {
	var out StatsSample
	// Open bestanden van een verwijderde cgroup geven ENODEV, maar controleer de map ook zelf (één stat).
	if _, err := os.Stat(r.dir); errors.Is(err, os.ErrNotExist) {
		return out, errCgroupGone
	}
	u, at, err := r.usage()
	if err != nil {
		return out, err
	}
	if !r.lastAt.IsZero() {
		if dt := at.Sub(r.lastAt).Microseconds(); dt > 0 && u >= r.lastUsage {
			out.CPUPct = float64(u-r.lastUsage) / float64(dt) * 100
		}
	}
	r.lastUsage, r.lastAt = u, at
	if out.MemoryBytes, out.MemoryLimit, err = r.memory(); err != nil {
		return out, err
	}
	if out.RxBytes, out.TxBytes, err = r.network(); err != nil {
		if errors.Is(err, errCgroupGone) {
			return out, err
		}
		out.RxBytes, out.TxBytes = 0, 0 // netwerk-namespace even niet leesbaar: alleen deze keer zonder
	}
	return out, nil
}

// statsHub meet alle containers met één ticker: één wekker per seconde voor de hele node in plaats van één
// goroutine-wekker (of één HTTP-stream) per container.
type statsHub struct {
	every time.Duration
	mu    sync.Mutex
	subs  map[*statsSub]struct{}
	on    bool
}

type statsSub struct {
	mu   sync.Mutex // samplen en sluiten nooit tegelijk
	r    *cgroupReader
	fn   func(StatsSample)
	gone bool
	done chan error // de container is weg of de meting faalt
}

// watch levert samples van r aan fn tot ctx klaar is of de container stopt (zoals de Docker-stream).
func (h *statsHub) watch(ctx context.Context, r *cgroupReader, fn func(StatsSample)) error {
	if _, err := r.sample(); err != nil { // beginstand voor cpu_pct
		r.close()
		if errors.Is(err, errCgroupGone) {
			return nil
		}
		return err
	}
	sub := &statsSub{r: r, fn: fn, done: make(chan error, 1)}
	h.mu.Lock()
	if h.subs == nil {
		h.subs = map[*statsSub]struct{}{}
	}
	h.subs[sub] = struct{}{}
	if !h.on {
		h.on = true
		go h.loop()
	}
	h.mu.Unlock()
	var err error
	select {
	case <-ctx.Done():
	case err = <-sub.done:
	}
	h.mu.Lock()
	delete(h.subs, sub)
	h.mu.Unlock()
	sub.mu.Lock()
	sub.gone = true
	r.close()
	sub.mu.Unlock()
	if errors.Is(err, errCgroupGone) {
		return nil
	}
	return err
}

func (h *statsHub) loop() {
	every := h.every
	if every <= 0 {
		every = cgroupStatsEvery
	}
	t := time.NewTicker(every)
	defer t.Stop()
	var subs []*statsSub
	for range t.C {
		h.mu.Lock()
		if len(h.subs) == 0 {
			h.on = false
			h.mu.Unlock()
			return
		}
		subs = subs[:0]
		for sub := range h.subs {
			subs = append(subs, sub)
		}
		h.mu.Unlock()
		for _, sub := range subs {
			sub.mu.Lock()
			if !sub.gone {
				if st, err := sub.r.sample(); err != nil {
					sub.gone = true
					sub.done <- err
				} else {
					sub.fn(st)
				}
			}
			sub.mu.Unlock()
		}
	}
}
