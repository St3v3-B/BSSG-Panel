package api

import (
	"io"
	"log/slog"
	"strings"
	"testing"
)

func TestMailQuarantineEndpoints(t *testing.T) {
	h, fd := mailAPI(t, "mail.panel.test")
	if w := do(h, "GET", "/api/mail/quarantine", "", ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	// De wachtrij van de fake heeft alleen een deferred bericht: geen quarantaine.
	if w := do(h, "GET", "/api/mail/quarantine", "", "tok"); w.Code != 200 || !strings.Contains(w.Body.String(), `"items":[]`) {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	for _, c := range []struct{ method, path string }{{"POST", "/api/mail/quarantine/ABCDEF12/release"}, {"DELETE", "/api/mail/quarantine/ABCDEF12"}, {"GET", "/api/mail/quarantine/ABCDEF12/preview"}} {
		if w := do(h, c.method, c.path, "", "tok"); w.Code != 404 || !strings.Contains(w.Body.String(), "not_found") {
			t.Fatalf("%s %s: %d %s", c.method, c.path, w.Code, w.Body)
		}
	}
	if w := do(h, "DELETE", "/api/mail/quarantine/ALL", "", "tok"); w.Code != 400 {
		t.Fatal(w.Code)
	}
	for _, c := range fd.Calls() {
		if c.Argv[0] == "postsuper" {
			t.Fatalf("postsuper on a non-held message: %v", c.Argv)
		}
	}
	if w := do(h, "POST", "/api/mail/quarantine/prune", `{"max_age_seconds":10,"max_bytes":10}`, "tok"); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
	if w := do(h, "POST", "/api/mail/quarantine/prune", `{"max_age_seconds":86400,"max_bytes":1073741824}`, "tok"); w.Code != 200 || !strings.Contains(w.Body.String(), `"deleted":[]`) {
		t.Fatal(w.Code, w.Body)
	}
	// panel-rspamd draait niet in deze fake.
	if w := do(h, "PUT", "/api/mail/quarantine/allowlist", `{"entries":[{"domain":"klant.test","sender":"a@voorbeeld.test"}]}`, "tok"); w.Code != 409 {
		t.Fatal(w.Code, w.Body)
	}
	if w := do(h, "PUT", "/api/mail/quarantine/allowlist", `{"entries":[{"domain":"klant.test","sender":"geen adres"}]}`, "tok"); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
	if w := do(h, "GET", "/api/mail/events?since=gisteren", "", "tok"); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := do(h, "GET", "/api/mail/events?limit=0", "", "tok"); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := do(h, "GET", "/api/mail/events", "", "tok"); w.Code != 200 || !strings.Contains(w.Body.String(), `"events":[]`) {
		t.Fatal(w.Code, w.Body)
	}
}

func TestMailQuarantineNotLocal(t *testing.T) {
	a := New(Options{NodeToken: "tok"}, nil, nil, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if w := do(a.Handler(), "GET", "/api/mail/events", "", "tok"); w.Code != 404 || !strings.Contains(w.Body.String(), "not_local") {
		t.Fatal(w.Code, w.Body)
	}
}
