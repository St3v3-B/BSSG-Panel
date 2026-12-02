package proxy

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestReloadPostsSameConfigWithMustRevalidate(t *testing.T) {
	cfg := `{"admin":{"listen":"unix//x"},"apps":{"http":{"servers":{"panel":{"routes":[]}}}}}`
	var cache, body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/config/":
			_, _ = io.WriteString(w, cfg)
		case r.Method == http.MethodPost && r.URL.Path == "/load":
			b, _ := io.ReadAll(r.Body)
			cache, body = r.Header.Get("Cache-Control"), string(b)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	c, err := NewCaddyWithOptions(Config{AdminURL: srv.URL}, CaddyOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	if cache != "must-revalidate" || body != cfg {
		t.Fatalf("reload: cache=%q body=%q", cache, body)
	}
}

func TestReloadRefusesEmptyConfig(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/load" {
			t.Error("must not load an empty config")
		}
		_, _ = io.WriteString(w, "null")
	}))
	defer srv.Close()
	c, _ := NewCaddyWithOptions(Config{AdminURL: srv.URL}, CaddyOptions{})
	if err := c.Reload(context.Background()); err == nil {
		t.Fatal("expected error")
	}
}

func TestReloadErrorStatus(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/load" {
			http.Error(w, `{"secret":"token"}`, http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(w, `{"apps":{}}`)
	}))
	defer srv.Close()
	c, _ := NewCaddyWithOptions(Config{AdminURL: srv.URL}, CaddyOptions{})
	err := c.Reload(context.Background())
	if err == nil || strings.Contains(err.Error(), "token") {
		t.Fatalf("err = %v", err)
	}
}
