package api

import (
	"io"
	"log/slog"
	"strings"
	"testing"

	"panel/daemon/internal/mail"
)

func TestMailSecurityEndpoints(t *testing.T) {
	h, fd := mailAPI(t, "mail.panel.test")
	for _, c := range []struct{ method, path string }{{"PUT", "/api/mail/ratelimits"}, {"PUT", "/api/mail/postscreen"}, {"PUT", "/api/mail/relay"}, {"POST", "/api/mail/relay/test"}} {
		if w := do(h, c.method, c.path, "{}", ""); w.Code != 401 {
			t.Fatalf("%s %s without token: %d", c.method, c.path, w.Code)
		}
	}
	// panel-rspamd draait niet in deze fake.
	if w := do(h, "PUT", "/api/mail/ratelimits", `{"default":{"hour":100,"day":500},"mailboxes":[{"address":"a@panel.test","hour":1,"day":2}]}`, "tok"); w.Code != 409 {
		t.Fatal(w.Code, w.Body)
	}
	if w := do(h, "PUT", "/api/mail/ratelimits", `{"mailboxes":[{"address":"geen adres","hour":1,"day":2}]}`, "tok"); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
	if w := do(h, "PUT", "/api/mail/postscreen", `{"allow":["198.51.100.0/24"],"deny":["192.0.2.66"]}`, "tok"); w.Code != 204 {
		t.Fatal(w.Code, w.Body)
	}
	if !strings.Contains(fd.Files["panel-postfix"][mail.PostscreenFile], "192.0.2.66/32 reject\n198.51.100.0/24 permit\n") {
		t.Fatalf("%q", fd.Files["panel-postfix"][mail.PostscreenFile])
	}
	if w := do(h, "PUT", "/api/mail/postscreen", `{"allow":["x"]}`, "tok"); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
	if w := do(h, "PUT", "/api/mail/relay", `{"enabled":true,"host":"smtp.relay.test","port":587,"security":"starttls","username":"u","password":"p"}`, "tok"); w.Code != 204 {
		t.Fatal(w.Code, w.Body)
	}
	if fd.Files["panel-postfix"][mail.RelayPasswdFile] != "[smtp.relay.test]:587 u:p\n" {
		t.Fatalf("%q", fd.Files["panel-postfix"][mail.RelayPasswdFile])
	}
	if w := do(h, "PUT", "/api/mail/relay", `{"enabled":true,"host":"smtp.relay.test","port":587,"security":"plain"}`, "tok"); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
	if w := do(h, "POST", "/api/mail/relay/test", `{"host":"bad host","port":587,"security":"starttls"}`, "tok"); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
}

func TestMailSecurityNotLocal(t *testing.T) {
	a := New(Options{NodeToken: "tok"}, nil, nil, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if w := do(a.Handler(), "PUT", "/api/mail/relay", "{}", "tok"); w.Code != 404 || !strings.Contains(w.Body.String(), "not_local") {
		t.Fatal(w.Code, w.Body)
	}
}
