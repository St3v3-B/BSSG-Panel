# Monitoring, errors and uptime

Four things help you see what is going on, from small to large:

1. **Uptime checks** (every user, per server): is my website or game server reachable from outside?
2. **Admin → Overview → Errors**: crashes and failed jobs, grouped, with "resolved".
3. **Admin → Overview → Monitoring**: the most important numbers and graphs of the last 14 days, without extra software.
4. **Prometheus endpoints** on the panel and on each daemon, with a ready-made Grafana dashboard in
   [`deploy/monitoring/`](../deploy/monitoring/README.md), for long history and your own alerts.

## Uptime checks

Open a server and go to the **Uptime** tab. A check tests one address of that server from the panel:

| Kind | What is checked | Up when |
|---|---|---|
| Website (HTTP) | `GET /` on a domain of the server (HTTPS when the certificate is active, otherwise HTTP) | any answer below 500; redirects are not followed |
| Port (TCP) | a TCP connection to an allocation of the server | the connection opens |
| Minecraft ping | a server-list ping to an allocation | the server answers with its status |

- **Interval**: every minute, 5 minutes or 15 minutes.
- **Notify after N failed checks in a row** (1–10, default 3): you get one notification (in the panel, Discord, e-mail
  and push, per your notification settings under *Account → Notifications → Uptime check*) and another one when the check
  succeeds again, with roughly how long it was down.
- **Also check from another node** (optional): the check then also runs from that node's daemon. It only counts as failed
  when *both* the panel and that node fail, so a network problem at the panel itself does not wake you up.
- **Uptime %** over 24 hours, 7 days and 30 days, a bar per day for the last 30 days, response time graphs and the last
  failed checks (with the error) under *History*.
- **Websites with a verified domain get a check automatically.** Removing such an automatic check only switches it off
  (it does not come back on its own).
- Viewing works with any access to the server; adding, changing and removing checks is for the owner (and admins).

**Status pages** show an uptime bar per check ("Checked from outside") next to the existing availability of the server.
The address is only shown when the status page shows addresses.

### Safety (SSRF)

You cannot enter a URL or host. A check always points at a domain or allocation **of that server**; the panel looks the
address up when the check runs and refuses it when *any* resolved address is not public (loopback, private ranges,
link-local, CGNAT, multicast, documentation ranges, IPv4-mapped IPv6, `localhost`, `*.internal`, `*.local`). The
connection then goes to the checked IP (no second DNS lookup, so no DNS rebinding). An allocation on `0.0.0.0` or a
private address is checked via the node's public IP (or domain). The daemon applies the same rules for checks "from
another node" (`POST /api/uptime/probe`, node token only).

Results are kept for 7 days, the per-day totals for 90 days.

## Errors (Admin → Overview → Errors)

Collected automatically:

| Source | From |
|---|---|
| Server crash | the daemon reports a crash (OOM or exit code) |
| Backup, restore test | failed server and panel backups, failed restore tests |
| Deploy, installation, copy, move | failed Git deploys, installs, server copies, evacuations |
| Import | failed Pterodactyl/Pelican imports and mail imports |
| Update | a panel upgrade that failed or was rolled back |
| Daemon | errors the daemon itself reports every minute: Caddy sync and route errors, Caddy unhealthy, egress filter |
| Panel (5xx) | tRPC calls that end in a server error (500/501/502/503/504) |

Errors are **grouped** by source, kind and a normalized cause (UUIDs, numbers, host names and paths are replaced), with
the number of occurrences, first and last time, the server or node, and a link to the place with the details or log.
The last 10 occurrences are kept per group.

**Personal data and secrets are removed** from every text before it is stored: e-mail addresses, IP addresses,
Discord ids, tokens (Bearer, JWT, API keys, long random strings), `password=`/`secret=`/`token=` values, passwords in
URLs, Discord webhook URLs and private keys.

**Resolved**: mark one or more groups as resolved. When the same error occurs again, the group opens again.

**Notification**: a new kind of error, or a resolved one that comes back, sends the admins a notification
("New kind of error", setting *Account → Notifications*). It goes to admins personally (inbox, own webhook, e-mail,
push), not to the shared admin webhook: the error itself (crash, failed backup, …) already went there. At most one
message per group per hour.

Resolved groups that did not occur for 90 days are removed.

## Monitoring page (Admin → Overview → Monitoring)

Every minute the panel stores a measurement (14 days kept) and shows:

- **Now**: active sessions, live (realtime) connections, requests and server errors per minute, p95 response time,
  scheduler delay and late schedules, notifications waiting in the queue, mail queue, quarantine and mail limit hits,
  open errors, uptime checks that are down, failed backups (24 h) and restore tests (7 days), servers per status.
- **Nodes**: online, CPU, memory and disk now.
- **Graphs** over 6 hours to 14 days: requests and errors, response time, sessions and connections, servers online,
  queues, scheduler delay, CPU/memory/disk per node.
- **Backup locations**: last successful backup and failures in the last 24 hours per location.

## Prometheus

### Panel: `/api/metrics`

