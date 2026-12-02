package engine

import (
	"context"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const netDev = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 4590640   41502    0    0    0     0          0         0  4590640   41502    0    0    0     0       0          0
  eth0: 1000 10    0    0    0     0          0         0 2000    20    0    0    0     0       0          0
  eth1: 5 1    0    0    0     0          0         0 7    1    0    0    0     0       0          0
`

func TestParseNetDev(t *testing.T) {
	rx, tx, err := parseNetDev([]byte(netDev))
	if err != nil || rx != 1005 || tx != 2007 {
		t.Fatalf("rx %d tx %d err %v", rx, tx, err)
	}
	if _, _, err := parseNetDev([]byte("eth0: 1 2\n")); err == nil {
		t.Fatal("korte regel geaccepteerd")
	}
	if v, ok := field([]byte("anon 5\ninactive_file 123\nactive_file 9\n"), "inactive_file"); !ok || v != 123 {
		t.Fatal(v, ok)
	}
	if _, ok := field([]byte("inactive_file_x 1\n"), "inactive_file"); ok {
		t.Fatal("prefix geaccepteerd")
	}
}

// Nep-cgroup en -proc: dezelfde berekening als convertStats.
func TestCgroupReaderFake(t *testing.T) {
	root, proc := t.TempDir(), t.TempDir()
	oc, op := cgroupRoot, procRoot
	cgroupRoot, procRoot = root, proc
	t.Cleanup(func() { cgroupRoot, procRoot = oc, op })
	id := "b439621cdef1006dec2c896c923157ad0fdd55b06e501fc351b2ca5754ddcf2a"
	dir := filepath.Join(root, "system.slice", "docker-"+id+".scope")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	w := func(p, s string) { must(os.MkdirAll(filepath.Dir(p), 0o755)); must(os.WriteFile(p, []byte(s), 0o644)) }
	w(filepath.Join(root, "cgroup.controllers"), "cpu memory")
	w(filepath.Join(proc, "meminfo"), "MemTotal:       8000000 kB\n")
	w(filepath.Join(proc, "42", "cgroup"), "0::/system.slice/docker-"+id+".scope\n")
	w(filepath.Join(proc, "42", "net", "dev"), netDev)
	w(filepath.Join(dir, "cpu.stat"), "usage_usec 1000000\nuser_usec 1\n")
	w(filepath.Join(dir, "memory.current"), "300000000\n")
	w(filepath.Join(dir, "memory.stat"), "anon 1\ninactive_file 100000000\n")
	w(filepath.Join(dir, "memory.max"), "max\n")

	if _, err := newCgroupReader("other", 42); err == nil {
		t.Fatal("cgroup van een andere container geaccepteerd")
	}
	r, err := newCgroupReader(id, 42)
	if err != nil {
		t.Fatal(err)
	}
	s, err := r.sample()
	if err != nil || s.CPUPct != 0 || s.MemoryBytes != 200000000 || s.MemoryLimit != 8000000*1024 || s.RxBytes != 1005 || s.TxBytes != 2007 {
		t.Fatalf("eerste sample: %+v %v", s, err)
	}
	// 0,5 s CPU in 1 s wandklok = 50 % (vaste klok: geen last van een drukke machine).
	at := r.lastAt.Add(time.Second)
	r.clock = func() time.Time { return at }
	w(filepath.Join(dir, "cpu.stat"), "usage_usec 1500000\n")
	w(filepath.Join(dir, "memory.max"), "268435456\n")
	s, err = r.sample()
	if err != nil || math.Abs(s.CPUPct-50) > 0.01 || s.MemoryLimit != 268435456 {
		t.Fatalf("tweede sample: %+v %v", s, err)
	}
	// Via de hub: samples komen binnen; container weg → watch stopt zonder fout.
	h := &statsHub{every: 20 * time.Millisecond}
	got := make(chan StatsSample, 100)
	errc := make(chan error, 1)
	go func() { errc <- h.watch(context.Background(), r, func(s StatsSample) { got <- s }) }()
	select {
	case s := <-got:
		if s.MemoryLimit != 268435456 {
			t.Fatalf("hub-sample: %+v", s)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("geen sample van de hub")
	}
	must(os.RemoveAll(dir))
	select {
	case err := <-errc:
		if err != nil {
			t.Fatalf("watch na verwijderen: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("watch stopt niet na verwijderen")
	}
	// Annuleren: watch stopt, de hub-goroutine daarna ook.
	r2, err := newCgroupReader(id, 42)
	if err == nil {
		t.Fatal("verwijderde cgroup geopend")
	}
	_ = r2
}

func dockerOrSkip(t *testing.T) *Docker {
	t.Helper()
	if os.Getenv("PANEL_SKIP_DOCKER_TESTS") == "1" {
		t.Skip("PANEL_SKIP_DOCKER_TESTS=1")
	}
	d, err := NewDocker()
	if err != nil {
		t.Skip("geen Docker:", err)
	}
	if _, err := d.Version(context.Background()); err != nil {
		t.Skip("geen Docker:", err)
	}
	if err := d.EnsureImage(context.Background(), "alpine:3.20", nil); err != nil {
		t.Skip("geen alpine:", err)
	}
	return d
}

func runTestContainers(t *testing.T, n int, script string) []string {
	t.Helper()
	inst := fmt.Sprintf("performance-%d-%d", os.Getpid(), time.Now().UnixNano()%1e6)
	t.Cleanup(func() {
		out, _ := exec.Command("docker", "ps", "-aq", "--filter", "label=panel.test=true", "--filter", "label=panel.instance="+inst).Output()
		if ids := strings.Fields(string(out)); len(ids) > 0 {
			_ = exec.Command("docker", append([]string{"rm", "-f", "-v"}, ids...)...).Run()
		}
	})
	var ids []string
	for i := 0; i < n; i++ {
		out, err := exec.Command("docker", "run", "-d", "--quiet", "--label", "panel.test=true", "--label", "panel.instance="+inst,
			"--memory", "64m", "--cpus", "0.5", "alpine:3.20", "sh", "-c", script).CombinedOutput()
		if err != nil {
			t.Fatalf("docker run: %v\n%s", err, out)
		}
		ids = append(ids, strings.TrimSpace(string(out)))
	}
	return ids
}

// Echte container: cgroup-samples en de Docker-stream geven (binnen meetruis) hetzelfde.
func TestCgroupStatsMatchDocker(t *testing.T) {
	d := dockerOrSkip(t)
	ctx := context.Background()
	// Half een core bezig (quota 0,5), wat geheugen en wat netwerkverkeer is er niet (geen netwerk nodig).
	id := runTestContainers(t, 1, "head -c 20000000 /dev/zero > /tmp/x; while :; do :; done")[0]
	if _, err := d.cgroupStats(ctx, id); err != nil {
		t.Skip("geen cgroup v2 leesbaar:", err)
	}
	collect := func(stream bool) []StatsSample {
		var out []StatsSample
		cctx, cancel := context.WithTimeout(ctx, 4500*time.Millisecond)
		defer cancel()
		dd := &Docker{cli: d.cli, StreamStats: stream, hub: &statsHub{}}
		_ = dd.Stats(cctx, id, func(s StatsSample) { out = append(out, s) })
		return out
	}
	time.Sleep(time.Second)
	cg := collect(false)
	st := collect(true)
	if len(cg) < 3 || len(st) < 3 {
		t.Fatalf("te weinig samples: cgroup %d, stream %d", len(cg), len(st))
	}
	last := func(s []StatsSample) StatsSample { return s[len(s)-1] }
	a, b := last(cg), last(st)
	t.Logf("cgroup %+v\nstream %+v", a, b)
	if math.Abs(a.CPUPct-b.CPUPct) > 10 || a.CPUPct < 35 || a.CPUPct > 65 {
		t.Errorf("cpu: cgroup %.1f, stream %.1f", a.CPUPct, b.CPUPct)
	}
	if a.MemoryLimit != b.MemoryLimit {
		t.Errorf("limiet: %d vs %d", a.MemoryLimit, b.MemoryLimit)
	}
	if diff := math.Abs(float64(a.MemoryBytes - b.MemoryBytes)); diff > 4<<20 {
		t.Errorf("geheugen: %d vs %d", a.MemoryBytes, b.MemoryBytes)
	}
	if a.RxBytes != b.RxBytes && math.Abs(float64(a.RxBytes-b.RxBytes)) > 4096 {
		t.Errorf("rx: %d vs %d", a.RxBytes, b.RxBytes)
	}
}

func procCPU(pid int) time.Duration {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0
	}
	s := string(b)
	f := strings.Fields(s[strings.LastIndexByte(s, ')')+2:])
	u, _ := strconv.ParseInt(f[11], 10, 64)
	k, _ := strconv.ParseInt(f[12], 10, 64)
	return time.Duration(u+k) * time.Second / 100 // USER_HZ = 100
}

func selfCPU() time.Duration {
	var ru syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

// Meting (alleen met PANEL_STATS_BENCH=1): CPU van dit proces en van dockerd met 20 containers, zonder stats,
// met de Docker-stream en met cgroup-lezen, in afwisselende rondes (dockerd wordt door andere processen gedeeld:
// de mediaan over de rondes filtert dat ruis grotendeels weg).
func TestStatsBench(t *testing.T) {
	if os.Getenv("PANEL_STATS_BENCH") != "1" {
		t.Skip("PANEL_STATS_BENCH=1 voor de meting")
	}
	d := dockerOrSkip(t)
	n, secs, rounds := 20, 15, 6
	if v, _ := strconv.Atoi(os.Getenv("PANEL_STATS_BENCH_SECS")); v > 0 {
		secs = v
	}
	ids := runTestContainers(t, n, "sleep 3600")
	// Docker-kant: dockerd, containerd en de shims van onze containers (die lezen de cgroups voor de stream).
	pidOf := func(name string) int {
		out, _ := exec.Command("pidof", name).Output()
		p, _ := strconv.Atoi(strings.Fields(string(out) + " 0")[0])
		return p
	}
	dockerPids := []int{pidOf("dockerd"), pidOf("containerd")}
	for _, id := range ids {
		out, _ := exec.Command("docker", "inspect", "-f", "{{.State.Pid}}", id).Output()
		b, _ := os.ReadFile("/proc/" + strings.TrimSpace(string(out)) + "/stat")
		if f := strings.Fields(string(b[strings.LastIndexByte(string(b), ')')+2:])); len(f) > 1 {
			if pp, _ := strconv.Atoi(f[1]); pp > 1 {
				dockerPids = append(dockerPids, pp)
			}
		}
	}
	dockerCPU := func() time.Duration {
		var sum time.Duration
		for _, p := range dockerPids {
			sum += procCPU(p)
		}
		return sum
	}
	t.Logf("docker-processen gemeten: %d (dockerd, containerd, %d shims)", len(dockerPids), len(dockerPids)-2)
	window := time.Duration(secs) * time.Second
	measure := func(mode string) (self, dockerd time.Duration, samples int) {
		ctx, cancel := context.WithTimeout(context.Background(), window)
		defer cancel()
		s0, d0 := selfCPU(), dockerCPU()
		if mode == "none" {
			<-ctx.Done()
			return selfCPU() - s0, dockerCPU() - d0, 0
		}
		dd := &Docker{cli: d.cli, StreamStats: mode == "stream", hub: &statsHub{}}
		var mu sync.Mutex
		var wg sync.WaitGroup
		for _, id := range ids {
			wg.Add(1)
			go func() {
				defer wg.Done()
				_ = dd.Stats(ctx, id, func(StatsSample) { mu.Lock(); samples++; mu.Unlock() })
			}()
		}
		wg.Wait()
		return selfCPU() - s0, dockerCPU() - d0, samples
	}
	time.Sleep(2 * time.Second)
	modes := []string{"none", "stream", "cgroup"}
	res := map[string][][2]float64{}
	cnt := map[string]int{}
	pct := func(x time.Duration) float64 { return float64(x) / float64(window) * 100 }
	for r := 0; r < rounds; r++ {
		for i := range modes {
			m := modes[(i+r)%len(modes)]
			s, dk, c := measure(m)
			res[m] = append(res[m], [2]float64{pct(s), pct(dk)})
			cnt[m] += c
		}
	}
	median := func(xs [][2]float64, k int) float64 {
		v := make([]float64, len(xs))
		for i, x := range xs {
			v[i] = x[k]
		}
		sort.Float64s(v)
		return (v[(len(v)-1)/2] + v[len(v)/2]) / 2
	}
	t.Logf("%d containers, %d rondes van %d s per modus (mediaan, %% van één core)", n, rounds, secs)
	base := median(res["none"], 1)
	for _, m := range modes {
		t.Logf("%-6s daemon %.2f%%  docker %.2f%% (boven basislijn %.2f%%)  samples %d  rondes docker %v", m, median(res[m], 0), median(res[m], 1), median(res[m], 1)-base, cnt[m], res[m])
	}
}

// BenchmarkCgroupSample: kosten van één meting op een echte container (go test -bench CgroupSample).
func BenchmarkCgroupSample(b *testing.B) {
	out, err := exec.Command("docker", "ps", "-q", "--no-trunc").Output()
	if err != nil || len(strings.Fields(string(out))) == 0 {
		b.Skip("geen draaiende container")
	}
	d, err := NewDocker()
	if err != nil {
		b.Skip(err)
	}
	r, err := d.cgroupStats(context.Background(), strings.Fields(string(out))[0])
	if err != nil {
		b.Skip(err)
	}
	defer r.close()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := r.sample(); err != nil {
			b.Fatal(err)
		}
	}
}
