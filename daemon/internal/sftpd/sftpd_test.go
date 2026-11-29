package sftpd

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"panel/daemon/internal/engine"
	"panel/daemon/internal/panel"
	"panel/daemon/internal/server"
	"panel/daemon/internal/spec"
)

const (
	testUUID  = "0b7c2d1e-2222-3333-4444-555555555555"
	testShort = "0b7c2d1e"
	goodUser  = "speler." + testShort
	goodPass  = "goed-wachtwoord"
)

type nopRep struct{}

func (nopRep) ReportStatus(string, string)        {}
func (nopRep) ReportInstall(string, bool, string) {}
func (nopRep) ReportEvent(string, panel.Event)    {}

// fakeAuth kent één gebruiker; een bekende gebruiker met fout wachtwoord kost wrongDelay
// (zoals Argon2 bij het panel), een onbekende gebruiker niets.
type fakeAuth struct {
	mu         sync.Mutex
	calls      []string // "user@ip"
	wrongDelay time.Duration
}

func (f *fakeAuth) SFTPAuth(_ context.Context, user, pw, ip string) (*panel.SFTPAuth, error) {
	f.mu.Lock()
	f.calls = append(f.calls, user+"@"+ip)
	f.mu.Unlock()
	if strings.ToLower(user) != goodUser {
		return nil, &panel.StatusError{Code: 403}
	}
	if pw != goodPass {
		time.Sleep(f.wrongDelay)
		return nil, &panel.StatusError{Code: 403}
	}
	return &panel.SFTPAuth{ServerUUID: testUUID, UserID: "1", Permissions: []string{"files.read", "files.write"}}, nil
}

