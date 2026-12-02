# System status and the checklist after installation

Admin, Monitoring, **System status** (`/admin/system-status`) shows the result of every registered check per panel, per node and per
domain: red at the top, with filters (status, category, scope, search), check now, ignore and fix. Results are cached in `settings`
(`system_status_results`) and refreshed every 15 minutes by the scheduler; the page only reads the cache.

## Registering a check

Checks live in `apps/web/server/system-status/`. Create your own file and import it in `index.ts`:

```ts
// apps/web/server/system-status/ports.ts
import { registerCheck } from "./registry";

registerCheck({
  id: "node.ports",            // unique; lower case letters, dots
  title: "Open ports",         // English fallback title (the UI translates via sysStatus.titles[id])
  category: "node",            // panel | node | domain | mail | dns | security
  scope: "node",               // global | node (default: all nodes) | domain (targets() required)
  // targets: async () => [{ kind: "domain", name: "example.test" }],
  run: async (target, { now }) => {
    if (target.kind !== "node") return null;          // null = not applicable, no result
    return {
      status: "warn",                                // ok | warn | fail | unknown
      message: "Port 25 closed",                     // English fallback text
      messageKey: "node.ports.closed",               // sysStatus.msg[...] in i18n (nl + en), with {params}
      params: { port: 25 },
      fixAction: { kind: "link", href: `/admin/nodes/${target.id}` },
    };
  },
});
```

```ts
// apps/web/server/system-status/index.ts
import "./builtin";
import "./ports";
```

- `run` may also return a list of results; then give each result its own `id` (for example `host.firewall`).
- An error or timeout (20 s by default, `timeoutMs`) automatically becomes an `unknown` result.
- Prefer reading what is already stored (last report, last check) over doing heavy work yourself.
- **Fix**: `fixAction: { kind: "link", href }` or `{ kind: "action", id }` with a function in `fix: { [id]: ... }` of the check. Only for
  safe, reversible actions that can never lock anyone out; otherwise `commands: [...]` to copy (plus `fixHintKey`).
- `checklist: true` makes a check count for the checklist banner.
- Texts: add `titles`, `msg` and `hint` in `apps/web/app/_lib/i18n/sysstatus-{en,nl}.ts`.

## Built-in checks

| Id | Source |
|---|---|
| `node.online`, `node.version` | node cache (`nodeHealth`), no extra daemon request |
| `panel.update` | `updatesSummary` (when updates are on) |
| `backups.servers` | latest backup per server in the past 7 days, per node |
| `mail.checks` | last report of the mail system check (when `MAIL_HOSTNAME` is set) |
| `dns.delegation`, `dns.dnssec` | `dns_zones.last_check` per verified zone |
| `host.*` | daemon `GET /api/system/host-checks` per node (checklist after installation) |

## Checklist after installation (host hardening)

The daemon only reads the host: `/etc/resolv.conf` plus a lookup, `/etc/hostname`, `/etc/hosts` (on a mail host its own name must not
point to 127.x), `timedatectl show` (otherwise timesyncd/chrony), `/etc/ssh/sshd_config` with Include, `/etc/ufw/ufw.conf` and
`systemctl is-active firewalld|nftables`. The daemon runs as root on the host (systemd unit `panel-daemon`; `ProtectSystem=full` makes
`/etc` read-only, reading is allowed); no extra mounts are needed. The only automatic action is `enable_ntp`
(`timedatectl set-ntp true`). The panel never changes SSH password login or the firewall itself: it shows the commands to copy.

The banner only appears after a fresh installation (wizard not finished and no servers at the first start with this version) and
disappears once all checklist items are green or ignored, or when an admin hides it.
