package mail

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRenderRateLimitMap(t *testing.T) {
	got, err := RenderRateLimitMap(&RateLimitPair{Hour: 100, Day: 500}, []RateLimit{{Address: "Bob@Klant.test", Hour: 10, Day: 0}, {Address: "alice@klant.test", Hour: 0, Day: 50}})
	if err != nil {
		t.Fatal(err)
	}
	want := "# managed by panel-daemon: <address> <per hour>:<per day> (0 = no limit)\n__default__ 100:500\nalice@klant.test 0:50\nbob@klant.test 10:0\n"
	if got != want {
		t.Fatalf("got %q", got)
	}
	for _, bad := range []RateLimit{{Address: "geen adres", Hour: 1}, {Address: "a@klant.test", Hour: -1}, {Address: "a@klant.test", Day: maxRateLimit + 1}, {Address: "a b@klant.test\n__default__ 0:0"}} {
		if _, err := RenderRateLimitMap(nil, []RateLimit{bad}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%+v: %v", bad, err)
		}
	}
	if _, err := RenderRateLimitMap(&RateLimitPair{Hour: -5}, nil); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestPutRateLimits(t *testing.T) {
	s, fd := newTestService(t, "mail.panel.test")
	ctx := context.Background()
	if err := s.PutRateLimits(ctx, &RateLimitPair{Hour: 100, Day: 500}, []RateLimit{{Address: "alice@klant.test", Hour: 5, Day: 20}}); err != nil {
		t.Fatal(err)
	}
	if got := fd.Files["panel-rspamd"]["/var/lib/rspamd/dkim/ratelimit.map"]; !strings.Contains(got, "__default__ 100:500\nalice@klant.test 5:20\n") {
		t.Fatalf("map: %q", got)
	}
	n := len(fd.Calls())
	// Ongewijzigd: alleen cat, niets schrijven.
	if err := s.PutRateLimits(ctx, &RateLimitPair{Hour: 100, Day: 500}, []RateLimit{{Address: "alice@klant.test", Hour: 5, Day: 20}}); err != nil {
		t.Fatal(err)
	}
	if calls := fd.Calls()[n:]; len(calls) != 1 || calls[0].Argv[0] != "cat" {
		t.Fatalf("rewrote an unchanged map: %+v", calls)
	}
	if err := s.PutRateLimits(ctx, nil, []RateLimit{{Address: "x", Hour: 1}}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestParseCIDRAndPostscreen(t *testing.T) {
	for in, want := range map[string]string{"203.0.113.7": "203.0.113.7/32", "198.51.100.0/24": "198.51.100.0/24", "198.51.100.9/24": "198.51.100.0/24", "2001:db8::1": "2001:db8::1/128", "::ffff:192.0.2.1": "192.0.2.1/32"} {
		p, err := ParseCIDR(in)
		if err != nil || p.String() != want {
			t.Fatalf("%s: %v %v", in, p, err)
		}
	}
	for _, bad := range []string{"", "host.test", "203.0.113.7/33", "fe80::1%eth0", "1.2.3.4 permit"} {
		if _, err := ParseCIDR(bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%q accepted", bad)
		}
	}
	got, err := RenderPostscreen([]string{"198.51.100.0/24", "203.0.113.7", "203.0.113.7/32"}, []string{"192.0.2.66"})
	if err != nil {
		t.Fatal(err)
	}
	want := "# managed by panel-daemon: postscreen allow/deny list (Admin > Mail > Security)\n192.0.2.66/32 reject\n198.51.100.0/24 permit\n203.0.113.7/32 permit\n"
	if got != want {
		t.Fatalf("got %q", got)
	}

	s, fd := newTestService(t, "mail.panel.test")
	ctx := context.Background()
	if err := s.PutPostscreen(ctx, []string{"198.51.100.0/24"}, nil); err != nil {
		t.Fatal(err)
	}
	if fd.Files["panel-postfix"][PostscreenFile] != "# managed by panel-daemon: postscreen allow/deny list (Admin > Mail > Security)\n198.51.100.0/24 permit\n" {
		t.Fatalf("file: %q", fd.Files["panel-postfix"][PostscreenFile])
	}
	if !hasCall(fd, "panel-postfix", "postfix reload") {
		t.Fatal("no postfix reload")
	}
	n := len(fd.Calls())
	if err := s.PutPostscreen(ctx, []string{"198.51.100.0/24"}, nil); err != nil {
		t.Fatal(err)
	}
	if len(fd.Calls()) != n+1 {
		t.Fatalf("unchanged list rewritten: %+v", fd.Calls()[n:])
	}
	if err := s.PutPostscreen(ctx, []string{"nope"}, nil); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if err := s.writePostfixFile(ctx, "/etc/postfix/main.cf", []byte("x"), "0644"); !errors.Is(err, ErrInvalid) {
		t.Fatal("wrote outside the panel directory")
	}
}

func hasCall(fd *FakeDocker, container, cmd string) bool {
	for _, c := range fd.Calls() {
		if c.Container == container && strings.Join(c.Argv, " ") == cmd {
			return true
		}
	}
	return false
}

func TestRelayValidate(t *testing.T) {
	ok := Relay{Enabled: true, Host: "Smtp.Relay.Test.", Port: 587, Security: "starttls", Username: "user@klant.test", Password: "geheim: met spaties"}
	if err := ok.Validate(); err != nil || ok.Host != "smtp.relay.test" {
		t.Fatal(err, ok.Host)
	}
	for _, r := range []Relay{
		{Enabled: true, Host: "203.0.113.5", Port: 587, Security: "starttls"},
		{Enabled: true, Host: "relay.test", Port: 0, Security: "starttls"},
		{Enabled: true, Host: "relay.test", Port: 25, Security: "none"},
		{Enabled: true, Host: "relay.test", Port: 25, Security: "tls", Username: "a:b", Password: "x"},
		{Enabled: true, Host: "relay.test", Port: 25, Security: "tls", Username: "a", Password: "x\ny"},
		{Enabled: true, Host: "relay.test", Port: 25, Security: "tls", Username: "a"},
	} {
		if err := r.Validate(); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%+v accepted", r)
		}
	}
	if err := (&Relay{}).Validate(); err != nil {
		t.Fatal("disabled relay needs no fields", err)
	}
}

func TestPutRelay(t *testing.T) {
	s, fd := newTestService(t, "mail.panel.test")
	dt := "smtp"
	fd.Handler = func(c string, argv []string, _ string) (string, string, int, bool) {
		if c == "panel-postfix" && argv[0] == "postconf" {
			switch argv[1] {
			case "-h":
				return dt + "\n", "", 0, true
			case "-e":
				dt = strings.TrimPrefix(argv[2], "default_transport = ")
				return "", "", 0, true
			case "-X":
				dt = "smtp"
				return "", "", 0, true
			}
		}
		return "", "", 0, false
	}
	ctx := context.Background()
	r := Relay{Enabled: true, Host: "smtp.relay.test", Port: 465, Security: "tls", Username: "u", Password: "p:w"}
	if err := s.PutRelay(ctx, r); err != nil {
		t.Fatal(err)
	}
	files := fd.Files["panel-postfix"]
	if files[RelayTransportFile] != "panelrelays:[smtp.relay.test]:465\n" || files[RelayPasswdFile] != "[smtp.relay.test]:465 u:p:w\n" || dt != "panelrelays:[smtp.relay.test]:465" {
		t.Fatalf("files %q %q, default_transport %q", files[RelayTransportFile], files[RelayPasswdFile], dt)
	}
	// Het wachtwoordbestand wordt eerst leeg met 0600 aangemaakt, pas dan gevuld.
	var sawInstall bool
	for _, c := range fd.Calls() {
		if c.Argv[0] == "install" && c.Argv[len(c.Argv)-1] == RelayPasswdFile+".tmp" {
			sawInstall = strings.Join(c.Argv[:3], " ") == "install -m 0600"
		}
	}
	if !sawInstall || !hasCall(fd, "panel-postfix", "postfix reload") {
		t.Fatalf("calls: %+v", fd.Calls())
	}
	n := len(fd.Calls())
	if err := s.PutRelay(ctx, r); err != nil {
		t.Fatal(err)
	}
	for _, c := range fd.Calls()[n:] {
		if c.Argv[0] != "cat" && c.Argv[0] != "postconf" {
			t.Fatalf("unchanged relay rewritten: %+v", c)
		}
	}
	if err := s.PutRelay(ctx, Relay{}); err != nil {
		t.Fatal(err)
	}
	if files[RelayTransportFile] != "" || files[RelayPasswdFile] != "" || dt != "smtp" {
		t.Fatalf("relay not removed: %q %q %q", files[RelayTransportFile], files[RelayPasswdFile], dt)
	}
	if err := s.PutRelay(ctx, Relay{Enabled: true, Host: "x", Port: 1, Security: "tls"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

// fakeRelay is een minimale SMTP-server met STARTTLS of TLS en AUTH PLAIN.
type fakeRelay struct {
	ln       net.Listener
	pool     *x509.CertPool
	cfg      *tls.Config
	implicit bool
	mu       sync.Mutex
	auth     []string
	// Afgeleverde berichten (MAIL FROM, RCPT TO, DATA), voor de echte-stacktest.
	msgs []string
	got  chan struct{}
}

// PEM geeft het CA-certificaat (om in de container te vertrouwen).
func (f *fakeRelay) PEM() []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: f.cfg.Certificates[0].Certificate[0]})
}

func newFakeRelay(t *testing.T, host string, implicit bool) *fakeRelay {
	return newFakeRelayAt(t, host, implicit, "127.0.0.1:0")
}

func newFakeRelayAt(t *testing.T, host string, implicit bool, listen string) *fakeRelay {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: host}, DNSNames: []string{host}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	ln, err := net.Listen("tcp", listen)
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeRelay{ln: ln, pool: pool, cfg: &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}, implicit: implicit, got: make(chan struct{}, 10)}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(c)
		}
	}()
	return f
}

