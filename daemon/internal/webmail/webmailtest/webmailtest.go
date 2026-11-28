// Package webmailtest levert een in-process IMAPS-server (imapmemserver), een nep-submission-server met
// STARTTLS en een nep-Execer voor tests van de webmail. Alles luistert op 127.0.0.1 met een willekeurige poort.
package webmailtest

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/textproto"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"
	"github.com/emersion/go-imap/v2/imapserver/imapmemserver"
)

// Hostname is MAIL_HOSTNAME in de tests.
const Hostname = "mail.panel.test"

// MasterPassword van de nep-servers.
const MasterPassword = "master-secret-for-tests"

// Cert maakt een zelfondertekend certificaat voor Hostname en een pool die het vertrouwt.
func Cert(t testing.TB) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: Hostname}, DNSNames: []string{Hostname},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IsCA: true, BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := x509.ParseCertificate(der)
	pool := x509.NewCertPool()
	pool.AddCert(c)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, pool
}

// IMAP is een draaiende IMAPS-server.
type IMAP struct {
	Addr string
	Mem  *imapmemserver.Server
	srv  *imapserver.Server
	mu   sync.Mutex
	usrs map[string]*imapmemserver.User
}

// Caps die de testserver meldt.
var Caps = imap.CapSet{
	imap.CapIMAP4rev1: {}, imap.CapIdle: {}, imap.CapUIDPlus: {}, imap.CapMove: {}, imap.CapListExtended: {},
	imap.CapListStatus: {}, imap.CapSpecialUse: {}, imap.CapUnselect: {}, imap.CapNamespace: {},
}

// StartIMAP start de server; Close via t.Cleanup.
func StartIMAP(t testing.TB, cert tls.Certificate) *IMAP {
	t.Helper()
	mem := imapmemserver.New()
	s := &IMAP{Mem: mem, usrs: map[string]*imapmemserver.User{}}
	s.srv = imapserver.New(&imapserver.Options{
		NewSession: func(*imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return mem.NewSession(), nil, nil
		},
		Caps:         Caps,
		InsecureAuth: true,
		Logger:       log.New(io.Discard, "", 0),
	})
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{cert}})
	if err != nil {
		t.Fatal(err)
	}
	s.Addr = ln.Addr().String()
	go func() { _ = s.srv.Serve(ln) }()
	t.Cleanup(func() { _ = s.srv.Close() })
	return s
}

// AddMailbox maakt een gebruiker `<addr>*panel-webmail` met het masterwachtwoord en de mappen
// INBOX, Sent, Drafts, Trash, Junk (geabonneerd).
func (s *IMAP) AddMailbox(t testing.TB, addr string) *imapmemserver.User {
	t.Helper()
	u := imapmemserver.NewUser(addr+"*panel-webmail", MasterPassword)
	for _, m := range []string{"INBOX", "Sent", "Drafts", "Trash", "Junk"} {
		if err := u.Create(m, nil); err != nil {
			t.Fatal(err)
		}
		_ = u.Subscribe(m)
	}
	s.Mem.AddUser(u)
	s.mu.Lock()
	s.usrs[addr] = u
	s.mu.Unlock()
	return u
}

// Deliver zet een ruw bericht in een map van addr.
func (s *IMAP) Deliver(t testing.TB, addr, folder, raw string, flags ...imap.Flag) imap.UID {
	t.Helper()
	s.mu.Lock()
	u := s.usrs[addr]
	s.mu.Unlock()
	raw = strings.ReplaceAll(strings.ReplaceAll(raw, "\r\n", "\n"), "\n", "\r\n")
	d, err := u.Append(folder, literal{bytes.NewReader([]byte(raw)), int64(len(raw))}, &imap.AppendOptions{Flags: flags, Time: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	return d.UID
}

type literal struct {
	*bytes.Reader
	n int64
}

func (l literal) Size() int64 { return l.n }

// SMTPMessage is een ontvangen bericht.
type SMTPMessage struct {
	AuthUser, AuthPass string
	From               string
	Rcpt               []string
	Data               string
	TLS                bool
}

// SMTP is een nep-submission-server: EHLO, STARTTLS (verplicht voor AUTH), AUTH PLAIN, MAIL, RCPT, DATA, QUIT.
type SMTP struct {
	Addr string
	// RejectRcpt: deze ontvanger krijgt 550.
	RejectRcpt string
	mu         sync.Mutex
	msgs       []SMTPMessage
}

// Messages geeft de ontvangen berichten.
func (s *SMTP) Messages() []SMTPMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]SMTPMessage(nil), s.msgs...)
}

// StartSMTP start de server.
func StartSMTP(t testing.TB, cert tls.Certificate) *SMTP {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &SMTP{Addr: ln.Addr().String()}
	t.Cleanup(func() { _ = ln.Close() })
	cfg := &tls.Config{Certificates: []tls.Certificate{cert}}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go s.serve(c, cfg)
		}
	}()
	return s
}

