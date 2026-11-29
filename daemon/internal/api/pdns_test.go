package api

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"

	"panel/daemon/internal/pdns"
)

type fakePDNS struct {
	err   error
	calls []string
}

func (f *fakePDNS) Enable(context.Context) error  { f.calls = append(f.calls, "enable"); return f.err }
func (f *fakePDNS) Disable(context.Context) error { f.calls = append(f.calls, "disable"); return f.err }

func TestPDNSRoutes(t *testing.T) {
	a := New(Options{NodeToken: "tok"}, nil, nil, nil, func(context.Context) SystemInfo { return SystemInfo{} }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	h := a.Handler()
	if w := do(h, "POST", "/api/pdns/enable", "", "tok"); w.Code != 404 || !strings.Contains(w.Body.String(), "not_local") {
		t.Fatalf("without service: %d %s", w.Code, w.Body)
	}
	f := &fakePDNS{}
	a.SetPDNS(f)
	if w := do(h, "POST", "/api/pdns/enable", "", "wrong"); w.Code != 401 {
		t.Fatalf("bad token: %d", w.Code)
	}
	if w := do(h, "POST", "/api/pdns/enable", "", "tok"); w.Code != 204 {
		t.Fatalf("enable: %d %s", w.Code, w.Body)
	}
	if w := do(h, "POST", "/api/pdns/disable", "", "tok"); w.Code != 204 {
		t.Fatalf("disable: %d %s", w.Code, w.Body)
	}
	if strings.Join(f.calls, ",") != "enable,disable" {
		t.Fatal(f.calls)
	}
	for err, code := range map[error]string{fmt.Errorf("%w: x", pdns.ErrNotConfigured): "dns_not_configured", fmt.Errorf("%w: x", pdns.ErrPortInUse): "port_53_in_use"} {
		f.err = err
		if w := do(h, "POST", "/api/pdns/enable", "", "tok"); w.Code != 409 || !strings.Contains(w.Body.String(), code) {
			t.Fatalf("%v: %d %s", err, w.Code, w.Body)
		}
	}
}