Set it up under **Admin → Overview → Monitoring → Prometheus endpoint**:

- **Endpoint on/off** (off = 404).
- **Bearer token**: `Authorization: Bearer <token>`. Only the SHA-256 is stored; the token is shown once. Wrong tokens
  are rate limited per IP.
- **Without token from localhost**: allowed when the request comes in directly on `127.0.0.1:3000` (Host `localhost`,
  `127.0.0.1` or `[::1]`) and has no `X-Forwarded-For`, `X-Real-IP`, `Forwarded` or `X-Forwarded-Host`. Requests through
  Caddy or Nginx Proxy Manager always have such a header, so they never count as local.
- `?node=<id>` returns the metrics of that node's daemon, fetched by the panel with the node token. Prometheus then only
  needs the panel token.

Metrics (labels only have small, fixed sets of values; no users, servers, IPs or host names):

| Metric | Labels | |
|---|---|---|
| `panel_trpc_requests_total` | `procedure`, `code` | calls per procedure; `code` = `OK` or the tRPC error code |
| `panel_trpc_duration_seconds` (histogram) | `procedure` | duration per procedure |
| `panel_active_sessions`, `panel_realtime_connections` | | |
| `panel_servers` | `status` | servers by live status |
| `panel_node_online`, `panel_node_cpu_used_percent`, `panel_node_memory_{total,used}_bytes`, `panel_node_disk_{total,free}_bytes`, `panel_node_last_seen_timestamp_seconds` | `node` | from the node poll |
| `panel_outbox_pending`, `panel_outbox_oldest_seconds` | | notification queue |
| `panel_schedules_overdue`, `panel_scheduler_lag_seconds`, `panel_scheduler_tick_duration_seconds`, `panel_scheduler_ticks_total` | | |
| `panel_backup_last_success_timestamp_seconds`, `panel_backups_failed_24h` | `location` | server backups per backup location |
| `panel_panel_backup_last_success_timestamp_seconds`, `panel_backup_verify_failed_7d` | | |
| `panel_mail_queue`, `panel_mail_quarantine`, `panel_mail_send_limit_hits_24h` | | mail queue is asked from the daemon at most every 5 min |
| `panel_errors_open` | `source` | open groups in the error overview |
| `panel_uptime_checks`, `panel_uptime_checks_down` | | |

Request counts are per panel process (Prometheus adds instances up).

### Daemon: `/api/metrics`

On the existing socket and port of each daemon, with the node token (`Authorization: Bearer <NODE_TOKEN>`), so also via
`https://<node domain>/api/metrics`. Or through the panel with `?node=<id>` (see above).

| Metric | Labels |
|---|---|
| `panel_daemon_info` | `version`, `commit` |
| `panel_daemon_servers` | `state`, `type` (containers by state) |
| `panel_daemon_stats_ticks_total` | resource samples received |
| `panel_daemon_caddy_sync_total` | `result` (`ok`/`failed`) |
| `panel_daemon_caddy_sync_last_success_timestamp_seconds`, `panel_daemon_caddy_route_errors_total`, `panel_daemon_caddy_healthy` | |
| `panel_daemon_egress_enabled`, `panel_daemon_egress_apply_total{result}`, `panel_daemon_egress_reapplied_total` | egress filter |
| `panel_daemon_websockets` | `kind` (`console`, `webmail`) |
| `panel_daemon_db_tunnels`, `panel_daemon_uptime_probes_total{result}`, `panel_daemon_pending_errors` | |
| `panel_node_cpu_used_percent`, `panel_node_memory_*_bytes`, `panel_node_disk_*_bytes`, `panel_node_cpu_count` | the node itself |
| `panel_daemon_uptime_seconds`, `panel_daemon_goroutines`, `panel_daemon_docker_up` | |

`/api/system` also has `cpu_used_pct` now (CPU use of the whole node since the previous call), which the panel uses for
the monitoring page.

### Grafana

Import [`deploy/monitoring/grafana-dashboard.json`](../deploy/monitoring/grafana-dashboard.json) and pick your
Prometheus data source. It expects the job names `panel` and `panel-daemon` (changeable at the top of the dashboard).
An example scrape configuration is in
[`deploy/monitoring/prometheus.example.yml`](../deploy/monitoring/prometheus.example.yml).

Useful alerts to start with:

```yaml
- alert: PanelDown
  expr: up{job="panel"} == 0
  for: 5m
- alert: PanelServerErrors
  expr: sum(rate(panel_trpc_requests_total{code=~"INTERNAL_SERVER_ERROR|BAD_GATEWAY|SERVICE_UNAVAILABLE|GATEWAY_TIMEOUT"}[5m])) > 0.1
  for: 10m
- alert: NodeOffline
  expr: panel_node_online == 0
  for: 5m
- alert: BackupTooOld
  expr: time() - panel_backup_last_success_timestamp_seconds > 2 * 86400
- alert: CaddySyncFailing
  expr: increase(panel_daemon_caddy_sync_total{result="failed"}[30m]) > 0
```
