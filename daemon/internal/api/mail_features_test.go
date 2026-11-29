package api

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"panel/daemon/proxy"
)

func TestMailFeatureRoutes(t *testing.T) {
	h, fd := mailAPI(t, "mail.panel.test")
	// Lijsten: panel-rspamd staat in mailAPI op "exited" → 409.
	if w := do(h, "PUT", "/api/mail/lists", `{"lists":[{"address":"team@klant.test","members":["a@klant.test"]}]}`, "tok"); w.Code != 409 {
		t.Fatalf("lists without rspamd %d %s", w.Code, w.Body)
	}
	if w := do(h, "PUT", "/api/mail/lists", `{}`, "tok"); w.Code != 400 {
		t.Fatalf("lists missing %d", w.Code)
	}
	if w := do(h, "PUT", "/api/mail/lists", `{"lists":[]}`, ""); w.Code != 401 {
		t.Fatalf("auth %d", w.Code)
	}
	// Mappen en ACL (doveadm via de fake: -f geeft quota-json, dus een lege lijst mappen).
	if w := do(h, "GET", "/api/mail/mailboxes/info@klant.test/folders", "", "tok"); w.Code != 200 || !strings.Contains(w.Body.String(), `"folders"`) {
		t.Fatalf("folders %d %s", w.Code, w.Body)
	}
	if w := do(h, "GET", "/api/mail/mailboxes/bad..x@klant.test/folders", "", "tok"); w.Code != 400 {
		t.Fatalf("bad address %d", w.Code)
	}
	if w := do(h, "PUT", "/api/mail/mailboxes/info@klant.test/acl", `{"members":[{"address":"a@klant.test","rights":"root"}]}`, "tok"); w.Code != 400 {
		t.Fatalf("bad rights %d", w.Code)
	}
	if w := do(h, "PUT", "/api/mail/mailboxes/info@klant.test/acl", `{"members":[{"address":"a@klant.test","rights":"read"}]}`, "tok"); w.Code != 204 {
		t.Fatalf("acl %d %s", w.Code, w.Body)
	}
	recalc := false
	for _, c := range fd.Calls() {
		if strings.Join(c.Argv, " ") == "doveadm acl recalc -u info@klant.test" {
			recalc = true
		}
	}
	if !recalc {
		t.Fatal("no acl recalc")
	}
	// Taken: onbekend, ongeldig verzoek.
	if w := do(h, "GET", "/api/mail/backups/5", "", "tok"); w.Code != 404 {
		t.Fatalf("unknown job %d", w.Code)
	}
	if w := do(h, "PUT", "/api/mail/backups/x", `{}`, "tok"); w.Code != 400 {
		t.Fatalf("bad id %d", w.Code)
	}
	if w := do(h, "PUT", "/api/mail/backups/5", `{"s3":{"endpoint":"s3.test","bucket":"b"},"items":[]}`, "tok"); w.Code != 400 {
		t.Fatalf("no items %d %s", w.Code, w.Body)
	}
	if w := do(h, "PUT", "/api/mail/restores/5", `{"s3":{"endpoint":"s3.test","bucket":"b"},"address":"a@klant.test","key":"k.tar.zst","sha256":"x","size":1}`, "tok"); w.Code != 400 {
		t.Fatalf("bad sha %d", w.Code)
	}
	// Import zonder engine (fake): 404 not_local.
	if w := do(h, "PUT", "/api/mail/imports/5", `{"address":"a@klant.test","host":"imap.old.test","port":993,"security":"ssl","username":"u","password":"p","dest_password":"`+strings.Repeat("a", 40)+`"}`, "tok"); w.Code != 404 {
		t.Fatalf("import without engine %d %s", w.Code, w.Body)
	}
	if w := do(h, "DELETE", "/api/mail/imports/5", "", "tok"); w.Code != 404 {
		t.Fatalf("cancel unknown %d", w.Code)
	}
	// DAV.
	w := do(h, "GET", "/api/mail/dav", "", "tok")
	var st map[string]bool
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &st) != nil || st["enabled"] || st["running"] {
		t.Fatalf("dav %d %s", w.Code, w.Body)
	}
	if w := do(h, "POST", "/api/mail/dav", `{}`, "tok"); w.Code != 400 {
		t.Fatalf("dav body %d", w.Code)
	}
	// TLS-RPT: lege map.
	if w := do(h, "GET", "/api/mail/tlsrpt/reports?limit=999", "", "tok"); w.Code != 400 {
		t.Fatalf("limit %d", w.Code)
	}
	if w := do(h, "POST", "/api/mail/tlsrpt/reports/ack", `{"ids":["/etc/passwd"]}`, "tok"); w.Code != 400 {
		t.Fatalf("ack %d", w.Code)
	}
}

func TestMailAutoconfigMTASTS(t *testing.T) {
	r, fake := autoconfigRoutes(t, t.TempDir())
	ctx := context.Background()
	if err := r.SetMailConfig(ctx, MailAutoconfig{Domains: []string{"klant.test", "panel.test"}, MTASTS: []string{"klant.test"}}); err != nil {
		t.Fatal(err)
	}
	hosts := map[string]bool{}
	for _, rt := range fake.Routes() {
		hosts[rt.Host] = true
	}
	if !hosts["mta-sts.klant.test"] || hosts["mta-sts.panel.test"] || !hosts["autoconfig.panel.test"] {
		t.Fatalf("%v", hosts)
	}
	if err := r.SetMailConfig(ctx, MailAutoconfig{Domains: []string{"klant.test"}, MTASTS: []string{"*.other.test"}}); err == nil {
		t.Fatal("invalid mta_sts domain accepted")
	}
	// Alleen MTA-STS (geen autoconfig) kan ook.
	if err := r.SetMailConfig(ctx, MailAutoconfig{Domains: []string{}, MTASTS: []string{"sts-only.test"}}); err != nil {
		t.Fatal(err)
	}
	if h := hostsOf(fake.Routes()); strings.Join(h, ",") != "mta-sts.sts-only.test" {
		t.Fatalf("%v", h)
	}
	if err := r.SetMailConfig(ctx, MailAutoconfig{Domains: []string{"klant.test"}}); err != nil {
		t.Fatal(err)
	}
	for _, rt := range fake.Routes() {
		if rt.Host == "mta-sts.klant.test" {
			t.Fatal("mta-sts route not removed")
		}
	}
	if c := r.MailConfig(); len(c.MTASTS) != 0 || len(c.Domains) != 1 {
		t.Fatalf("%+v", c)
	}
	var _ proxy.Route
}
