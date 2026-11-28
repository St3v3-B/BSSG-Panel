package api

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"panel/daemon/internal/auth"
	"panel/daemon/internal/webmail"
)

// Grenzen van de webmail-websocket: Dovecot staat standaard 10 verbindingen per gebruiker+IP toe
// (mail_max_userip_connections); de pool gebruikt er hoogstens 3, elke websocket één.
const (
	wmMaxPerMailbox = 5
	wmMaxTotal      = 500
	// CloseMailUnavailable: de mailserver weigert de master-login of webmail is niet geconfigureerd.
	CloseMailUnavailable = 4002
)

// WebmailVerifier controleert webmail-tokens (auth.Verifier voldoet).
type WebmailVerifier interface {
	VerifyWebmail(ctx context.Context, token string) (*auth.Claims, error)
}

type wmSession struct {
	a    *API
	conn *websocket.Conn

	wmu     sync.Mutex // schrijven
	mu      sync.Mutex
	mailbox string
	warn    *time.Timer
	exp     *time.Timer
	closed  bool

	cancel context.CancelFunc
	done   chan struct{} // Watch gestopt
}

// webmailOrigin: Origin van de webmail (https://$MAIL_HOSTNAME; bij .test ook http) of van het panel.
func (a *API) webmailOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" || a.checkOrigin(r) {
		return true
	}
	h := a.webmail.Hostname()
	if h == "" {
		return false
	}
	if strings.EqualFold(origin, "https://"+h) {
		return true
	}
	return strings.HasSuffix(h, ".test") && strings.EqualFold(origin, "http://"+h)
}

func (a *API) webmailWS(w http.ResponseWriter, r *http.Request) {
	if a.webmail == nil {
		writeErr(w, http.StatusNotFound, "not_local", "webmail is only available on the local node")
		return
	}
	if !a.webmailOrigin(r) {
		writeErr(w, http.StatusForbidden, "forbidden", "origin not allowed")
		return
	}
	up := websocket.Upgrader{ReadBufferSize: 4096, WriteBufferSize: 8192, CheckOrigin: a.webmailOrigin}
	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	s := &wmSession{a: a, conn: conn}
	a.wsMu.Lock()
	if a.wmConn == nil {
		a.wmConn = map[*wmSession]struct{}{}
	}
	a.wmConn[s] = struct{}{}
	a.wsMu.Unlock()
	s.run()
}

func (s *wmSession) send(v any) {
	b, _ := json.Marshal(v)
	s.wmu.Lock()
	defer s.wmu.Unlock()
	_ = s.conn.SetWriteDeadline(time.Now().Add(20 * time.Second))
	if err := s.conn.WriteMessage(websocket.TextMessage, b); err != nil {
		_ = s.conn.Close()
	}
}

// close stuurt een close-frame en laat de reader stoppen.
func (s *wmSession) close(code int, text string) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.mu.Unlock()
	s.wmu.Lock()
	_ = s.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, text), time.Now().Add(2*time.Second))
	s.wmu.Unlock()
	_ = s.conn.UnderlyingConn().SetReadDeadline(time.Now().Add(2 * time.Second))
}

func (s *wmSession) count(mailbox string) (perBox, total int) {
	s.a.wsMu.Lock()
	defer s.a.wsMu.Unlock()
	for o := range s.a.wmConn {
		if o == s {
			continue
		}
		total++
		o.mu.Lock()
		if o.mailbox == mailbox {
			perBox++
		}
		o.mu.Unlock()
	}
	return
}