func (f *fakeRelay) serve(c net.Conn) {
	defer c.Close()
	if f.implicit {
		c = tls.Server(c, f.cfg)
	}
	r := bufio.NewReader(c)
	tlsOn := f.implicit
	authed := false
	var env []string
	write := func(s string) { _, _ = c.Write([]byte(s + "\r\n")) }
	write("220 relay.panel.test ESMTP")
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		cmd := strings.TrimSpace(line)
		switch up := strings.ToUpper(cmd); {
		case strings.HasPrefix(up, "EHLO"):
			if tlsOn {
				write("250-relay.panel.test\r\n250 AUTH PLAIN")
			} else {
				write("250-relay.panel.test\r\n250 STARTTLS")
			}
		case up == "STARTTLS":
			write("220 go ahead")
			tc := tls.Server(c, f.cfg)
			if tc.Handshake() != nil {
				return
			}
			c, r, tlsOn = tc, bufio.NewReader(tc), true
		case strings.HasPrefix(up, "AUTH PLAIN "):
			b, _ := base64.StdEncoding.DecodeString(strings.TrimSpace(cmd[len("AUTH PLAIN "):]))
			parts := strings.Split(string(b), "\x00")
			f.mu.Lock()
			f.auth = append(f.auth, strings.Join(parts[1:], ":"))
			f.mu.Unlock()
			if len(parts) == 3 && parts[2] == "goed" {
				authed = true
				write("235 ok")
			} else {
				write("535 5.7.8 authentication failed")
			}
		case strings.HasPrefix(up, "MAIL FROM:") || strings.HasPrefix(up, "RCPT TO:"):
			if !authed || !tlsOn {
				write("530 5.7.0 authentication required")
				continue
			}
			env = append(env, cmd)
			write("250 ok")
		case up == "DATA":
			write("354 go")
			var body strings.Builder
			for {
				l, err := r.ReadString('\n')
				if err != nil {
					return
				}
				if l == ".\r\n" || l == ".\n" {
					break
				}
				body.WriteString(l)
			}
			f.mu.Lock()
			f.msgs = append(f.msgs, strings.Join(env, "\n")+"\n\n"+body.String())
			f.mu.Unlock()
			env = nil
			write("250 2.0.0 queued as FAKE")
			f.got <- struct{}{}
		case up == "RSET" || up == "NOOP":
			write("250 ok")
		case up == "QUIT":
			write("221 bye")
			return
		default:
			write("502 no")
		}
	}
}

