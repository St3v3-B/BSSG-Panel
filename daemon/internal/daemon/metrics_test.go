package daemon

import (
	"strings"
	"testing"
	"time"

	"panel/daemon/internal/config"
	"panel/daemon/internal/engine"
	"panel/daemon/internal/metrics"
	"panel/daemon/internal/testpanel"
)

// Fouten (bv. van Caddy) gaan periodiek naar het panel; bij een mislukte doorgifte blijven ze bewaard.
func TestErrorsReportedToPanel(t *testing.T) {
	metrics.Errors.Drain()
	p := testpanel.New(nodeToken, "node1.test")
	t.Cleanup(p.Close)
	h := newHarnessWith(t, engine.NewFake(), nil, p, "", nil, "", func(_ *config.Config, d *Deps) { d.ErrorInterval = 50 * time.Millisecond })
	p.FailNext = 1
	metrics.Errors.Report("caddy_sync", "dial unix /run/panel/caddy-admin.sock: connect refused", "")
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && len(p.Calls("/api/remote/node/errors")) == 0 {
		time.Sleep(20 * time.Millisecond)
	}
	calls := p.Calls("/api/remote/node/errors")
	if len(calls) == 0 {
		t.Fatal("geen doorgifte")
	}
	list, _ := calls[0].Body["errors"].([]any)
	if len(list) != 1 || list[0].(map[string]any)["kind"] != "caddy_sync" {
		t.Fatalf("%+v", calls[0].Body)
	}
	// /api/metrics via de echte daemon (node-token).
	r := h.expect("GET", "/api/metrics", nil, 200)
	if !strings.Contains(string(r.Body), "panel_daemon_egress_enabled 0") || !strings.Contains(string(r.Body), "panel_node_cpu_count") {
		t.Fatalf("%s", r.Body)
	}
	// /api/system heeft na twee metingen een CPU-percentage (als /proc/stat bestaat).
	h.expect("GET", "/api/system", nil, 200)
	time.Sleep(1100 * time.Millisecond)
	var si struct {
		CPU *float64 `json:"cpu_used_pct"`
	}
	h.expect("GET", "/api/system", nil, 200).json(t, &si)
	if si.CPU == nil {
		t.Log("geen cpu_used_pct (geen /proc/stat?)")
	}
}