// auth controleert een (nieuw) token; bij de eerste start hij de bewaking van de mailbox.
func (s *wmSession) auth(token string) bool {
	v, ok := s.a.jwt.(WebmailVerifier)
	if !ok {
		s.close(CloseTokenInvalid, "webmail tokens not supported")
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	claims, err := v.VerifyWebmail(ctx, token)
	if err != nil {
		s.a.log.Debug("webmail-ws: token afgewezen", "err", err)
		s.close(CloseTokenInvalid, "token invalid")
		return false
	}
	if err := webmail.ValidateMailbox(claims.Mailbox); err != nil {
		s.close(CloseTokenInvalid, "invalid mailbox")
		return false
	}
	if claims.ID == "" || claims.ExpiresAt == nil || !s.a.jti.use("webmail:"+claims.ID, claims.ExpiresAt.Time) {
		s.close(CloseTokenInvalid, "token already used")
		return false
	}
	s.mu.Lock()
	if s.mailbox != "" && s.mailbox != claims.Mailbox {
		s.mu.Unlock()
		s.close(CloseTokenInvalid, "token belongs to another mailbox")
		return false
	}
	first := s.mailbox == ""
	s.mu.Unlock()
	if first {
		perBox, total := s.count(claims.Mailbox)
		if perBox >= wmMaxPerMailbox || total >= wmMaxTotal {
			s.close(CloseTooMany, "too many webmail connections")
			return false
		}
	}
	s.mu.Lock()
	s.mailbox = claims.Mailbox
	if s.warn != nil {
		s.warn.Stop()
	}
	if s.exp != nil {
		s.exp.Stop()
	}
	exp := claims.ExpiresAt.Time
	s.warn = time.AfterFunc(max(time.Until(exp)-time.Minute, 0), func() {
		s.send(map[string]any{"event": "token_expiring", "expires_at": exp.UTC().Format(time.RFC3339)})
	})
	s.exp = time.AfterFunc(max(time.Until(exp), 0), func() {
		s.send(map[string]any{"event": "token_expired"})
		s.close(CloseTokenInvalid, "token expired")
	})
	s.mu.Unlock()
	s.send(map[string]any{"event": "auth_success", "mailbox": claims.Mailbox})
	if first {
		wctx, cancel := context.WithCancel(context.Background())
		s.cancel = cancel
		s.done = make(chan struct{})
		go func() {
			defer close(s.done)
			err := s.a.webmail.Watch(wctx, claims.Mailbox, func(ev webmail.Event) { s.send(ev) })
			if err != nil && wctx.Err() == nil {
				msg := "mail unavailable"
				if errors.Is(err, webmail.ErrAuth) {
					msg = "master login rejected"
				} else if errors.Is(err, webmail.ErrNotConfigured) {
					msg = "webmail not configured"
				}
				s.send(map[string]any{"event": "error", "message": msg})
				s.close(CloseMailUnavailable, msg)
			}
		}()
	}
	return true
}

func (s *wmSession) run() {
	defer s.cleanup()
	ping := time.NewTicker(s.a.opt.PingInterval)
	stopPing := make(chan struct{})
	defer close(stopPing)
	go func() {
		defer ping.Stop()
		for {
			select {
			case <-stopPing:
				return
			case <-ping.C:
				s.wmu.Lock()
				err := s.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(10*time.Second))
				s.wmu.Unlock()
				if err != nil {
					_ = s.conn.Close()
					return
				}
			}
		}
	}()
	s.conn.SetReadLimit(64 * 1024)
	_ = s.conn.SetReadDeadline(time.Now().Add(s.a.opt.AuthTimeout))
	authed := func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.mailbox != "" && !s.closed
	}
	s.conn.SetPongHandler(func(string) error {
		if authed() {
			_ = s.conn.SetReadDeadline(time.Now().Add(3 * s.a.opt.PingInterval))
		}
		return nil
	})
	for {
		_, data, err := s.conn.ReadMessage()
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() && !authed() {
				s.close(CloseAuthTimeout, "no auth within 10 s")
			}
			return
		}
		var in struct {
			Event string `json:"event"`
			Token string `json:"token"`
		}
		if err := json.Unmarshal(data, &in); err != nil {
			s.send(map[string]any{"event": "error", "message": "invalid JSON"})
			continue
		}
		switch in.Event {
		case "auth":
			if s.auth(in.Token) && authed() {
				_ = s.conn.SetReadDeadline(time.Now().Add(3 * s.a.opt.PingInterval))
			}
		default:
			if !authed() {
				s.close(CloseTokenInvalid, "send auth first")
				continue
			}
			s.send(map[string]any{"event": "error", "message": "unknown event"})
		}
	}
}

func (s *wmSession) cleanup() {
	s.mu.Lock()
	if s.warn != nil {
		s.warn.Stop()
	}
	if s.exp != nil {
		s.exp.Stop()
	}
	s.closed = true
	s.mu.Unlock()
	if s.cancel != nil {
		s.cancel()
		<-s.done // IMAP-verbinding van Watch is dicht
	}
	s.a.wsMu.Lock()
	delete(s.a.wmConn, s)
	s.a.wsMu.Unlock()
	_ = s.conn.Close()
}