func TestTestRelay(t *testing.T) {
	s, _ := newTestService(t, "mail.panel.test")
	ctx := context.Background()
	for _, implicit := range []bool{false, true} {
		f := newFakeRelay(t, "smtp.relay.test", implicit)
		s.RelayTest = RelayTester{Dial: func(ctx context.Context, n, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, n, f.ln.Addr().String())
		}, RootCAs: f.pool}
		sec := "starttls"
		if implicit {
			sec = "tls"
		}
		r := Relay{Host: "smtp.relay.test", Port: 2525, Security: sec, Username: "relay-user", Password: "goed"}
		res, err := s.TestRelay(ctx, r)
		if err != nil || !res.OK || res.Stage != "done" {
			t.Fatalf("%s: %+v %v", sec, res, err)
		}
		r.Password = "fout"
		res, err = s.TestRelay(ctx, r)
		if err != nil || res.OK || res.Stage != "auth" || !strings.Contains(res.Error, "535") {
			t.Fatalf("%s wrong password: %+v %v", sec, res, err)
		}
		// Certificaat voor een andere naam: TLS faalt.
		r.Host, r.Password = "other.relay.test", "goed"
		res, _ = s.TestRelay(ctx, r)
		if res.OK || res.Stage != "tls" {
			t.Fatalf("%s wrong host name: %+v", sec, res)
		}
	}
	s.RelayTest.Dial = func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("connection refused") }
	res, _ := s.TestRelay(ctx, Relay{Host: "smtp.relay.test", Port: 587, Security: "starttls"})
	if res.OK || res.Stage != "connect" || res.Error != "connection refused" {
		t.Fatalf("%+v", res)
	}
	if _, err := s.TestRelay(ctx, Relay{Host: "bad host", Port: 587, Security: "starttls"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestParseSecurityEvents(t *testing.T) {
	at := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	ev, ok := ParseDovecotLine(at, "Nov 29 13:00:00 imap-login: Info: Disconnected: Connection closed (auth failed, 3 attempts in 12 secs): user=<Alice@Klant.test>, method=PLAIN, rip=203.0.113.5, lip=172.20.0.4, TLS, session=<abc>")
	if !ok || ev.Kind != "auth_failed" || ev.Source != "dovecot" || ev.Service != "imap" || ev.IP != "203.0.113.5" || ev.User != "alice@klant.test" || ev.Attempts != 3 {
		t.Fatalf("%+v %v", ev, ok)
	}
	ev, ok = ParseDovecotLine(at, "managesieve-login: Info: Aborted login (auth failed, 1 attempts in 2 secs): user=<x@klant.test>, method=PLAIN, rip=2001:db8::5, lip=::1")
	if !ok || ev.Service != "sieve" || ev.IP != "2001:db8::5" || ev.Attempts != 1 {
		t.Fatalf("%+v %v", ev, ok)
	}
	for _, l := range []string{
		"imap-login: Info: Login: user=<a@klant.test>, method=PLAIN, rip=203.0.113.5",
		"imap-login: Info: Disconnected (no auth attempts in 0 secs): user=<>, rip=203.0.113.5",
		"imap-login: Info: Disconnected (auth failed, 1 attempts in 2 secs): user=<a@klant.test>, rip=nope",
	} {
		if _, ok := ParseDovecotLine(at, l); ok {
			t.Fatalf("parsed %q", l)
		}
	}
	ev, ok = ParsePostfixLine(at, "postfix/submission/smtpd[812]: warning: unknown[198.51.100.23]: SASL PLAIN authentication failed: UGFzc3dvcmQ6")
	if !ok || ev.Kind != "auth_failed" || ev.Service != "submission" || ev.IP != "198.51.100.23" || ev.Attempts != 1 {
		t.Fatalf("%+v %v", ev, ok)
	}
	ev, ok = ParseRspamdLine(at, `2026-11-29 13:00:00 #12(normal) <abc>; lua; rspamd.local.lua:300: PANEL_RATELIMIT {"user":"alice@klant.test","qid":"4XTR1z1A2B3C","n":3,"window":"hour","limit":100,"hour":99,"day":250,"hour_limit":100,"day_limit":500,"refused_hour":7,"refused_day":7}`)
	if !ok || ev.Kind != "ratelimit" || *ev.Sender != "alice@klant.test" || ev.Window != "hour" || ev.Limit != 100 || ev.Sent != 99 || ev.Refused != 7 || ev.Nrcpt != 3 || ev.QueueID != "4XTR1z1A2B3C" {
		t.Fatalf("%+v %v", ev, ok)
	}
	if _, ok := ParseRspamdLine(at, `PANEL_RATELIMIT {"user":"x","window":"week"}`); ok {
		t.Fatal("parsed an invalid ratelimit line")
	}
}
