package api

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"testing"

	"panel/daemon/internal/mcproto"
	"panel/daemon/internal/metrics"
	"panel/daemon/internal/server"
)

func metricsAPI(t *testing.T, allowPrivate bool) http.Handler {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	mgr := server.NewManager(server.Config{DataDir: t.TempDir()}, nil, nil, log)
	pct := 12.5
	a := New(Options{NodeToken: "tok", AllowPrivateProbe: allowPrivate}, mgr, nil, nil, func(context.Context) SystemInfo {
		return SystemInfo{Version: "1.2.3", CPUCount: 4, MemoryTotalBytes: 8 << 30, MemoryUsedBytes: 2 << 30, DiskTotalBytes: 100 << 30, DiskFreeBytes: 40 << 30, DockerVersion: "27.0", CPUUsedPct: &pct}
	}, log)
	a.SetMetricsExtra(func(m *metrics.Writer) { m.Gauge("panel_daemon_egress_enabled", "x", 1, nil) })
	return a.Handler()
}

func TestMetricsEndpoint(t *testing.T) {
	h := metricsAPI(t, false)
	// Zonder token: 401.
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, httptest.NewRequest("GET", "/api/metrics", nil))
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("zonder token: %d", rr.Code)
	}
	metrics.StatsTicks.Add(3)
	metrics.CaddySync(nil)
	rr = httptest.NewRecorder()
	req := httptest.NewRequest("GET", "/api/metrics", nil)
	req.Header.Set("Authorization", "Bearer tok")
	h.ServeHTTP(rr, req)
	if rr.Code != 200 || !strings.HasPrefix(rr.Header().Get("Content-Type"), "text/plain; version=0.0.4") {
		t.Fatalf("status %d %q", rr.Code, rr.Header().Get("Content-Type"))
	}
	body := rr.Body.String()
	for _, want := range []string{
		`panel_daemon_info{version="1.2.3",commit=""} 1`,
		"panel_node_cpu_used_percent 12.5",
		"panel_node_memory_total_bytes 8589934592",
		`panel_daemon_servers{state="online",type="game"} 0`,
		"# TYPE panel_daemon_stats_ticks_total counter",
		`panel_daemon_caddy_sync_total{result="ok"}`,
		"panel_daemon_caddy_sync_last_success_timestamp_seconds",
		`panel_daemon_websockets{kind="console"} 0`,
		"panel_daemon_egress_enabled 1",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("ontbreekt: %s\n%s", want, body)
		}
	}
	// Elke familie maar één keer HELP/TYPE.
	if strings.Count(body, "# TYPE panel_daemon_servers ") != 1 {
		t.Error("dubbele TYPE-regel")
	}
}

func probe(t *testing.T, h http.Handler, body string) ProbeResult {
	t.Helper()
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/uptime/probe", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer tok")
	h.ServeHTTP(rr, req)
	if rr.Code != 200 {
		t.Fatalf("probe %s: %d %s", body, rr.Code, rr.Body.String())
	}
	var r ProbeResult
	if err := json.Unmarshal(rr.Body.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestUptimeProbeBlocksPrivate(t *testing.T) {
	h := metricsAPI(t, false)
	for _, host := range []string{"127.0.0.1", "10.1.2.3", "192.168.1.1", "169.254.169.254", "localhost", "::1", "100.64.0.1", "192.0.2.10"} {
		r := probe(t, h, `{"kind":"tcp","host":"`+host+`","port":80,"timeout_ms":1000}`)
		if r.OK || r.Error == nil || !strings.Contains(*r.Error, "blocked") {
			t.Errorf("%s: niet geweigerd: %+v", host, r)
		}
	}
	rr := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/uptime/probe", strings.NewReader(`{"kind":"udp","host":"x.test","port":1}`))
	req.Header.Set("Authorization", "Bearer tok")
	h.ServeHTTP(rr, req)
	if rr.Code != 400 {
		t.Fatalf("onbekende soort: %d", rr.Code)
	}
	if isPublicAddr(netip.MustParseAddr("::ffff:10.0.0.1")) || !isPublicAddr(netip.MustParseAddr("1.1.1.1")) {
		t.Fatal("isPublicAddr")
	}
}

func TestUptimeProbeKinds(t *testing.T) {
	h := metricsAPI(t, true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" && r.Header.Get("User-Agent") != "" {
			w.WriteHeader(404) // een 4xx telt als bereikbaar
			return
		}
		w.WriteHeader(500)
	}))
	defer srv.Close()
	host, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	r := probe(t, h, `{"kind":"http","host":"`+host+`","port":`+port+`}`)
	if !r.OK || r.StatusCode == nil || *r.StatusCode != 404 {
		t.Fatalf("http: %+v", r)
	}
	r = probe(t, h, `{"kind":"tcp","host":"`+host+`","port":`+port+`}`)
	if !r.OK {
		t.Fatalf("tcp: %+v", r)
	}
	// Gesloten poort.
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	closed := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	r = probe(t, h, `{"kind":"tcp","host":"127.0.0.1","port":`+strconv.Itoa(closed)+`,"timeout_ms":2000}`)
	if r.OK || r.Error == nil {
		t.Fatalf("gesloten poort: %+v", r)
	}
	// Minecraft-ping tegen een minimale status-server.
	mc, _ := net.Listen("tcp", "127.0.0.1:0")
	defer mc.Close()
	go func() {
		for {
			c, err := mc.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				br := bufio.NewReader(c)
				if _, _, err := mcproto.ReadPacket(br, 1<<16); err != nil {
					return
				}
				if _, _, err := mcproto.ReadPacket(br, 1<<16); err != nil {
					return
				}
				_ = mcproto.WritePacket(c, 0, mcproto.AppendString(nil, `{"version":{"name":"1.21","protocol":767},"players":{"max":20,"online":1},"description":"x"}`))
			}(c)
		}
	}()
	r = probe(t, h, `{"kind":"minecraft","host":"127.0.0.1","port":`+strconv.Itoa(mc.Addr().(*net.TCPAddr).Port)+`}`)
	if !r.OK {
		t.Fatalf("minecraft: %+v", r)
	}
}