func (s *SMTP) serve(nc net.Conn, cfg *tls.Config) {
	defer nc.Close()
	_ = nc.SetDeadline(time.Now().Add(30 * time.Second))
	tp := textproto.NewConn(nc)
	var m SMTPMessage
	reply := func(format string, a ...any) { _ = tp.PrintfLine(format, a...) }
	reply("220 %s ESMTP test", Hostname)
	for {
		line, err := tp.ReadLine()
		if err != nil {
			return
		}
		cmd, arg, _ := strings.Cut(line, " ")
		switch strings.ToUpper(cmd) {
		case "EHLO", "HELO":
			if m.TLS {
				reply("250-%s", Hostname)
				reply("250 AUTH PLAIN")
			} else {
				reply("250-%s", Hostname)
				reply("250 STARTTLS")
			}
		case "STARTTLS":
			reply("220 go ahead")
			tc := tls.Server(nc, cfg)
			if err := tc.Handshake(); err != nil {
				return
			}
			nc = tc
			tp = textproto.NewConn(tc)
			m.TLS = true
		case "AUTH":
			parts := strings.Fields(arg)
			if !m.TLS || len(parts) < 2 || !strings.EqualFold(parts[0], "PLAIN") {
				reply("530 must issue STARTTLS first")
				continue
			}
			raw, _ := base64.StdEncoding.DecodeString(parts[1])
			f := strings.Split(string(raw), "\x00")
			if len(f) != 3 || f[2] != MasterPassword || !strings.HasSuffix(f[1], "*panel-webmail") {
				reply("535 5.7.8 authentication failed")
				continue
			}
			m.AuthUser, m.AuthPass = f[1], f[2]
			reply("235 2.7.0 ok")
		case "MAIL":
			if m.AuthUser == "" {
				reply("530 auth required")
				continue
			}
			m.From = strings.Trim(strings.TrimPrefix(strings.ToUpper(arg[:5])+arg[5:], "FROM:"), "<> ")
			reply("250 ok")
		case "RCPT":
			to := strings.Trim(arg[3:], "<> ")
			if s.RejectRcpt != "" && strings.EqualFold(to, s.RejectRcpt) {
				reply("550 5.1.1 no such user")
				continue
			}
			m.Rcpt = append(m.Rcpt, to)
			reply("250 ok")
		case "DATA":
			reply("354 go")
			b, err := tp.ReadDotBytes()
			if err != nil {
				return
			}
			m.Data = string(b)
			s.mu.Lock()
			s.msgs = append(s.msgs, m)
			s.mu.Unlock()
			reply("250 queued as TEST")
		case "RSET":
			reply("250 ok")
		case "QUIT":
			reply("221 bye")
			return
		default:
			reply("502 unknown")
		}
	}
}

// Exec is een nep-Execer: rspamc wordt vastgelegd, doveadm sieve werkt op een geheugenopslag.
type Exec struct {
	mu      sync.Mutex
	Calls   []string // "rspamc learn_spam" / "doveadm sieve put -u a vacation"
	Stdins  []string
	Scripts map[string]map[string]string // gebruiker → script → inhoud
	Active  map[string]string
}

// NewExec maakt een lege Exec.
func NewExec() *Exec {
	return &Exec{Scripts: map[string]map[string]string{}, Active: map[string]string{}}
}

func (e *Exec) record(argv []string, stdin io.Reader) string {
	in := ""
	if stdin != nil {
		b, _ := io.ReadAll(stdin)
		in = string(b)
	}
	e.Calls = append(e.Calls, strings.Join(argv, " "))
	e.Stdins = append(e.Stdins, in)
	return in
}

// Rspamc implementeert webmail.Execer.
func (e *Exec) Rspamc(_ context.Context, stdin io.Reader, args ...string) (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.record(append([]string{"rspamc"}, args...), stdin)
	return "success = true;\n", nil
}

// Doveadm implementeert webmail.Execer (alleen `sieve list|get|put|activate|deactivate|delete -u <user>`).
func (e *Exec) Doveadm(_ context.Context, stdin io.Reader, args ...string) (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	in := e.record(append([]string{"doveadm"}, args...), stdin)
	if len(args) < 4 || args[0] != "sieve" || args[2] != "-u" {
		return "", fmt.Errorf("unexpected doveadm %v", args)
	}
	user, rest := args[3], args[4:]
	if e.Scripts[user] == nil {
		e.Scripts[user] = map[string]string{}
	}
	switch args[1] {
	case "list":
		var b strings.Builder
		for n := range e.Scripts[user] {
			b.WriteString(n)
			if e.Active[user] == n {
				b.WriteString(" ACTIVE")
			}
			b.WriteString("\n")
		}
		return b.String(), nil
	case "get":
		s, ok := e.Scripts[user][rest[0]]
		if !ok {
			return "", fmt.Errorf("script does not exist")
		}
		return s, nil
	case "put":
		name := rest[len(rest)-1]
		e.Scripts[user][name] = in
		for _, a := range rest {
			if a == "-a" {
				e.Active[user] = name
			}
		}
		return "", nil
	case "deactivate":
		delete(e.Active, user)
		return "", nil
	case "delete":
		delete(e.Scripts[user], rest[0])
		return "", nil
	}
	return "", fmt.Errorf("unexpected doveadm %v", args)
}

// ScriptOf geeft het script van user.
func (e *Exec) ScriptOf(user, name string) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.Scripts[user][name]
}

// CallList geeft de aanroepen.
func (e *Exec) CallList() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string(nil), e.Calls...)
}