func (f *fakeAuth) n() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func newTestServer(t *testing.T, cfg Config, auth *fakeAuth) *Server {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	m := server.NewManager(server.Config{DataDir: t.TempDir(), Instance: fmt.Sprintf("sftp-hardening-%d", os.Getpid()), UID: os.Getuid(), GID: os.Getgid()},
		engine.NewFake(), nopRep{}, log)
	t.Cleanup(m.Close)
	port := 8080
	sp := spec.ServerSpec{UUID: testUUID, Type: "web", Image: "nginx:test", Startup: "nginx", Stop: spec.Stop{Type: "signal", Value: "SIGTERM"},
		Limits: spec.Limits{MemoryMB: 128, CPUPct: 100, DiskMB: 1024}, HTTPPort: &port, SkipInstall: true}
	if _, _, err := m.Create(sp); err != nil {
		t.Fatal(err)
	}
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	key, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{Auth: auth, Servers: m, Log: log, Config: cfg}
	if err := s.Start("127.0.0.1:0", key); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

// rawDial opent een TCP-verbinding vanaf srcIP (127.0.0.x; heel 127/8 is loopback op Linux).
func rawDial(t *testing.T, s *Server, srcIP string) net.Conn {
	t.Helper()
	d := net.Dialer{Timeout: 2 * time.Second, LocalAddr: &net.TCPAddr{IP: net.ParseIP(srcIP)}}
	c, err := d.Dial("tcp", s.Addr())
	if err != nil {
		t.Skipf("kan niet verbinden vanaf %s: %v", srcIP, err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

// login probeert in te loggen vanaf srcIP; geeft de fout (nil = gelukt) en de duur.
func login(t *testing.T, s *Server, srcIP, user, pw string) (error, time.Duration) {
	t.Helper()
	c := rawDial(t, s, srcIP)
	start := time.Now()
	sc, chans, reqs, err := ssh.NewClientConn(c, s.Addr(), &ssh.ClientConfig{User: user, Auth: []ssh.AuthMethod{ssh.Password(pw)},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: 5 * time.Second})
	d := time.Since(start)
	if err != nil {
		return err, d
	}
	cl := ssh.NewClient(sc, chans, reqs)
	defer cl.Close()
	f, err := sftp.NewClient(cl)
	if err != nil {
		return err, d
	}
	f.Close()
	return nil, d
}

// banner leest de SSH-versieregel (de server stuurt die direct) of geeft een fout als de
// server de verbinding gesloten heeft.
func banner(c net.Conn) (string, error) {
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	return bufio.NewReader(c).ReadString('\n')
}

// closed: de server sluit de verbinding (EOF/reset) binnen within.
func closed(c net.Conn, within time.Duration) bool {
	_ = c.SetReadDeadline(time.Now().Add(within))
	buf := make([]byte, 256)
	for {
		_, err := c.Read(buf)
		if err == nil {
			continue
		}
		var ne net.Error
		return !(errors.As(err, &ne) && ne.Timeout())
	}
}

func waitFor(t *testing.T, what string, d time.Duration, ok func() bool) {
	t.Helper()
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timeout:", what)
}

func TestLoginWorks(t *testing.T) {
	auth := &fakeAuth{}
	s := newTestServer(t, Config{FailDelay: 10 * time.Millisecond}, auth)
	if err, _ := login(t, s, "127.0.0.1", goodUser, goodPass); err != nil {
		t.Fatal(err)
	}
	if auth.calls[0] != goodUser+"@127.0.0.1" {
		t.Fatal(auth.calls)
	}
}

func TestSameErrorAndDelay(t *testing.T) {
	const delay = 250 * time.Millisecond
	auth := &fakeAuth{wrongDelay: 60 * time.Millisecond}
	s := newTestServer(t, Config{FailDelay: delay}, auth)
	cases := []struct{ name, user, pw string }{
		{"onbekende gebruiker", "niemand." + testShort, goodPass},
		{"fout wachtwoord", goodUser, "fout"},
		{"ongeldige naam", "zonderpunt", goodPass},
	}
	var msgs []string
	var durs []time.Duration
	for _, c := range cases {
		err, d := login(t, s, "127.0.0.1", c.user, c.pw)
		if err == nil {
			t.Fatal(c.name, "geaccepteerd")
		}
		msgs = append(msgs, err.Error())
		durs = append(durs, d)
		if d < delay {
			t.Fatalf("%s: %v korter dan FailDelay", c.name, d)
		}
	}
	for i := range cases {
		if msgs[i] != msgs[0] {
			t.Fatalf("andere foutmelding voor %s: %q vs %q", cases[i].name, msgs[i], msgs[0])
		}
		if diff := durs[i] - durs[0]; diff > 80*time.Millisecond || diff < -80*time.Millisecond {
			t.Fatalf("duur verschilt te veel: %v", durs)
		}
	}
}

func TestPreAuthLimitPerIP(t *testing.T) {
	s := newTestServer(t, Config{MaxPreAuth: 10, MaxPreAuthPerIP: 2}, &fakeAuth{})
	a := rawDial(t, s, "127.0.0.1")
	b := rawDial(t, s, "127.0.0.1")
	for _, c := range []net.Conn{a, b} {
		if l, err := banner(c); err != nil || !strings.HasPrefix(l, "SSH-2.0-panel-sftp") {
			t.Fatal(l, err)
		}
	}
	if !closed(rawDial(t, s, "127.0.0.1"), 2*time.Second) {
		t.Fatal("derde verbinding van hetzelfde IP niet gesloten")
	}
	// Een ander IP heeft er geen last van.
	if l, err := banner(rawDial(t, s, "127.0.0.2")); err != nil || !strings.HasPrefix(l, "SSH-2.0-") {
		t.Fatal("ander IP geweigerd", l, err)
	}
	// Een slot komt vrij als een verbinding sluit.
	a.Close()
	waitFor(t, "slot vrij", 2*time.Second, func() bool { _, m := s.pre.count(); return m["127.0.0.1"] == 1 })
	if l, err := banner(rawDial(t, s, "127.0.0.1")); err != nil || !strings.HasPrefix(l, "SSH-2.0-") {
		t.Fatal("na sluiten nog geweigerd", l, err)
	}
}

func TestPreAuthLimitGlobal(t *testing.T) {
	s := newTestServer(t, Config{MaxPreAuth: 2, MaxPreAuthPerIP: 8}, &fakeAuth{})
	for _, ip := range []string{"127.0.0.1", "127.0.0.2"} {
		if _, err := banner(rawDial(t, s, ip)); err != nil {
			t.Fatal(err)
		}
	}
	if !closed(rawDial(t, s, "127.0.0.3"), 2*time.Second) {
		t.Fatal("verbinding boven de globale limiet niet gesloten")
	}
}

func TestAuthenticatedConnDoesNotCount(t *testing.T) {
	s := newTestServer(t, Config{MaxPreAuth: 1, MaxPreAuthPerIP: 1, FailDelay: 10 * time.Millisecond}, &fakeAuth{})
	c := rawDial(t, s, "127.0.0.1")
	sc, chans, reqs, err := ssh.NewClientConn(c, s.Addr(), &ssh.ClientConfig{User: goodUser, Auth: []ssh.AuthMethod{ssh.Password(goodPass)},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	cl := ssh.NewClient(sc, chans, reqs)
	defer cl.Close()
	waitFor(t, "slot vrij na login", 2*time.Second, func() bool { n, _ := s.pre.count(); return n == 0 })
	if err, _ := login(t, s, "127.0.0.1", goodUser, goodPass); err != nil {
		t.Fatal("tweede login geweigerd terwijl de eerste ingelogd is:", err)
	}
}

func TestAuthTimeout(t *testing.T) {
	s := newTestServer(t, Config{MaxPreAuthPerIP: 1, AuthTimeout: 300 * time.Millisecond}, &fakeAuth{})
	c := rawDial(t, s, "127.0.0.1")
	if _, err := banner(c); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if !closed(c, 3*time.Second) {
		t.Fatal("stille verbinding niet gesloten")
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatal("te laat gesloten:", d)
	}
	waitFor(t, "slot vrij", 2*time.Second, func() bool { n, _ := s.pre.count(); return n == 0 })
}

func TestLockoutPerUserAndIP(t *testing.T) {
	auth := &fakeAuth{}
	s := newTestServer(t, Config{FailDelay: 5 * time.Millisecond, MaxFailuresPerUserIP: 3, MaxFailuresPerIP: 5}, auth)
	const attacker = "127.0.0.2"
	for i := 0; i < 3; i++ {
		if err, _ := login(t, s, attacker, goodUser, "fout"); err == nil {
			t.Fatal("fout wachtwoord geaccepteerd")
		}
	}
	before := auth.n()
	if err, _ := login(t, s, attacker, goodUser, goodPass); err == nil {
		t.Fatal("goed wachtwoord na lockout van (gebruiker, IP) geaccepteerd")
	}
	if auth.n() != before {
		t.Fatal("panel gevraagd tijdens lockout")
	}
	// De echte gebruiker vanaf een ander IP is niet buitengesloten.
	if err, _ := login(t, s, "127.0.0.1", goodUser, goodPass); err != nil {
		t.Fatal("echte gebruiker buitengesloten:", err)
	}
	// Andere namen vanaf het aanvallende IP tellen mee voor de IP-limiet (3 + 2 = 5).
	for i := 0; i < 2; i++ {
		if err, _ := login(t, s, attacker, fmt.Sprintf("x%d.%s", i, testShort), "fout"); err == nil {
			t.Fatal("geaccepteerd")
		}
	}
	before = auth.n()
	if err, _ := login(t, s, attacker, "andere."+testShort, "fout"); err == nil {
		t.Fatal("geaccepteerd")
	}
	if auth.n() != before {
		t.Fatal("panel gevraagd na IP-lockout")
	}
	if err, _ := login(t, s, "127.0.0.1", goodUser, goodPass); err != nil {
		t.Fatal("echte gebruiker buitengesloten na IP-lockout van een ander:", err)
	}
}

func TestSuccessResetsUserIPCounter(t *testing.T) {
	s := newTestServer(t, Config{FailDelay: 5 * time.Millisecond, MaxFailuresPerUserIP: 3, MaxFailuresPerIP: 100}, &fakeAuth{})
	for round := 0; round < 3; round++ {
		for i := 0; i < 2; i++ {
			if err, _ := login(t, s, "127.0.0.1", goodUser, "fout"); err == nil {
				t.Fatal("geaccepteerd")
			}
		}
		if err, _ := login(t, s, "127.0.0.1", goodUser, goodPass); err != nil {
			t.Fatal("ronde", round, err)
		}
	}
}

func TestFailuresBoundedAndExpire(t *testing.T) {
	now := time.Unix(1000, 0)
	f := newFailures(time.Minute, 3)
	f.now = func() time.Time { return now }
	for i := 0; i < 10; i++ {
		f.hit(fmt.Sprint("k", i))
		now = now.Add(time.Second)
		if f.size() > 3 {
			t.Fatal("meer dan max tellers:", f.size())
		}
	}
	// De nieuwste blijven, de oudste zijn eruit.
	if f.get("k9") != 1 || f.get("k0") != 0 {
		t.Fatal(f.get("k9"), f.get("k0"))
	}
	f.hit("k9")
	if f.get("k9") != 2 {
		t.Fatal(f.get("k9"))
	}
	now = now.Add(time.Minute)
	if f.get("k9") != 0 {
		t.Fatal("teller niet verlopen")
	}
	f.hit("nieuw")
	if f.size() > 3 {
		t.Fatal(f.size())
	}
	// Verlopen tellers worden opgeruimd voordat een levende eruit gaat.
	now = now.Add(2 * time.Minute)
	for _, k := range []string{"a", "b", "c", "d"} {
		f.hit(k)
		now = now.Add(time.Second)
	}
	if f.get("b") != 1 || f.get("c") != 1 || f.get("d") != 1 || f.get("a") != 0 || f.size() != 3 {
		t.Fatal(f.size())
	}
}

func TestPreAuthMapBounded(t *testing.T) {
	p := newPreAuth(2, 1)
	r1 := p.acquire("a")
	if r1 == nil || p.acquire("a") != nil {
		t.Fatal("per-IP-limiet")
	}
	r2 := p.acquire("b")
	if r2 == nil || p.acquire("c") != nil {
		t.Fatal("globale limiet")
	}
	r1()
	r1() // tweede keer is een no-op
	if n, m := p.count(); n != 1 || len(m) != 1 {
		t.Fatal(n, m)
	}
	r2()
	if n, m := p.count(); n != 0 || len(m) != 0 {
		t.Fatal(n, m)
	}
}

func TestLoadHostKey(t *testing.T) {
	p := filepath.Join(t.TempDir(), "state", "key")
	a, err := LoadHostKey(p)
	if err != nil {
		t.Fatal(err)
	}
	b, err := LoadHostKey(p)
	if err != nil {
		t.Fatal(err)
	}
	if string(a.PublicKey().Marshal()) != string(b.PublicKey().Marshal()) {
		t.Fatal("sleutel niet hergebruikt")
	}
	if fi, _ := os.Stat(p); fi.Mode().Perm() != 0o600 {
		t.Fatal(fi.Mode())
	}
}
