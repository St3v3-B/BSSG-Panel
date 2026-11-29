package metrics

import (
	"bufio"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// CPUSampler berekent het CPU-gebruik van de machine (0-100, alle cores samen) uit /proc/stat, als verschil met
// de vorige meting. Elke aanroep van Percent meet opnieuw als de vorige meting minstens MinGap oud is; anders
// komt de vorige uitkomst terug (de nodepoll van het panel vraagt elke paar seconden /api/system).
type CPUSampler struct {
	Path   string // standaard /proc/stat
	MinGap time.Duration

	mu         sync.Mutex
	idle, tot  uint64
	at         time.Time
	last       float64
	haveSample bool
}

// Percent geeft het gebruik sinds de vorige meting; ok=false bij de eerste meting of als /proc/stat ontbreekt.
func (c *CPUSampler) Percent() (float64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	gap := c.MinGap
	if gap == 0 {
		gap = time.Second
	}
	if !c.at.IsZero() && time.Since(c.at) < gap {
		return c.last, c.haveSample
	}
	idle, tot, err := readProcStat(c.pathOr())
	if err != nil {
		return 0, false
	}
	first := c.at.IsZero()
	di, dt := idle-c.idle, tot-c.tot
	c.idle, c.tot, c.at = idle, tot, time.Now()
	if first || dt == 0 || tot < c.tot {
		return c.last, c.haveSample
	}
	pct := 100 * float64(dt-di) / float64(dt)
	if pct < 0 {
		pct = 0
	}
	if pct > 100 {
		pct = 100
	}
	c.last, c.haveSample = pct, true
	return pct, true
}

func (c *CPUSampler) pathOr() string {
	if c.Path != "" {
		return c.Path
	}
	return "/proc/stat"
}

// readProcStat leest de regel "cpu": idle (+ iowait) en het totaal in jiffies.
func readProcStat(p string) (idle, total uint64, err error) {
	f, err := os.Open(p)
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 5 || fields[0] != "cpu" {
			continue
		}
		for i, s := range fields[1:] {
			v, _ := strconv.ParseUint(s, 10, 64)
			// guest/guest_nice (9, 10) zitten al in user/nice.
			if i >= 8 {
				break
			}
			total += v
			if i == 3 || i == 4 {
				idle += v
			}
		}
		return idle, total, nil
	}
	return 0, 0, os.ErrNotExist
}
