package api

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"panel/daemon/internal/server"
	"panel/daemon/proxy"
)

func autoconfigRoutes(t *testing.T, dir string) (*Routes, *proxy.Fake) {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	fake := proxy.NewFake()
	mgr := server.NewManager(server.Config{DataDir: dir}, nil, nil, log)
	r, err := NewRoutes(filepath.Join(dir, "routes.json"), fake, mgr, log)
	if err != nil {
		t.Fatal(err)
	}
	r.SetMailAutoconfig(true)
	return r, fake
}

func hostsOf(rs []proxy.Route) []string {
	out := make([]string, 0, len(rs))
	for _, r := range rs {
		out = append(out, r.Host)
	}
	sort.Strings(out)
	return out
}

func TestMailAutoconfigRoutes(t *testing.T) {
	dir := t.TempDir()
	r, fake := autoconfigRoutes(t, dir)
	ctx := context.Background()

	if err := r.SetMailDomains(ctx, []string{"Klant.Test.", "panel.test"}); err != nil {
		t.Fatal(err)
	}
	want := []string{"autoconfig.klant.test", "autoconfig.panel.test", "autodiscover.klant.test", "autodiscover.panel.test"}
	if got := hostsOf(fake.Routes()); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("routes %v", got)
	}
	for _, rt := range fake.Routes() {
		if rt.Upstream.Dial != MailAutoconfigUpstream || rt.Upstream.Network != "" || rt.ServerUUID != "" {
			t.Fatalf("upstream %+v", rt)
		}
	}
	if got := r.MailDomains(); strings.Join(got, ",") != "klant.test,panel.test" {
		t.Fatalf("domains %v", got)
	}

	// Ongeldig of dubbel: fout, er verandert niets.
	for _, bad := range [][]string{{"klant.test", "KLANT.test"}, {"*.klant.test"}, {"localhost"}, {"a b.test"}, {strings.Repeat("a", 250) + ".test"}} {
		if err := r.SetMailDomains(ctx, bad); err == nil {
			t.Fatalf("%v accepted", bad)
		}
	}
	if len(fake.Routes()) != 4 {
		t.Fatalf("changed after bad input: %v", hostsOf(fake.Routes()))
	}

	// Een website op autoconfig.node1.test gaat voor: de mailroute raakt hem niet aan.
	port := 8080
	r.mu.Lock()
	r.routes["autoconfig.node1.test"] = Route{Host: "autoconfig.node1.test", ServerUUID: "0b7c2d1e-1111-4222-8333-000000000001", Port: &port}
	r.mu.Unlock()
	site := proxy.Route{Host: "autoconfig.node1.test", Upstream: proxy.Upstream{Container: "panel-site", Port: 8080}}
	_ = fake.SetRoute(ctx, site)

	if err := r.SetMailDomains(ctx, []string{"node1.test"}); err != nil {
		t.Fatal(err)
	}
	got := map[string]proxy.Route{}
	for _, rt := range fake.Routes() {
		got[rt.Host] = rt
	}
	if len(got) != 2 || got["autoconfig.node1.test"].Upstream.Container != "panel-site" || got["autodiscover.node1.test"].Upstream.Dial != MailAutoconfigUpstream {
		t.Fatalf("after replace: %+v", got)
	}
	// All (Sync) geeft de eigen route, niet de mailroute.
	for _, rt := range r.All() {
		if rt.Host == "autoconfig.node1.test" && rt.Upstream.Dial != "" {
			t.Fatalf("All: mail route wins over own route")
		}
	}

	// Website weg: de mailroute komt terug.
	r.mu.Lock()
	delete(r.routes, "autoconfig.node1.test")
	r.mu.Unlock()
	_ = fake.RemoveRoute(ctx, "autoconfig.node1.test")
	r.restoreMail(ctx, []string{"autoconfig.node1.test", "www.node1.test"})
	got = map[string]proxy.Route{}
	for _, rt := range fake.Routes() {
		got[rt.Host] = rt
	}
	if len(got) != 2 || got["autoconfig.node1.test"].Upstream.Dial != MailAutoconfigUpstream {
		t.Fatalf("after restore: %+v", got)
	}

	// Bewaard en opnieuw geladen.
	b, err := os.ReadFile(filepath.Join(dir, "mail-autoconfig.json"))
	if err != nil {
		t.Fatal(err)
	}
	var saved MailAutoconfig
	if json.Unmarshal(b, &saved) != nil || len(saved.Domains) != 1 || saved.Domains[0] != "node1.test" {
		t.Fatalf("saved %s", b)
	}
	r2, _ := autoconfigRoutes(t, dir)
	if hs := hostsOf(r2.All()); strings.Join(hs, ",") != "autoconfig.node1.test,autodiscover.node1.test" {
		t.Fatalf("reloaded %v", hs)
	}

	// Lege set: alles weg.
	if err := r.SetMailDomains(ctx, []string{}); err != nil || len(fake.Routes()) != 0 {
		t.Fatalf("empty: %v %v", err, hostsOf(fake.Routes()))
	}
}

func TestMailAutoconfigOff(t *testing.T) {
	r, fake := autoconfigRoutes(t, t.TempDir())
	r.SetMailAutoconfig(false) // HTTP_MODE npm/relay: wel bewaren, niet routeren
	if err := r.SetMailDomains(context.Background(), []string{"klant.test"}); err != nil {
		t.Fatal(err)
	}
	if len(fake.Routes()) != 0 || len(r.All()) != 0 {
		t.Fatalf("routed while off: %v", hostsOf(fake.Routes()))
	}
	if d := r.MailDomains(); len(d) != 1 {
		t.Fatalf("not saved: %v", d)
	}
}

func TestMailAutoconfigAPI(t *testing.T) {
	dir := t.TempDir()
	r, fake := autoconfigRoutes(t, dir)
	a := New(Options{NodeToken: "tok"}, nil, r, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if w := do(a.Handler(), "GET", "/api/mail/autoconfig", "", "tok"); w.Code != 404 {
		t.Fatalf("without mail: %d", w.Code) // niet de lokale node
	}
	a.SetMail(stubMail{}) // alleen aanwezig: de autoconfig-endpoints gebruiken de mailbeheerder niet
	h2 := a.Handler()
	if w := do(h2, "PUT", "/api/mail/autoconfig", `{"domains":["klant.test"]}`, "wrong"); w.Code != 401 {
		t.Fatalf("token: %d", w.Code)
	}
	if w := do(h2, "PUT", "/api/mail/autoconfig", `{}`, "tok"); w.Code != 400 {
		t.Fatalf("missing domains: %d", w.Code)
	}
	if w := do(h2, "PUT", "/api/mail/autoconfig", `{"domains":["klant.test","bad_name"]}`, "tok"); w.Code != 400 || len(fake.Routes()) != 0 {
		t.Fatalf("bad: %d %v", w.Code, fake.Routes())
	}
	if w := do(h2, "PUT", "/api/mail/autoconfig", `{"domains":["klant.test"]}`, "tok"); w.Code != 204 || len(fake.Routes()) != 2 {
		t.Fatalf("put: %d %s", w.Code, w.Body)
	}
	if w := do(h2, "GET", "/api/mail/autoconfig", "", "tok"); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"domains":["klant.test"]}` {
		t.Fatalf("get: %d %s", w.Code, w.Body)
	}
}

type stubMail struct{ Mail }
