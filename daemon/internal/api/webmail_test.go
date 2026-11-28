package api

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"panel/daemon/internal/auth"
	"panel/daemon/internal/panel"
	"panel/daemon/internal/testpanel"
	"panel/daemon/internal/webmail"
	"panel/daemon/internal/webmail/webmailtest"
)

const wmBox = "jan@panel.test"

type wmEnv struct {
	h    http.Handler
	srv  *httptest.Server
	imap *webmailtest.IMAP
	smtp *webmailtest.SMTP
	tp   *testpanel.Panel
}

func webmailAPI(t *testing.T) *wmEnv {
	t.Helper()
	cert, pool := webmailtest.Cert(t)
	im := webmailtest.StartIMAP(t, cert)
	sm := webmailtest.StartSMTP(t, cert)
	im.AddMailbox(t, wmBox)
	svc := webmail.New(webmail.Config{
		Hostname:       func() string { return webmailtest.Hostname },
		MasterPassword: func() string { return webmailtest.MasterPassword },
		IMAPAddr:       im.Addr, SubmissionAddr: sm.Addr, TLSConfig: &tls.Config{RootCAs: pool},
		StatusInterval: 200 * time.Millisecond,
	}, webmailtest.NewExec(), nil)
	t.Cleanup(svc.Close)
	tp := testpanel.New("tok", "node1.test")
	t.Cleanup(tp.Close)
	v := auth.NewVerifier(panel.New(tp.URL, "tok", nil).JWKS, "node1.test")
	a := New(Options{NodeToken: "tok", AllowedOrigins: []string{"https://panel.test"}, AuthTimeout: 2 * time.Second},
		nil, nil, v, func(context.Context) SystemInfo { return SystemInfo{} }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	a.SetWebmail(svc)
	h := a.Handler()
	srv := httptest.NewServer(h)
	t.Cleanup(func() { a.CloseAll(); srv.Close() })
	return &wmEnv{h: h, srv: srv, imap: im, smtp: sm, tp: tp}
}

func TestWebmailNotLocal(t *testing.T) {
	a := New(Options{NodeToken: "tok"}, nil, nil, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	h := a.Handler()
	for _, p := range []string{"/api/webmail/folders?mailbox=" + wmBox, "/api/webmail/ws"} {
		if w := do(h, "GET", p, "", "tok"); w.Code != 404 || !strings.Contains(w.Body.String(), "not_local") {
			t.Fatalf("%s: %d %s", p, w.Code, w.Body)
		}
	}
}

func TestWebmailREST(t *testing.T) {
	e := webmailAPI(t)
	q := "?mailbox=" + url.QueryEscape(wmBox)
	if w := do(e.h, "GET", "/api/webmail/folders"+q, "", ""); w.Code != 401 {
		t.Fatalf("no token: %d", w.Code)
	}
	w := do(e.h, "GET", "/api/webmail/folders"+q, "", "tok")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"special_use":"\\Sent"`) {
		t.Fatalf("folders %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "GET", "/api/webmail/folders?mailbox=x*y@panel.test", "", "tok"); w.Code != 400 {
		t.Fatalf("bad mailbox %d", w.Code)
	}
	uid := e.imap.Deliver(t, wmBox, "INBOX", "From: a@node1.test\nTo: jan@panel.test\nSubject: Hoi\nMessage-ID: <x1@node1.test>\nContent-Type: multipart/mixed; boundary=B\n\n--B\nContent-Type: text/plain\n\nTekst\n--B\nContent-Type: text/html; name=evil.html\nContent-Disposition: attachment; filename=evil.html\n\n<script>alert(1)</script>\n--B--\n")
	w = do(e.h, "GET", "/api/webmail/messages"+q+"&folder=INBOX&limit=10", "", "tok")
	var list webmail.MessageList
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &list) != nil || len(list.Items) != 1 || list.Items[0].Preview != "Tekst" {
		t.Fatalf("messages %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "GET", "/api/webmail/messages"+q+"&folder=INBOX&limit=500", "", "tok"); w.Code != 400 {
		t.Fatalf("limit %d", w.Code)
	}
	if w := do(e.h, "GET", "/api/webmail/messages"+q+"&folder=*", "", "tok"); w.Code != 400 {
		t.Fatalf("wildcard folder %d", w.Code)
	}
	if w := do(e.h, "GET", "/api/webmail/messages"+q+"&folder=Nope", "", "tok"); w.Code != 404 {
		t.Fatalf("missing folder %d %s", w.Code, w.Body)
	}
	w = do(e.h, "GET", "/api/webmail/message"+q+"&folder=INBOX&uid="+strconv.FormatUint(uint64(uid), 10), "", "tok")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"part":"2"`) {
		t.Fatalf("message %d %s", w.Code, w.Body)
	}
	w = do(e.h, "GET", "/api/webmail/attachment"+q+"&folder=INBOX&uid="+strconv.FormatUint(uint64(uid), 10)+"&part=2", "", "tok")
	if w.Code != 200 || w.Body.String() != "<script>alert(1)</script>" || w.Header().Get("Content-Disposition") != "attachment; filename=evil.html" ||
		!strings.Contains(w.Header().Get("Content-Security-Policy"), "sandbox") || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("attachment %d %v %q", w.Code, w.Header(), w.Body)
	}
	if w := do(e.h, "GET", "/api/webmail/attachment"+q+"&folder=INBOX&uid=1&part=1..2", "", "tok"); w.Code != 400 {
		t.Fatalf("bad part %d", w.Code)
	}
	body := `{"mailbox":"` + wmBox + `","folder":"INBOX","uids":[` + strconv.FormatUint(uint64(uid), 10) + `],"add":["\\Seen"]}`
	if w := do(e.h, "POST", "/api/webmail/flags", body, "tok"); w.Code != 204 {
		t.Fatalf("flags %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "POST", "/api/webmail/learn", `{"mailbox":"`+wmBox+`","folder":"INBOX","uids":[`+strconv.FormatUint(uint64(uid), 10)+`],"as":"ham"}`, "tok"); w.Code != 204 {
		t.Fatalf("learn %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "POST", "/api/webmail/move", `{"mailbox":"`+wmBox+`","folder":"INBOX","uids":[`+strconv.FormatUint(uint64(uid), 10)+`],"to":"Junk"}`, "tok"); w.Code != 204 {
		t.Fatalf("move %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "POST", "/api/webmail/folders", `{"mailbox":"`+wmBox+`","name":"Klanten"}`, "tok"); w.Code != 204 {
		t.Fatalf("create %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "POST", "/api/webmail/folders/rename", `{"mailbox":"`+wmBox+`","name":"Klanten","new_name":"Klanten2"}`, "tok"); w.Code != 204 {
		t.Fatalf("rename %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "DELETE", "/api/webmail/folders"+q+"&name=Klanten2", "", "tok"); w.Code != 204 {
		t.Fatalf("delete folder %d %s", w.Code, w.Body)
	}
	w = do(e.h, "POST", "/api/webmail/send", `{"mailbox":"`+wmBox+`","from":"`+wmBox+`","to":["piet@node1.test"],"subject":"Hoi","text":"x","save_sent":true}`, "tok")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"message_id"`) || len(e.smtp.Messages()) != 1 {
		t.Fatalf("send %d %s", w.Code, w.Body)
	}
	e.smtp.RejectRcpt = "piet@node1.test"
	if w := do(e.h, "POST", "/api/webmail/send", `{"mailbox":"`+wmBox+`","to":[{"address":"piet@node1.test"}],"text":"x"}`, "tok"); w.Code != 502 || !strings.Contains(w.Body.String(), "smtp_error") {
		t.Fatalf("send rejected %d %s", w.Code, w.Body)
	}
	w = do(e.h, "POST", "/api/webmail/draft", `{"mailbox":"`+wmBox+`","subject":"c","text":"x"}`, "tok")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"uid":`) {
		t.Fatalf("draft %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "PUT", "/api/webmail/vacation"+q, `{"enabled":true,"subject":"Weg","body":"Tot later"}`, "tok"); w.Code != 204 {
		t.Fatalf("put vacation %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "GET", "/api/webmail/vacation"+q, "", "tok"); w.Code != 200 || !strings.Contains(w.Body.String(), `"enabled":true`) {
		t.Fatalf("get vacation %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "DELETE", "/api/webmail/vacation"+q, "", "tok"); w.Code != 204 {
		t.Fatalf("delete vacation %d %s", w.Code, w.Body)
	}
	if w := do(e.h, "POST", "/api/webmail/delete", `{"mailbox":"`+wmBox+`","folder":"Junk","uids":[1]}`, "tok"); w.Code != 204 {
		t.Fatalf("delete %d %s", w.Code, w.Body)
	}
}

func wmDial(t *testing.T, e *wmEnv, origin string) *websocket.Conn {
	t.Helper()
	h := http.Header{}
	if origin != "" {
		h.Set("Origin", origin)
	}
	c, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(e.srv.URL, "http")+"/api/webmail/ws", h)
	if err != nil {
		if resp != nil {
			t.Fatalf("dial: %v (%d)", err, resp.StatusCode)
		}
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func wmRead(t *testing.T, c *websocket.Conn, pred func(map[string]any) bool) map[string]any {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		_, b, err := c.ReadMessage()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		var m map[string]any
		_ = json.Unmarshal(b, &m)
		if pred(m) {
			return m
		}
	}
}

func closeCode(t *testing.T, c *websocket.Conn) int {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		if _, _, err := c.ReadMessage(); err != nil {
			if ce, ok := err.(*websocket.CloseError); ok {
				return ce.Code
			}
			t.Fatalf("not a close: %v", err)
		}
	}
}

func TestWebmailWebsocket(t *testing.T) {
	e := webmailAPI(t)
	tok := func(o testpanel.TokenOpts) string {
		o.Purpose = "webmail"
		if o.Mailbox == "" {
			o.Mailbox = wmBox
		}
		return e.tp.Sign(o)
	}
	// Origin van de webmail toegestaan, een andere niet.
	h := http.Header{"Origin": {"https://evil.test"}}
	if _, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(e.srv.URL, "http")+"/api/webmail/ws", h); err == nil || resp.StatusCode != 403 {
		t.Fatalf("evil origin: %v", err)
	}

	c := wmDial(t, e, "https://"+webmailtest.Hostname)
	first := tok(testpanel.TokenOpts{JTI: "wm-1"})
	_ = c.WriteJSON(map[string]string{"event": "auth", "token": first})
	ok := wmRead(t, c, func(m map[string]any) bool { return m["event"] == "auth_success" })
	if ok["mailbox"] != wmBox {
		t.Fatalf("%v", ok)
	}
	wmRead(t, c, func(m map[string]any) bool { return m["event"] == "folder_counts" && m["folder"] == "INBOX" })

	uid := e.imap.Deliver(t, wmBox, "INBOX", "From: a@node1.test\nSubject: live\n\nhoi\n")
	nm := wmRead(t, c, func(m map[string]any) bool { return m["event"] == "new_mail" })
	if nm["folder"] != "INBOX" || nm["uid"] != float64(uid) {
		t.Fatalf("new_mail %v", nm)
	}
	// Token-refresh met een nieuw token van dezelfde mailbox.
	_ = c.WriteJSON(map[string]string{"event": "auth", "token": tok(testpanel.TokenOpts{JTI: "wm-2"})})
	wmRead(t, c, func(m map[string]any) bool { return m["event"] == "auth_success" })
	// Een token van een andere mailbox sluit de verbinding.
	_ = c.WriteJSON(map[string]string{"event": "auth", "token": tok(testpanel.TokenOpts{JTI: "wm-3", Mailbox: "piet@panel.test"})})
	if code := closeCode(t, c); code != CloseTokenInvalid {
		t.Fatalf("other mailbox: %d", code)
	}

	// Hergebruikt token (jti) geweigerd.
	c2 := wmDial(t, e, "")
	_ = c2.WriteJSON(map[string]string{"event": "auth", "token": first})
	if code := closeCode(t, c2); code != CloseTokenInvalid {
		t.Fatalf("reused jti: %d", code)
	}
	// Server-token (console) geweigerd.
	c3 := wmDial(t, e, "")
	_ = c3.WriteJSON(map[string]string{"event": "auth", "token": e.tp.Sign(testpanel.TokenOpts{Server: "0b7c2d1e-1111-4222-8333-444455556666", Permissions: []string{"console.read"}})})
	if code := closeCode(t, c3); code != CloseTokenInvalid {
		t.Fatalf("server token: %d", code)
	}
	// Geen auth binnen de tijd.
	c4 := wmDial(t, e, "")
	if code := closeCode(t, c4); code != CloseAuthTimeout {
		t.Fatalf("auth timeout: %d", code)
	}
	// Verlopen token: token_expired en 4001.
	c5 := wmDial(t, e, "")
	_ = c5.WriteJSON(map[string]string{"event": "auth", "token": tok(testpanel.TokenOpts{JTI: "wm-5", TTL: 2 * time.Second})})
	wmRead(t, c5, func(m map[string]any) bool { return m["event"] == "auth_success" })
	wmRead(t, c5, func(m map[string]any) bool { return m["event"] == "token_expired" })
	if code := closeCode(t, c5); code != CloseTokenInvalid {
		t.Fatalf("expired: %d", code)
	}
}
