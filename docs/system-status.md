# Systeemstatus en checklist na installatie

Beheer › Monitoring › **Systeemstatus** (`/admin/system-status`) toont per panel, per node en per domein de uitslag van alle
geregistreerde checks: rood bovenaan, met filters (status, categorie, bereik, zoeken), "Nu controleren", negeren en
"Los dit op". De uitslagen staan gecachet in `settings` (`system_status_results`) en worden elke 15 minuten ververst
door de scheduler; de pagina leest alleen de cache.

## Een check registreren

Checks staan in `apps/web/server/system-status/`. Maak een eigen bestand en importeer het in `index.ts`:

```ts
// apps/web/server/system-status/ports.ts
import { registerCheck } from "./registry";

registerCheck({
  id: "node.ports",            // uniek; kleine letters, punten
  title: "Open ports",         // Engelse terugvaltitel (UI vertaalt via sysStatus.titles[id])
  category: "node",            // panel | node | domain | mail | dns | security
  scope: "node",               // global | node (standaard: alle nodes) | domain (targets() verplicht)
  // targets: async () => [{ kind: "domain", name: "example.test" }],
  run: async (target, { now }) => {
    if (target.kind !== "node") return null;          // null = niet van toepassing, geen uitslag
    return {
      status: "warn",                                // ok | warn | fail | unknown
      message: "Port 25 closed",                     // Engelse terugvaltekst
      messageKey: "node.ports.closed",               // sysStatus.msg[...] in i18n (nl + en), met {params}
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

- `run` mag ook een lijst uitslagen geven; geef dan elke uitslag een eigen `id` (bv. `host.firewall`).
- Een fout of timeout (standaard 20 s, `timeoutMs`) wordt automatisch een uitslag `unknown`.
- Lees bij voorkeur wat er al bewaard is (laatste rapport, laatste controle) in plaats van zelf zwaar werk te doen.
- **Los dit op**: `fixAction: { kind: "link", href }` of `{ kind: "action", id }` met een functie in `fix: { [id]: … }`
  van de check. Alleen voor veilige, omkeerbare acties die nooit buitensluiten; anders `commands: [...]` om te kopiëren
  (plus `fixHintKey`).
- `checklist: true` laat een check meetellen voor de banner "Doorloop de checklist".
- Teksten: voeg `titles`, `msg` en `hint` toe in `apps/web/app/_lib/i18n/sysstatus-{en,nl}.ts`.

## Ingebouwde checks

| Id | Bron |
|---|---|
| `node.online`, `node.version` | node-cache (`nodeHealth`), geen extra daemonverzoek |
| `panel.update` | `updatesSummary` (als updates aan staan) |
| `backups.servers` | laatste backup per server in de afgelopen 7 dagen, per node |
| `mail.checks` | laatste rapport van de mail-systeemcheck (als `MAIL_HOSTNAME` gezet is) |
| `dns.delegation`, `dns.dnssec` | `dns_zones.last_check` per geverifieerde zone |
| `host.*` | daemon `GET /api/system/host-checks` per node (checklist na installatie) |

## Checklist na installatie (host-hardening)

De daemon leest de host alleen: `/etc/resolv.conf` + een lookup, `/etc/hostname`, `/etc/hosts` (bij een mailhost
mag de eigen naam niet naar 127.x wijzen), `timedatectl show` (anders timesyncd/chrony), `/etc/ssh/sshd_config` met
Include, `/etc/ufw/ufw.conf` en `systemctl is-active firewalld|nftables`. De daemon draait als root op de host
(systemd-unit `panel-daemon`, `ProtectSystem=full` maakt `/etc` alleen-lezen, lezen mag); er zijn geen extra mounts
nodig. De enige automatische actie is `enable_ntp` (`timedatectl set-ntp true`). SSH-wachtwoordlogin en de firewall
past het panel nooit zelf aan: daar staan de commando's om te kopiëren.

De banner verschijnt alleen na een verse installatie (wizard nog niet voltooid en geen servers bij de eerste start met
deze versie) en verdwijnt zodra alle checklist-items groen of genegeerd zijn, of als een admin hem verbergt.
