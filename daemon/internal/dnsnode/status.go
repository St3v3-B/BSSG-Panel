package dnsnode

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

// ZoneLine is één regel van `knotc zone-status`, bv.
//
//	[example.test.] role: slave | serial: 7 | catalog: catalog.invalid. | refresh: +2h59m56s | expiration: +6D23h59m56s
type ZoneLine struct {
	Name    string
	Role    string
	Serial  *int64 // nil = "none" (nog niet geladen)
	Catalog string // bij een member: de catalog zone; bij de catalog zelf: "interpret"
	// Refresh en Expiration: resterende tijd (negatief = verstreken); nil als Knot niets meldt.
	Refresh    *time.Duration
	Expiration *time.Duration
	Raw        map[string]string
}

var reZoneLine = regexp.MustCompile(`^\[([^\]]+)\]\s*(.*)$`)

// ParseZoneStatus leest de uitvoer van `knotc zone-status` (zonder filters).
func ParseZoneStatus(out string) []ZoneLine {
	var zs []ZoneLine
	for _, line := range strings.Split(out, "\n") {
		m := reZoneLine.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		z := ZoneLine{Name: strings.ToLower(m[1]), Raw: map[string]string{}}
		for _, part := range strings.Split(m[2], "|") {
			k, v, ok := strings.Cut(part, ":")
			if !ok {
				continue
			}
			k, v = strings.TrimSpace(k), strings.TrimSpace(v)
			z.Raw[k] = v
			switch k {
			case "role":
				z.Role = v
			case "serial":
				if n, err := strconv.ParseInt(v, 10, 64); err == nil {
					z.Serial = &n
				}
			case "catalog":
				z.Catalog = v
			case "refresh":
				z.Refresh = parseSpan(v)
			case "expiration":
				z.Expiration = parseSpan(v)
			}
		}
		zs = append(zs, z)
	}
	return zs
}

var reSpanPart = regexp.MustCompile(`(\d+)([YMDhms])`)

// parseSpan leest een tijdsduur van knotc ("+6D23h59m56s", "-12s"); nil voor "not scheduled", "pending", e.d.
func parseSpan(s string) *time.Duration {
	if s == "" || (s[0] != '+' && s[0] != '-') {
		return nil
	}
	neg := s[0] == '-'
	parts := reSpanPart.FindAllStringSubmatch(s[1:], -1)
	if len(parts) == 0 {
		return nil
	}
	var d time.Duration
	for _, p := range parts {
		n, _ := strconv.ParseInt(p[1], 10, 64)
		u := map[string]time.Duration{"Y": 365 * 24 * time.Hour, "M": 30 * 24 * time.Hour, "D": 24 * time.Hour, "h": time.Hour, "m": time.Minute, "s": time.Second}[p[2]]
		d += time.Duration(n) * u
	}
	if neg {
		d = -d
	}
	return &d
}

// SOA zijn de timers van een zone (uit `knotc zone-read <zone> @ SOA`).
type SOA struct {
	Serial  int64
	Refresh time.Duration
	Retry   time.Duration
	Expire  time.Duration
}

// ParseSOA leest `[example.test.] example.test. 3600 SOA ns1. host. 7 10800 3600 604800 3600`.
func ParseSOA(out string) (SOA, bool) {
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		for i, w := range f {
			if w != "SOA" || len(f) < i+8 {
				continue
			}
			n := make([]int64, 5)
			ok := true
			for j := 0; j < 5; j++ {
				v, err := strconv.ParseInt(f[i+3+j], 10, 64)
				if err != nil {
					ok = false
					break
				}
				n[j] = v
			}
			if ok {
				return SOA{Serial: n[0], Refresh: time.Duration(n[1]) * time.Second, Retry: time.Duration(n[2]) * time.Second, Expire: time.Duration(n[3]) * time.Second}, true
			}
		}
	}
	return SOA{}, false
}

// ErrorLines haalt de laatste fout- en waarschuwingsregels uit de log van Knot (max n, nieuwste laatst).
func ErrorLines(log string, n int) []string {
	var out []string
	for _, l := range strings.Split(log, "\n") {
		l = strings.TrimSpace(l)
		if strings.Contains(l, " error: ") || strings.Contains(l, " warning: ") || strings.Contains(l, " critical: ") {
			if len(l) > 300 {
				l = l[:300]
			}
			out = append(out, l)
		}
	}
	if len(out) > n {
		out = out[len(out)-n:]
	}
	return out
}
