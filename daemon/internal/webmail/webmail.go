// Package webmail spreekt IMAP en SMTP-submission namens een mailboxgebruiker van de webmail.
//
// De daemon logt in bij Dovecot als master user (`<adres>*panel-webmail` met MAIL_MASTER_PASSWORD) over IMAPS
// (MAIL_IMAP_ADDR, standaard 127.0.0.1:993) en verstuurt via submission (MAIL_SUBMISSION_ADDR, 127.0.0.1:587,
// STARTTLS, SASL PLAIN met dezelfde master-login). Het panel heeft de sessie al gecontroleerd; de daemon valideert
// alle invoer (adres, mapnamen, uids, part-ids, groottes) opnieuw. Wachtwoorden en berichtinhoud worden nooit gelogd.
//
// Per mailbox houdt de daemon een kleine pool van IMAP-verbindingen (standaard max 3, idle-timeout 5 min).
// Spam leren (rspamc) en afwezigheid (doveadm sieve) lopen via internal/mail (docker exec met labelcontrole).
package webmail

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message/charset"
)

var (
	// ErrInvalid: ongeldige invoer (400 bad_request).
	ErrInvalid = errors.New("invalid input")
	// ErrNotConfigured: MAIL_HOSTNAME of MAIL_MASTER_PASSWORD ontbreekt (409 mail_not_configured).
	ErrNotConfigured = errors.New("webmail is not configured on this node")
	// ErrNotRunning: IMAP/submission niet bereikbaar of de container draait niet (409 mail_not_running).
	ErrNotRunning = errors.New("mail server is not reachable")
	// ErrAuth: de master-login werd geweigerd (403 mail_auth_failed).
	ErrAuth = errors.New("master login rejected by the mail server")
	// ErrNotFound: map of bericht bestaat niet (404 not_found).
	ErrNotFound = errors.New("not found")
	// ErrTooLarge: bericht te groot (413 too_large).
	ErrTooLarge = errors.New("too large")
)

// IMAPError is een fout van de IMAP-server (502 imap_error).
type IMAPError struct{ Msg string }

func (e *IMAPError) Error() string { return "imap: " + e.Msg }

// SMTPError is een fout van de submission-server (502 smtp_error).
type SMTPError struct{ Msg string }

func (e *SMTPError) Error() string { return "smtp: " + e.Msg }

// Execer voert commando's uit in de mailcontainers (mail.Service voldoet).
type Execer interface {
	Rspamc(ctx context.Context, stdin io.Reader, args ...string) (string, error)
	Doveadm(ctx context.Context, stdin io.Reader, args ...string) (string, error)
}

// Config van de webmail.
type Config struct {
	// Hostname geeft MAIL_HOSTNAME (TLS ServerName, Message-ID); leeg = niet geconfigureerd.
	Hostname func() string
	// MasterPassword geeft MAIL_MASTER_PASSWORD; leeg = niet geconfigureerd.
	MasterPassword func() string
	MasterUser     string // standaard "panel-webmail"
	IMAPAddr       string // MAIL_IMAP_ADDR, standaard 127.0.0.1:993
	SubmissionAddr string // MAIL_SUBMISSION_ADDR, standaard 127.0.0.1:587
	// Insecure (MAIL_IMAP_INSECURE=1): certificaat van IMAP en submission niet controleren (noodcertificaat).
	Insecure bool
	// TLSConfig vervangt de standaard-TLS-instellingen (tests: eigen RootCAs). ServerName wordt altijd gezet.
	TLSConfig *tls.Config

	PoolSize       int           // max verbindingen per mailbox (3)
	IdleTimeout    time.Duration // ongebruikte verbinding sluiten na (5 min)
	StatusInterval time.Duration // websocket: STATUS van de andere mappen (30 s)
	DialTimeout    time.Duration // 10 s
}

// Service is de webmail-backend.
type Service struct {
	cfg  Config
	exec Execer
	log  *slog.Logger

	mu     sync.Mutex
	pools  map[string]*pool
	closed bool
	stop   chan struct{}
}

type pool struct {
	sem   chan struct{}
	idle  []*conn
	users int
}

type conn struct {
	c    *imapclient.Client
	last time.Time
}

