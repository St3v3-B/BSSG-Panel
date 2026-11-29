package metrics

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWriter(t *testing.T) {
	var b bytes.Buffer
	w := NewWriter(&b)
	w.Gauge("x_g", "help", 1.5, Labels{"a", `q"u\o`})
	w.Gauge("x_g", "help", 2, Labels{"a", "b"})
	w.Counter("x_total", "c", 3, nil)
	got := b.String()
	want := "# HELP x_g help\n# TYPE x_g gauge\nx_g{a=\"q\\\"u\\\\o\"} 1.5\nx_g{a=\"b\"} 2\n# HELP x_total c\n# TYPE x_total counter\nx_total 3\n"
	if got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}
}

func TestErrorBuffer(t *testing.T) {
	b := NewErrorBuffer(2)
	now := time.Unix(1000, 0)
	b.now = func() time.Time { return now }
	b.Report("caddy_sync", "boom", "")
	now = now.Add(time.Second)
	b.Report("caddy_sync", "boom", "")
	b.Report("", "leeg", "")
	b.Report("egress", "  ", "")
	if b.Len() != 1 {
		t.Fatalf("len %d", b.Len())
	}
	now = now.Add(time.Second)
	b.Report("egress", "iptables", "")
	now = now.Add(time.Second)
	b.Report("caddy_route", strings.Repeat("x", 3000), "u1") // vol: de oudste (caddy_sync, laatst om +1s) valt eraf
	got := b.Drain()
	if len(got) != 2 || got[0].Kind != "egress" || got[1].Kind != "caddy_route" || len(got[1].Message) != 1000 {
		t.Fatalf("%+v", got)
	}
	if b.Len() != 0 {
		t.Fatal("niet leeg na Drain")
	}
	b.Report("egress", "iptables", "")
	b.Restore(got)
	again := b.Drain()
	if len(again) != 2 {
		t.Fatalf("restore: %+v", again)
	}
	for _, e := range again {
		if e.Kind == "egress" && e.Count != 2 {
			t.Fatalf("samengevoegd: %+v", e)
		}
	}
}

func TestCaddySyncAndEgress(t *testing.T) {
	Errors.Drain()
	ok := CaddySyncOK.Load()
	CaddySync(nil)
	CaddySync(errors.New("caddy down"))
	Egress(errors.New("iptables missing"))
	CaddyRoute(nil, "")
	if CaddySyncOK.Load() != ok+1 || CaddySyncLast.Load() == 0 {
		t.Fatal("sync-teller")
	}
	if n := len(Errors.Drain()); n != 2 {
		t.Fatalf("fouten: %d", n)
	}
}

func TestCPUSampler(t *testing.T) {
	p := filepath.Join(t.TempDir(), "stat")
	write := func(s string) {
		if err := os.WriteFile(p, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 2 3 4\n")
	c := &CPUSampler{Path: p, MinGap: time.Nanosecond}
	if _, ok := c.Percent(); ok {
		t.Fatal("eerste meting heeft geen verschil")
	}
	// +100 user, +100 idle → 50%.
	write("cpu  200 0 100 900 0 0 0 0 0 0\n")
	time.Sleep(time.Millisecond)
	if v, ok := c.Percent(); !ok || v != 50 {
		t.Fatalf("%v %v", v, ok)
	}
	c2 := &CPUSampler{Path: filepath.Join(t.TempDir(), "nope")}
	if _, ok := c2.Percent(); ok {
		t.Fatal("zonder bestand")
	}
}
