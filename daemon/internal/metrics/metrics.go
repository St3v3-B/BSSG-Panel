// Package metrics houdt de tellers van de daemon bij (GET /api/metrics, Prometheus-tekstformaat) en de
// foutmeldingen die de daemon aan het panel doorgeeft (POST /api/remote/node/errors).
//
// Bewust zonder Prometheus-bibliotheek: een handvol atomaire tellers en een kleine schrijver voor het
// tekstformaat (versie 0.0.4). Labels hebben alleen vaste, kleine waardenverzamelingen (geen uuid's of hosts).
package metrics

import (
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Tellers die overal in de daemon opgehoogd worden.
var (
	// StatsTicks: ontvangen Docker-statsmetingen (alle servers samen).
	StatsTicks atomic.Uint64
	// CaddySyncOK / CaddySyncFailed: volledige Router.Sync-rondes.
	CaddySyncOK, CaddySyncFailed atomic.Uint64
	// CaddySyncLast: unix-tijd van de laatste geslaagde Sync (0 = nog niet).
	CaddySyncLast atomic.Int64
	// CaddyRouteFailed: losse SetRoute/RemoveRoute die mislukte.
	CaddyRouteFailed atomic.Uint64
	// EgressApplyOK / EgressApplyFailed: het egress-filter (opnieuw) zetten; EgressReapplied: ontbrekende sprongen hersteld.
	EgressApplyOK, EgressApplyFailed, EgressReapplied atomic.Uint64
	// UptimeProbes per uitkomst (POST /api/uptime/probe).
	UptimeProbesOK, UptimeProbesFailed atomic.Uint64
)

// CaddySync registreert de uitkomst van een Sync-ronde (en meldt een fout aan het panel).
func CaddySync(err error) {
	if err != nil {
		CaddySyncFailed.Add(1)
		Errors.Report("caddy_sync", err.Error(), "")
		return
	}
	CaddySyncOK.Add(1)
	CaddySyncLast.Store(time.Now().Unix())
}

// CaddyRoute registreert een mislukte route-wijziging.
func CaddyRoute(err error, uuid string) {
	if err == nil {
		return
	}
	CaddyRouteFailed.Add(1)
	Errors.Report("caddy_route", err.Error(), uuid)
}

// Egress registreert het (opnieuw) zetten van het egress-filter.
func Egress(err error) {
	if err != nil {
		EgressApplyFailed.Add(1)
		Errors.Report("egress", err.Error(), "")
		return
	}
	EgressApplyOK.Add(1)
}

// ---------- tekstformaat ----------

// Writer schrijft metrics in het Prometheus-tekstformaat. Elke familie (naam) krijgt één keer HELP/TYPE.
type Writer struct {
	w    io.Writer
	seen map[string]bool
	err  error
}

// NewWriter maakt een schrijver.
func NewWriter(w io.Writer) *Writer { return &Writer{w: w, seen: map[string]bool{}} }

// Err is de eerste schrijffout.
func (w *Writer) Err() error { return w.err }

func (w *Writer) printf(f string, a ...any) {
	if w.err != nil {
		return
	}
	_, w.err = fmt.Fprintf(w.w, f, a...)
}

// Labels in vaste volgorde (sleutel, waarde, sleutel, waarde, …).
type Labels []string

func (l Labels) String() string {
	if len(l) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteByte('{')
	for i := 0; i+1 < len(l); i += 2 {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(l[i])
		b.WriteString(`="`)
		b.WriteString(escape(l[i+1]))
		b.WriteByte('"')
	}
	b.WriteByte('}')
	return b.String()
}

func escape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`).Replace(s)
}

func num(v float64) string {
	switch {
	case math.IsNaN(v):
		return "NaN"
	case math.IsInf(v, 1):
		return "+Inf"
	case math.IsInf(v, -1):
		return "-Inf"
	}
	if v == math.Trunc(v) && math.Abs(v) < 1e15 {
		return strconv.FormatFloat(v, 'f', 0, 64)
	}
	return strconv.FormatFloat(v, 'g', -1, 64)
}

func (w *Writer) head(name, typ, help string) {
	if w.seen[name] {
		return
	}
	w.seen[name] = true
	w.printf("# HELP %s %s\n# TYPE %s %s\n", name, help, name, typ)
}

// Gauge schrijft één gauge-waarde.
func (w *Writer) Gauge(name, help string, v float64, l Labels) {
	w.head(name, "gauge", help)
	w.printf("%s%s %s\n", name, l, num(v))
}

// Counter schrijft één teller (naam eindigt op _total).
func (w *Writer) Counter(name, help string, v float64, l Labels) {
	w.head(name, "counter", help)
	w.printf("%s%s %s\n", name, l, num(v))
}

// ---------- fouten voor het panel ----------

// ErrorEntry is één gegroepeerde fout (zelfde soort, server en tekst) sinds de vorige doorgifte.
type ErrorEntry struct {
	Kind       string    `json:"kind"`
	Message    string    `json:"message"`
	ServerUUID string    `json:"server_uuid,omitempty"`
	Count      int       `json:"count"`
	FirstAt    time.Time `json:"first_at"`
	LastAt     time.Time `json:"last_at"`
}

// ErrorBuffer verzamelt fouten tot de volgende doorgifte (begrensd; het oudste valt eraf).
type ErrorBuffer struct {
	mu  sync.Mutex
	m   map[string]*ErrorEntry
	max int
	now func() time.Time
}

// NewErrorBuffer maakt een buffer voor maximaal max verschillende fouten.
func NewErrorBuffer(max int) *ErrorBuffer {
	return &ErrorBuffer{m: map[string]*ErrorEntry{}, max: max, now: time.Now}
}

// Errors is de buffer van deze daemon.
var Errors = NewErrorBuffer(200)

const maxMessage = 1000

// Report telt een fout. Lege soort of tekst wordt genegeerd.
func (b *ErrorBuffer) Report(kind, msg, uuid string) {
	msg = strings.TrimSpace(msg)
	if kind == "" || msg == "" {
		return
	}
	if len(msg) > maxMessage {
		msg = msg[:maxMessage]
	}
	now := b.now()
	key := kind + "\x00" + uuid + "\x00" + msg
	b.mu.Lock()
	defer b.mu.Unlock()
	if e, ok := b.m[key]; ok {
		e.Count++
		e.LastAt = now
		return
	}
	if len(b.m) >= b.max {
		b.dropOldestLocked()
	}
	b.m[key] = &ErrorEntry{Kind: kind, Message: msg, ServerUUID: uuid, Count: 1, FirstAt: now, LastAt: now}
}

func (b *ErrorBuffer) dropOldestLocked() {
	var oldest string
	var at time.Time
	for k, e := range b.m {
		if oldest == "" || e.LastAt.Before(at) {
			oldest, at = k, e.LastAt
		}
	}
	delete(b.m, oldest)
}

// Drain geeft alles terug (oudste eerst) en maakt de buffer leeg.
func (b *ErrorBuffer) Drain() []ErrorEntry {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]ErrorEntry, 0, len(b.m))
	for _, e := range b.m {
		out = append(out, *e)
	}
	b.m = map[string]*ErrorEntry{}
	sort.Slice(out, func(i, j int) bool { return out[i].FirstAt.Before(out[j].FirstAt) })
	return out
}

// Restore zet niet-doorgegeven fouten terug (bij een mislukte doorgifte), samengevoegd met nieuwe.
func (b *ErrorBuffer) Restore(entries []ErrorEntry) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, e := range entries {
		key := e.Kind + "\x00" + e.ServerUUID + "\x00" + e.Message
		if cur, ok := b.m[key]; ok {
			cur.Count += e.Count
			if e.FirstAt.Before(cur.FirstAt) {
				cur.FirstAt = e.FirstAt
			}
			continue
		}
		if len(b.m) >= b.max {
			continue
		}
		c := e
		b.m[key] = &c
	}
}

// Len is het aantal verschillende fouten in de buffer.
func (b *ErrorBuffer) Len() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.m)
}