// New maakt de service en start de opruimer van de pool (Close stopt hem).
func New(cfg Config, ex Execer, log *slog.Logger) *Service {
	if cfg.MasterUser == "" {
		cfg.MasterUser = "panel-webmail"
	}
	if cfg.IMAPAddr == "" {
		cfg.IMAPAddr = "127.0.0.1:993"
	}
	if cfg.SubmissionAddr == "" {
		cfg.SubmissionAddr = "127.0.0.1:587"
	}
	if cfg.PoolSize <= 0 {
		cfg.PoolSize = 3
	}
	if cfg.IdleTimeout <= 0 {
		cfg.IdleTimeout = 5 * time.Minute
	}
	if cfg.StatusInterval <= 0 {
		cfg.StatusInterval = 30 * time.Second
	}
	if cfg.DialTimeout <= 0 {
		cfg.DialTimeout = 10 * time.Second
	}
	if cfg.Hostname == nil {
		cfg.Hostname = func() string { return "" }
	}
	if cfg.MasterPassword == nil {
		cfg.MasterPassword = func() string { return "" }
	}
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	s := &Service{cfg: cfg, exec: ex, log: log, pools: map[string]*pool{}, stop: make(chan struct{})}
	go s.janitor()
	return s
}

// Hostname geeft MAIL_HOSTNAME (lowercase, leeg = niet geconfigureerd).
func (s *Service) Hostname() string {
	return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(s.cfg.Hostname())), ".")
}

// Close sluit alle verbindingen in de pool.
func (s *Service) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	close(s.stop)
	var all []*conn
	for _, p := range s.pools {
		all = append(all, p.idle...)
		p.idle = nil
	}
	s.mu.Unlock()
	for _, c := range all {
		_ = c.c.Close()
	}
}

func (s *Service) janitor() {
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			s.sweep(time.Now())
		}
	}
}

// sweep sluit verbindingen die langer dan IdleTimeout ongebruikt zijn.
func (s *Service) sweep(now time.Time) {
	var old []*conn
	s.mu.Lock()
	for k, p := range s.pools {
		keep := p.idle[:0]
		for _, c := range p.idle {
			if now.Sub(c.last) > s.cfg.IdleTimeout || isClosed(c.c) {
				old = append(old, c)
			} else {
				keep = append(keep, c)
			}
		}
		p.idle = keep
		if p.users == 0 && len(p.idle) == 0 {
			delete(s.pools, k)
		}
	}
	s.mu.Unlock()
	for _, c := range old {
		_ = c.c.Close()
	}
}

func isClosed(c *imapclient.Client) bool {
	select {
	case <-c.Closed():
		return true
	default:
		return c.State() == imap.ConnStateLogout
	}
}

func (s *Service) tlsConfig(host string) *tls.Config {
	var t *tls.Config
	if s.cfg.TLSConfig != nil {
		t = s.cfg.TLSConfig.Clone()
	} else {
		t = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	t.ServerName = host
	if s.cfg.Insecure {
		t.InsecureSkipVerify = true //nolint:gosec // alleen met MAIL_IMAP_INSECURE=1 (noodcertificaat)
	}
	return t
}

func (s *Service) creds(mailbox string) (host, user, pass string, err error) {
	host = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(s.cfg.Hostname())), ".")
	pass = s.cfg.MasterPassword()
	if host == "" {
		return "", "", "", fmt.Errorf("%w: MAIL_HOSTNAME is empty", ErrNotConfigured)
	}
	if pass == "" {
		return "", "", "", fmt.Errorf("%w: MAIL_MASTER_PASSWORD is empty", ErrNotConfigured)
	}
	return host, mailbox + "*" + s.cfg.MasterUser, pass, nil
}

func dialErr(err error) error {
	var ne net.Error
	if errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ECONNRESET) || (errors.As(err, &ne) && ne.Timeout()) {
		return fmt.Errorf("%w: %v", ErrNotRunning, err)
	}
	var oe *net.OpError
	if errors.As(err, &oe) && oe.Op == "dial" {
		return fmt.Errorf("%w: %v", ErrNotRunning, err)
	}
	return &IMAPError{Msg: shortErr(err)}
}

// dial opent een nieuwe, ingelogde IMAP-verbinding voor mailbox.
func (s *Service) dial(mailbox string, h *imapclient.UnilateralDataHandler) (*imapclient.Client, error) {
	host, user, pass, err := s.creds(mailbox)
	if err != nil {
		return nil, err
	}
	opts := &imapclient.Options{
		TLSConfig:             s.tlsConfig(host),
		WordDecoder:           &mime.WordDecoder{CharsetReader: charset.Reader},
		Dialer:                &net.Dialer{Timeout: s.cfg.DialTimeout},
		UnilateralDataHandler: h,
	}
	c, err := imapclient.DialTLS(s.cfg.IMAPAddr, opts)
	if err != nil {
		return nil, dialErr(err)
	}
	if err := c.Login(user, pass).Wait(); err != nil {
		_ = c.Close()
		var ie *imap.Error
		if errors.As(err, &ie) {
			return nil, ErrAuth
		}
		return nil, dialErr(err)
	}
	return c, nil
}

