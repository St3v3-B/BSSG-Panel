package api

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"runtime"
	"strconv"
	"strings"
	"time"

	"panel/daemon/internal/mcproto"
	"panel/daemon/internal/metrics"
)

// SetMetricsExtra: extra regels voor /api/metrics van onderdelen buiten de API (egress-filter, Caddy-gezondheid).
func (a *API) SetMetricsExtra(fn func(*metrics.Writer)) { a.metricsExtra = fn }

var started = time.Now()

// getMetrics: GET /api/metrics (Prometheus-tekstformaat, node-token). Alleen vaste labels: geen uuid's of hosts.
func (a *API) getMetrics(w http.ResponseWriter, r *http.Request) {
	var b bytes.Buffer
	m := metrics.NewWriter(&b)
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	si := a.system(ctx)
	m.Gauge("panel_daemon_info", "Version of the daemon (always 1).", 1, metrics.Labels{"version", si.Version, "commit", si.Commit})
	m.Gauge("panel_daemon_uptime_seconds", "Seconds since the daemon started.", time.Since(started).Seconds(), nil)
	m.Gauge("panel_daemon_goroutines", "Goroutines in the daemon.", float64(runtime.NumGoroutine()), nil)
	m.Gauge("panel_node_cpu_count", "CPU cores of the node.", float64(si.CPUCount), nil)
	if si.CPUUsedPct != nil {
		m.Gauge("panel_node_cpu_used_percent", "CPU use of the whole node (0-100, all cores).", *si.CPUUsedPct, nil)
	}
	m.Gauge("panel_node_memory_total_bytes", "Memory of the node.", float64(si.MemoryTotalBytes), nil)
	m.Gauge("panel_node_memory_used_bytes", "Memory in use (total minus available).", float64(si.MemoryUsedBytes), nil)
	m.Gauge("panel_node_disk_total_bytes", "Size of the data disk.", float64(si.DiskTotalBytes), nil)
	m.Gauge("panel_node_disk_free_bytes", "Free space on the data disk.", float64(si.DiskFreeBytes), nil)
	docker := 1.0
	if si.DockerVersion == "unavailable" {
		docker = 0
	}
	m.Gauge("panel_daemon_docker_up", "1 if Docker answers.", docker, nil)

	// Servers/containers per staat en soort.
	type key struct{ state, typ string }
	counts := map[key]int{}
	for _, s := range a.mgr.List() {
		typ := "game"
		if s.IsWeb() {
			typ = "web"
		}
		counts[key{s.State(), typ}]++
	}
	for _, st := range []string{"installing", "install_failed", "offline", "starting", "online", "stopping", "disk_exceeded", "sleeping"} {
		for _, typ := range []string{"game", "web"} {
			m.Gauge("panel_daemon_servers", "Servers on this node by state and type.", float64(counts[key{st, typ}]), metrics.Labels{"state", st, "type", typ})
			delete(counts, key{st, typ})
		}
	}
	for k, n := range counts {
		m.Gauge("panel_daemon_servers", "Servers on this node by state and type.", float64(n), metrics.Labels{"state", k.state, "type", k.typ})
	}
	m.Counter("panel_daemon_stats_ticks_total", "Resource samples received for running servers.", float64(metrics.StatsTicks.Load()), nil)

	a.wsMu.Lock()
	ws, wm := len(a.wsConn), len(a.wmConn)
	a.wsMu.Unlock()
	m.Gauge("panel_daemon_websockets", "Open websocket connections.", float64(ws), metrics.Labels{"kind", "console"})
	m.Gauge("panel_daemon_websockets", "Open websocket connections.", float64(wm), metrics.Labels{"kind", "webmail"})
	m.Gauge("panel_daemon_db_tunnels", "Open database tunnels (phpMyAdmin).", float64(a.tunnels.Load()), nil)

	m.Counter("panel_daemon_caddy_sync_total", "Full route syncs to Caddy by result.", float64(metrics.CaddySyncOK.Load()), metrics.Labels{"result", "ok"})
	m.Counter("panel_daemon_caddy_sync_total", "Full route syncs to Caddy by result.", float64(metrics.CaddySyncFailed.Load()), metrics.Labels{"result", "failed"})
	if t := metrics.CaddySyncLast.Load(); t > 0 {
		m.Gauge("panel_daemon_caddy_sync_last_success_timestamp_seconds", "Unix time of the last successful route sync.", float64(t), nil)
	}
	m.Counter("panel_daemon_caddy_route_errors_total", "Single route changes that Caddy refused.", float64(metrics.CaddyRouteFailed.Load()), nil)
	if si.CaddyHealthy != nil {
		h := 0.0
		if *si.CaddyHealthy {
			h = 1
		}
		m.Gauge("panel_daemon_caddy_healthy", "1 if the Caddy admin API answers.", h, nil)
	}
	m.Counter("panel_daemon_egress_apply_total", "Egress filter applications by result.", float64(metrics.EgressApplyOK.Load()), metrics.Labels{"result", "ok"})
	m.Counter("panel_daemon_egress_apply_total", "Egress filter applications by result.", float64(metrics.EgressApplyFailed.Load()), metrics.Labels{"result", "failed"})
	m.Counter("panel_daemon_egress_reapplied_total", "Times the egress filter was missing and re-applied.", float64(metrics.EgressReapplied.Load()), nil)
	m.Counter("panel_daemon_uptime_probes_total", "Uptime probes run for the panel by result.", float64(metrics.UptimeProbesOK.Load()), metrics.Labels{"result", "ok"})
	m.Counter("panel_daemon_uptime_probes_total", "Uptime probes run for the panel by result.", float64(metrics.UptimeProbesFailed.Load()), metrics.Labels{"result", "failed"})
	m.Gauge("panel_daemon_pending_errors", "Errors waiting to be reported to the panel.", float64(metrics.Errors.Len()), nil)
	if a.metricsExtra != nil {
		a.metricsExtra(m)
	}
	if m.Err() != nil {
		writeErr(w, http.StatusInternalServerError, "internal", "metrics")
		return
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(b.Bytes())
}

// ---------- uptime-probe ----------

// ProbeRequest is het UptimeProbeRequest-schema.
type ProbeRequest struct {
	Kind      string `json:"kind"` // http | https | tcp | minecraft
	Host      string `json:"host"`
	Port      int    `json:"port"`
	TimeoutMS int    `json:"timeout_ms"`
}

// ProbeResult is het UptimeProbeResult-schema.
type ProbeResult struct {
	OK         bool    `json:"ok"`
	LatencyMS  int64   `json:"latency_ms"`
	Error      *string `json:"error"`
	StatusCode *int    `json:"status_code,omitempty"`
}

// isPublicAddr: geen loopback, privé, link-local, CGNAT, multicast, documentatie of ongespecificeerd.
func isPublicAddr(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() || ip.IsInterfaceLocalMulticast() {
		return false
	}
	for _, p := range blockedProbe {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

var blockedProbe = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "64:ff9b::/96", "2001:db8::/32", "fc00::/7", "fec0::/10"} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

func probeHostOK(h string) bool {
	if len(h) == 0 || len(h) > 253 {
		return false
	}
	for _, c := range h {
		if !(c == '.' || c == '-' || c == ':' || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
			return false
		}
	}
	return true
}

// resolveProbe zoekt de host op; elk adres moet publiek zijn (tenzij AllowPrivateProbe, alleen tests).
func (a *API) resolveProbe(ctx context.Context, host string) (netip.Addr, error) {
	host = strings.Trim(host, "[]")
	l := strings.ToLower(host)
	if l == "localhost" || strings.HasSuffix(l, ".localhost") || strings.HasSuffix(l, ".internal") || strings.HasSuffix(l, ".local") {
		return netip.Addr{}, errors.New("blocked host")
	}
	var ips []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		ips = []netip.Addr{ip}
	} else {
		res, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil || len(res) == 0 {
			return netip.Addr{}, errors.New("dns lookup failed")
		}
		ips = res
	}
	if !a.opt.AllowPrivateProbe {
		for _, ip := range ips {
			if !isPublicAddr(ip) {
				return netip.Addr{}, errors.New("blocked address")
			}
		}
	}
	return ips[0].Unmap(), nil
}

func (a *API) uptimeProbe(w http.ResponseWriter, r *http.Request) {
	var req ProbeRequest
	if !decode(w, r, &req) {
		return
	}
	switch req.Kind {
	case "http", "https", "tcp", "minecraft":
	default:
		writeErr(w, http.StatusBadRequest, "bad_request", "kind must be http, https, tcp or minecraft")
		return
	}
	if !probeHostOK(req.Host) || req.Port < 1 || req.Port > 65535 {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid host or port")
		return
	}
	if req.TimeoutMS <= 0 || req.TimeoutMS > 15000 {
		req.TimeoutMS = 10000
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(req.TimeoutMS)*time.Millisecond)
	defer cancel()
	res := a.runProbe(ctx, req)
	if res.OK {
		metrics.UptimeProbesOK.Add(1)
	} else {
		metrics.UptimeProbesFailed.Add(1)
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *API) runProbe(ctx context.Context, req ProbeRequest) ProbeResult {
	fail := func(start time.Time, err error) ProbeResult {
		e := err.Error()
		if errors.Is(err, context.DeadlineExceeded) || strings.Contains(e, "i/o timeout") {
			e = "timeout"
		}
		return ProbeResult{OK: false, LatencyMS: time.Since(start).Milliseconds(), Error: &e}
	}
	start := time.Now()
	ip, err := a.resolveProbe(ctx, req.Host)
	if err != nil {
		return fail(start, err)
	}
	addr := net.JoinHostPort(ip.String(), strconv.Itoa(req.Port))
	start = time.Now()
	switch req.Kind {
	case "tcp":
		var d net.Dialer
		c, err := d.DialContext(ctx, "tcp", addr)
		if err != nil {
			return fail(start, err)
		}
		_ = c.Close()
	case "minecraft":
		if _, err := mcproto.PingStatus(ctx, addr); err != nil {
			return fail(start, err)
		}
	default:
		// Vast naar het gecontroleerde adres (geen tweede lookup); SNI en Host blijven de hostnaam. Geen redirects.
		tr := &http.Transport{
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, addr)
			},
			TLSClientConfig:   &tls.Config{ServerName: req.Host, MinVersion: tls.VersionTLS12},
			DisableKeepAlives: true,
		}
		defer tr.CloseIdleConnections()
		cl := &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		scheme := req.Kind
		u := fmt.Sprintf("%s://%s/", scheme, net.JoinHostPort(req.Host, strconv.Itoa(req.Port)))
		if (scheme == "https" && req.Port == 443) || (scheme == "http" && req.Port == 80) {
			u = fmt.Sprintf("%s://%s/", scheme, req.Host)
		}
		hr, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return fail(start, err)
		}
		hr.Header.Set("User-Agent", "Harbor-Panel-Uptime/1.0")
		resp, err := cl.Do(hr)
		if err != nil {
			return fail(start, err)
		}
		_, _ = io.CopyN(io.Discard, resp.Body, 64<<10)
		_ = resp.Body.Close()
		code := resp.StatusCode
		lat := time.Since(start).Milliseconds()
		if code >= 500 {
			e := fmt.Sprintf("HTTP %d", code)
			return ProbeResult{OK: false, LatencyMS: lat, Error: &e, StatusCode: &code}
		}
		return ProbeResult{OK: true, LatencyMS: lat, StatusCode: &code}
	}
	return ProbeResult{OK: true, LatencyMS: time.Since(start).Milliseconds()}
}
