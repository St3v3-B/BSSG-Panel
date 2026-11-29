package mcproto

import (
	"bytes"
	"net"
	"sync/atomic"
	"testing"
	"time"
)

func TestLimiter(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	l := NewLimiter(Rate{Every: time.Minute, Burst: 2}, Rate{Every: time.Second, Burst: 3}, 2)
	l.now = func() time.Time { return now }
	if !l.Allow("a") || !l.Allow("a") || l.Allow("a") {
		t.Fatal("per sleutel: burst 2")
	}
	if !l.Allow("b") || l.Allow("b") {
		t.Fatal("globaal: burst 3 (2 van a + 1 van b)")
	}
	// Tabel vol (a, b) en geen bucket vol: nieuwe sleutel geweigerd, bestaande blijven.
	if l.Allow("c") || l.Keys() != 2 {
		t.Fatal("MaxKeys", l.Keys())
	}
	now = now.Add(30 * time.Second) // globaal weer vol, a en b een halve token
	if l.Allow("a") {
		t.Fatal("a nog niet bijgevuld")
	}
	now = now.Add(31 * time.Second)
	if !l.Allow("a") {
		t.Fatal("a na een minuut")
	}
	now = now.Add(5 * time.Minute) // alles vol: vergeten mag, c past weer
	if !l.Allow("c") || l.Keys() > 2 {
		t.Fatal("volle buckets vergeten", l.Keys())
	}
	var nl *Limiter
	if !nl.Allow("x") {
		t.Fatal("nil = geen limiet")
	}
}

func TestIPKey(t *testing.T) {
	for in, want := range map[string]string{
		"192.0.2.7:25565":                "192.0.2.7",
		"[::ffff:198.51.100.1]:1":        "198.51.100.1",
		"[2001:db8:1:2:3:4:5:6]:25565":   "2001:db8:1:2::/64",
		"[2001:db8:1:2:ffff::1%eth0]:80": "2001:db8:1:2::/64",
	} {
		a, err := net.ResolveTCPAddr("tcp", in)
		if err != nil {
			t.Fatal(err)
		}
		if got := IPKey(a); got != want {
			t.Errorf("IPKey(%s) = %s, wil %s", in, got, want)
		}
	}
}

func TestValidPlayerName(t *testing.T) {
	for n, ok := range map[string]bool{"Steve": true, "a_1": true, ".Bedrock": true, "*x": true, "": false, ".": false,
		"zeventienletters1": false, "met spatie": false, "naam\x00": false, "é": false} {
		if ValidPlayerName(n) != ok {
			t.Errorf("%q: wil %v", n, ok)
		}
	}
}

// Alleen een volledige login (protocol > 0 + Login Start met geldige naam) wekt, en dat begrensd.
func TestWakeOnlyOnRealLogin(t *testing.T) {
	var woke atomic.Int32
	wl := NewLimiter(Rate{Every: time.Hour, Burst: 2}, Rate{}, 16)
	l, err := Listen("127.0.0.1:0", &Responder{Kick: "zzz", Wake: func() { woke.Add(1) }, WakeLimit: wl, Timeout: 500 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	hs := func(proto int32, state int32) []byte {
		return pkt(0, AppendHandshake(nil, Handshake{Protocol: proto, Address: "x", Port: 1, NextState: state}))
	}
	login := pkt(0, AppendLoginStart(nil, "Speler_1", [16]byte{}))
	for _, tc := range []struct {
		name string
		pkts [][]byte
	}{
		{"kale handshake", [][]byte{hs(767, 2)}},
		{"protocol -1", [][]byte{hs(-1, 2), login}},
		{"ongeldige naam", [][]byte{hs(767, 2), pkt(0, AppendLoginStart(nil, "<script>", [16]byte{}))}},
		{"verkeerd pakket", [][]byte{hs(767, 2), pkt(5, nil)}},
	} {
		r, c := dialSend(t, l.Addr(), tc.pkts...)
		if _, err := r.ReadByte(); err == nil {
			t.Errorf("%s: antwoord", tc.name)
		}
		c.Close()
	}
	if woke.Load() != 0 {
		t.Fatal("gewekt zonder echte login", woke.Load())
	}
	for i := 0; i < 4; i++ {
		r, c := dialSend(t, l.Addr(), hs(767, 3), login)
		_, p, err := ReadPacket(r, 1<<16)
		if err != nil || !bytes.Contains(p, []byte("zzz")) {
			t.Fatal("kick", i, err)
		}
		c.Close()
	}
	if woke.Load() != 2 {
		t.Fatalf("wekken niet begrensd: %d", woke.Load())
	}
}

func TestConnRate(t *testing.T) {
	l, err := listen("127.0.0.1:0", &Responder{Timeout: time.Second}, NewLimiter(Rate{Every: time.Hour, Burst: 3}, Rate{}, 16))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	served := 0
	for i := 0; i < 6; i++ {
		_, err := PingStatus(t.Context(), l.Addr())
		if err == nil {
			served++
		}
	}
	if served != 3 {
		t.Fatalf("verbindingen per IP niet begrensd: %d", served)
	}
}