// with voert fn uit op een verbinding uit de pool van mailbox. Een verbinding met een netwerkfout (of een
// afgebroken ctx) gaat niet terug in de pool.
func (s *Service) with(ctx context.Context, mailbox string, fn func(c *imapclient.Client) error) error {
	if err := ValidateMailbox(mailbox); err != nil {
		return err
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return ErrNotRunning
	}
	p := s.pools[mailbox]
	if p == nil {
		p = &pool{sem: make(chan struct{}, s.cfg.PoolSize)}
		s.pools[mailbox] = p
	}
	p.users++
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		p.users--
		s.mu.Unlock()
	}()

	select {
	case p.sem <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-p.sem }()

	var cn *conn
	s.mu.Lock()
	for len(p.idle) > 0 && cn == nil {
		c := p.idle[len(p.idle)-1]
		p.idle = p.idle[:len(p.idle)-1]
		if isClosed(c.c) {
			go c.c.Close()
			continue
		}
		cn = c
	}
	s.mu.Unlock()
	if cn == nil {
		c, err := s.dial(mailbox, nil)
		if err != nil {
			return err
		}
		cn = &conn{c: c}
	}

	stop := context.AfterFunc(ctx, func() { _ = cn.c.Close() })
	err := fn(cn.c)
	stopped := stop()
	broken := !stopped || isClosed(cn.c) || (err != nil && isNetErr(err))
	if broken {
		_ = cn.c.Close()
		if ctx.Err() != nil {
			return ctx.Err()
		}
	} else {
		// Een geselecteerde map niet laten hangen (en geen \Deleted-berichten per ongeluk later expungen).
		if cn.c.Mailbox() != nil && (cn.c.Caps().Has(imap.CapUnselect) || cn.c.Caps().Has(imap.CapIMAP4rev2)) {
			if uerr := cn.c.Unselect().Wait(); uerr != nil {
				_ = cn.c.Close()
				broken = true
			}
		}
		if !broken {
			cn.last = time.Now()
			s.mu.Lock()
			if s.closed {
				s.mu.Unlock()
				_ = cn.c.Close()
			} else {
				p.idle = append(p.idle, cn)
				s.mu.Unlock()
			}
		}
	}
	return mapErr(err)
}

// isNetErr: fouten die niet van de IMAP-server komen (NO/BAD) en niet met keep() gemarkeerd zijn, dus een
// kapotte verbinding betekenen.
func isNetErr(err error) bool {
	var ie *imap.Error
	if errors.As(err, &ie) || isPlainErr(err) {
		return false
	}
	for _, e := range []error{ErrInvalid, ErrNotFound, ErrTooLarge} {
		if errors.Is(err, e) {
			return false
		}
	}
	return true
}

// plainErr is een fout buiten IMAP om (rspamc, MIME, validatie) die de verbinding heel laat; mapErr geeft hem
// ongewijzigd door.
type plainErr struct{ err error }

func (e plainErr) Error() string { return e.err.Error() }
func (e plainErr) Unwrap() error { return e.err }

func keep(err error) error {
	if err == nil {
		return nil
	}
	return plainErr{err}
}

func isPlainErr(err error) bool {
	var p plainErr
	return errors.As(err, &p)
}

// mapErr vertaalt IMAP-fouten naar de fouten van dit pakket.
func mapErr(err error) error {
	if err == nil {
		return nil
	}
	var p plainErr
	if errors.As(err, &p) {
		return p.err
	}
	var ie *imap.Error
	if errors.As(err, &ie) {
		switch ie.Code {
		case imap.ResponseCodeNonExistent, imap.ResponseCodeTryCreate:
			return fmt.Errorf("%w: %s", ErrNotFound, ie.Text)
		case imap.ResponseCodeAlreadyExists:
			return fmt.Errorf("%w: %s", ErrInvalid, ie.Text)
		}
		return &IMAPError{Msg: ie.Text}
	}
	for _, e := range []error{ErrInvalid, ErrNotFound, ErrTooLarge, ErrNotConfigured, ErrAuth, ErrNotRunning, context.Canceled, context.DeadlineExceeded} {
		if errors.Is(err, e) {
			return err
		}
	}
	var se *SMTPError
	var me *IMAPError
	if errors.As(err, &se) || errors.As(err, &me) {
		return err
	}
	return &IMAPError{Msg: shortErr(err)}
}

func shortErr(err error) string {
	s := err.Error()
	if len(s) > 300 {
		s = s[:300]
	}
	return s
}
