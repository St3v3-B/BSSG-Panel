package api

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"testing"
	"time"

	"panel/daemon/internal/agecrypt"
	"panel/daemon/internal/paneldr"
)

func TestPanelBackupEndpoints(t *testing.T) {
	a := New(Options{NodeToken: "tok"}, nil, nil, nil, func(context.Context) SystemInfo { return SystemInfo{} }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	h := a.Handler()
	// Zonder service (remote node): 404 not_local.
	if w := do(h, "GET", "/api/panel-backups/1", "", "tok"); w.Code != 404 || !json.Valid(w.Body.Bytes()) {
		t.Fatalf("not local: %d %s", w.Code, w.Body)
	}
	block := make(chan struct{})
	a.SetPanelBackups(&paneldr.Service{TmpDir: t.TempDir(), Run: func(ctx context.Context, stdout, stderr io.Writer, _ string, _ paneldr.Request) error {
		select {
		case <-block:
		case <-ctx.Done():
		}
		return ctx.Err()
	}})
	h = a.Handler()
	if w := do(h, "PUT", "/api/panel-backups/1", `{}`, ""); w.Code != 401 {
		t.Fatalf("no token: %d", w.Code)
	}
	if w := do(h, "PUT", "/api/panel-backups/x", `{}`, "tok"); w.Code != 400 {
		t.Fatalf("bad id: %d", w.Code)
	}
	if w := do(h, "PUT", "/api/panel-backups/1", `{"key":"k.age","recipient":"nope"}`, "tok"); w.Code != 400 {
		t.Fatalf("bad request: %d %s", w.Code, w.Body)
	}
	_, rec, _ := agecrypt.Generate()
	// S3-endpoint dat verbindingen aanneemt maar nooit antwoordt: de upload hangt tot hij afgebroken wordt.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()
	body := `{"s3":{"endpoint":"http://` + ln.Addr().String() + `","bucket":"panel-test","region":"us-east-1","access_key":"a","secret_key":"s","path_style":true},"key":"panel-backups/a.tar.zst.age","recipient":"` + rec + `"}`
	if w := do(h, "PUT", "/api/panel-backups/1", body, "tok"); w.Code != 202 {
		t.Fatalf("start: %d %s", w.Code, w.Body)
	}
	if w := do(h, "PUT", "/api/panel-backups/2", body, "tok"); w.Code != 409 {
		t.Fatalf("second: %d", w.Code)
	}
	w := do(h, "GET", "/api/panel-backups/1", "", "tok")
	var st paneldr.Status
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &st) != nil || st.State != "running" || st.ID != 1 {
		t.Fatalf("status %d %s", w.Code, w.Body)
	}
	if w := do(h, "DELETE", "/api/panel-backups/1", "", "tok"); w.Code != 204 {
		t.Fatalf("cancel: %d", w.Code)
	}
	for i := 0; i < 100; i++ {
		_ = json.Unmarshal(do(h, "GET", "/api/panel-backups/1", "", "tok").Body.Bytes(), &st)
		if st.State != "running" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if st.State != "cancelled" || st.FinishedAt == nil {
		t.Fatalf("after cancel: %+v", st)
	}
	if w := do(h, "GET", "/api/panel-backups/9", "", "tok"); w.Code != 404 {
		t.Fatalf("unknown: %d", w.Code)
	}
	close(block)
}
