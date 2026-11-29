# Monitoring (Prometheus + Grafana)

The panel does not install Prometheus or Grafana. This folder has what you need to connect your own:

| File | What |
|---|---|
| `grafana-dashboard.json` | Ready-made Grafana dashboard (Grafana 10+). Import it via *Dashboards → New → Import* and pick your Prometheus data source. |
| `prometheus.example.yml` | Example scrape configuration for the panel and the daemons (job names `panel` and `panel-daemon`, as used by the dashboard). |

Short version:

1. In the panel: **Admin → Overview → Monitoring → Prometheus endpoint → Make token**. Copy the token (shown once) into a
   file on the Prometheus machine, e.g. `/etc/prometheus/panel-metrics.token`.
2. Add the jobs from `prometheus.example.yml` (replace `panel.example` and the node ids; the node ids are in
   **Admin → Nodes**).
3. Import `grafana-dashboard.json` in Grafana.

Prometheus on the panel machine itself can also scrape `http://127.0.0.1:3000/api/metrics` without a token (if
"Allow without token from localhost" is on).

Everything else (which metrics exist, security, the built-in monitoring page, the error overview and uptime checks) is in
[docs/monitoring.md](../../docs/monitoring.md).
