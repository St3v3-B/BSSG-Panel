# Minecraft

## Templates

| Template | Notes |
|---|---|
| **Paper** | PaperMC with SHA-256 verification, Velocity forwarding variables, sleep mode |
| **Folia** | Paper's regionised multithreading fork, same variables |
| **Fabric** | Fabric meta API, Minecraft and loader version as variables, sleep mode |
| **Velocity** | Proxy with modern forwarding and a generated secret |
| **Generic Java** | Any JAR on Java 8, 11, 17, 21 or 25 (Temurin, checksum-verified) |

The Java heap is sized as the memory limit minus the larger of 25% and 512 MB, with direct memory and code cache capped,
so the JVM's off-heap use does not get the container killed. Give Paper, Folia and Fabric 1.5 GB or more.

Change the Minecraft version on the **Settings** tab (variables) and reinstall. A version picker lists the available builds.

## New Minecraft server wizard

**New server › Minecraft** on the home page (or **New Minecraft server** in the command palette, Ctrl/Cmd+K) creates a
server in a few steps. It is there for admins and for users with a [quota](user-guide.md#quotas-creating-your-own-servers);
other games and websites have their own wizard, see [New server](user-guide.md#new-server).

1. **Type**: Paper, Fabric, Folia, a Velocity network (the proxy; add the backends on its **Network** tab), or a
   **modpack**: search Fabric modpacks on Modrinth or CurseForge (CurseForge needs an API key, see below). Types whose
   template you may not use are greyed out.
2. **Version**: the same version lists as the version picker (PaperMC Fill, Fabric meta), with an optional build or
   Fabric loader. **Newest** follows the latest stable release. For a modpack the pack decides.
3. **Name**.
4. **Resources**: memory, CPU and disk. Users see what is left in their quota; admins start from the default limits.
5. **Node and port**: admins choose the node and a free port; for users the panel picks the first free port.
6. **Options**: sleep mode, a whitelist (player names) and accepting the Minecraft EULA.
7. **Summary**, then **Create server**.

Each step checks its own fields before you continue. Errors from the panel land on the step that fixes them: a full
quota on the type or resources step, no free port on the node step. Your choices are kept in the browser tab, also after
a refresh, until the server is created.

Creating uses the normal procedures (`servers.create` with a quota, `admin.servers.create` for admins, who become the
owner). You then land on the console of the new server and follow the installation live. A card above the console runs
the remaining steps once the installation is done: the modpack is imported with the usual import (Minecraft and loader
version from the pack, then a reinstall; CurseForge mods the author does not allow to be downloaded are listed with
their folder so you can add them yourself), and the whitelist is switched on with the names you gave. A failed step
shows its error and a **Try again** button.

## Sleep mode

Enable it per server under **Settings** and choose the idle time (1 to 1440 minutes).

1. Every minute the daemon pings the server with the Minecraft status protocol to count players.
2. After the idle time with nobody online, it stops the server cleanly and the status becomes `sleeping`.
3. The daemon listens on the server's port itself. The server list shows a sleeping message, and a login attempt starts the server and
   asks the player to reconnect in a minute. Only a real login with a valid player name wakes the server (a status ping does not), and
   wake-ups are rate limited per IP and per server.

Stopping a server by hand means off: it does not wake up on its own. Sleep mode needs a template that supports it (Paper, Folia, Fabric).

## Plugins, mods and modpacks

The **Plugins** tab (Paper, Folia, Velocity) or **Mods** tab (Fabric) searches Modrinth and, for plugins, Hangar. It filters by your
server's Minecraft version and loader, installs into the right folder, shows which items have updates and lets you update or
uninstall them. On Fabric you can also import a modpack from Modrinth or CurseForge.

Every download is checked against the hash the source publishes (sha512, sha256 or, for CurseForge, sha1), comes only from the
source's own CDN and is never executed by the panel.

### CurseForge

CurseForge is an extra source for Fabric mods and modpacks and for Bukkit plugins on Paper (not on Folia: CurseForge has no Folia
marker). It needs an API key from [console.curseforge.com](https://console.curseforge.com): an administrator sets it under
**Admin > Settings > Integrations > CurseForge**. The panel checks the key with CurseForge before saving it, stores it encrypted, never shows it
again and only sends it to `api.curseforge.com` (never to the download CDN). Without a key the source is off and the tab says so.

- **Mods and plugins** install like Modrinth ones, with required dependencies, and appear in the update check.
- **Modpacks** (Fabric only): if the author published a *server pack*, the panel uses it. It extracts everything except launchers,
  start scripts, `libraries/`, `versions/` and `.fabric/`, so the template's own start command stays in charge. Without a server
  pack it reads `manifest.json`, downloads the mods (skipping resource packs, shaders and mods marked client-only), applies
  `overrides/`, sets `MINECRAFT_VERSION` and `LOADER_VERSION`, and records the mods so the update check sees them.
- Some authors don't allow downloads through the API. Such a mod is **never skipped silently**: installing it on its own gives an
  error with a link to its page, and a modpack import lists every one of them with its CurseForge page and the folder to put it in.

## BlueMap (live 3D map)

The **Map** tab on Paper, Folia and Fabric servers installs [BlueMap](https://bluemap.bluecolored.de/) in one go:

1. It installs BlueMap from Modrinth through the normal plugin/mod route (on Fabric also Fabric API), so it shows up in the
   Plugins/Mods list and gets updates there.
2. It writes `webserver.conf` (port 8100 inside the container) and `core.conf` with `accept-download: true`, which BlueMap needs to
   render; you have to tick that you agree to the download of the Minecraft client resources (Mojang's EULA). An existing
   `core.conf` is kept; only that key is changed. Rendering uses one thread by default (`render-thread-count`).
3. It attaches the domain you enter as a normal HTTP domain of the server, pointing at port 8100. The port is never published on
   the host: Caddy reaches it over the server's own Docker network. The domain is **read-only**: Caddy answers 405 to every method
   other than GET and HEAD, so nothing on the map can be changed from the internet.

The usual rules for domains apply: an administrator has to allow domains for the server, the domain needs the TXT ownership record
(unless an admin adds it, or a verified parent domain of the same owner covers it), and the certificate is requested once it is
verified. The tab links to the map as soon as it is live. Removing BlueMap deletes the jar, the domain and its route; optionally
also the rendered map (`bluemap/`) and the configuration.

Embedding the map inside the panel page is not done: the panel's content security policy only allows frames from its own origin.

## Restart with countdown

On Minecraft servers (Paper, Folia, Fabric, generic Java, Velocity) the console page has a **Restart with countdown** button, and a
restart schedule can **warn players first**:

- Warnings are seconds before the restart, for example `600, 300, 60, 10` (up to ten, at most an hour).
- The text is the Dutch or English default (`De server herstart over 5 minuten.` / `The server restarts in 5 minutes.`) or your own,
  with `{time}` for the remaining time. It is sent with `tellraw @a`; on a Velocity proxy, which has no broadcast command of its own,
  it goes to the running backends of its network.
- With **only when players are online** (default) the server restarts right away if nobody is on, and skips messages while
  the server is empty. A server that is not running restarts (starts) right away.
- A banner on the console page shows when the restart happens; anyone with the power permission can cancel it, and players get a
  message that the restart is off.
- A schedule starts the countdown early, so the restart itself happens at the scheduled time. Warnings that were missed (for
  example while the panel restarted) are not sent late; the next one that is due is.

## Velocity network

Create a **Velocity** server and open its **Network** tab. It lists your Paper, Folia and Fabric servers on the same node as possible
backends. When you add them the panel sets everything up in one go:

- the forwarding secret, shared between the proxy and the backends,
- the `[servers]` and `try` sections of `velocity.toml`,
- `VELOCITY_FORWARDING` and `VELOCITY_SECRET` on every backend, and `online-mode` off while forwarding is on.

Removing a backend from the network switches its forwarding off again. Fabric backends use FabricProxy-Lite. Players connect to the proxy's address.
When a server moves to another node, the proxy's config is updated, and the proxy needs a restart.

**Forced hosts**: in the same tab you can send players to a specific backend based on the address they type, for example
`survival.example.com` to the survival server (written to `[forced-hosts]` in `velocity.toml`; everyone else follows `try`). Minecraft
domains attached to the proxy or its backends are offered as suggestions. Point each of these domains at the proxy (A record to the node,
SRV to the proxy port); for a domain attached to a backend the panel's SRV check uses the proxy port automatically. The panel owns
`[forced-hosts]`: entries you add there by hand are replaced when you save the network.

Manual setup, if you prefer: set `VELOCITY_FORWARDING=true` and `VELOCITY_SECRET=<secret>` on each Paper server and add the backends to
`velocity.toml` yourself. See also [`deploy/README.md`](../deploy/README.md).

## Bedrock players (Geyser and Floodgate)

The **Bedrock** tab on Paper, Folia, Fabric and Velocity servers lets Bedrock Edition players join. The panel installs Geyser, writes its config and, on a Velocity
network, installs Floodgate and distributes its key to the backends. On Fabric it installs Geyser-Fabric and Floodgate-Fabric from Modrinth for the
server's Minecraft version (plus Fabric API when it is missing; it stays when you turn Bedrock off); Fabric backends behind a proxy get Floodgate-Fabric. Bedrock uses a UDP port, so you need a free allocation for it.
Geyser can share the UDP port of the Java port (RakNet) or use its own, depending on the transport you choose.

## Players

The **Players** tab shows who is online (refreshed every 10 seconds) and lets you manage the whitelist, operators and bans, and kick
players. While the server runs the panel uses console commands (`whitelist add`, `op`, `ban`, ...); while it is stopped it edits
`whitelist.json`, `ops.json`, `banned-players.json` and `banned-ips.json` directly, so changes apply on the next start. Player names
are validated strictly. Bedrock players (Floodgate prefix `.`) can be added when Floodgate is installed. On a Velocity proxy the tab
shows who is on which backend; whitelists and bans are managed on the backends. Plugins that replace `/list` (for example Essentials)
can hide the player names; the count is still shown.

## Player activity

The **Activity** tab (permission to view players) shows who is online now, a timeline per player for a day or a week with
markers for server start, stop, crash, sleep and wake, a heatmap of peak hours (average players per weekday and hour over four
weeks, Europe/Amsterdam) and a table with playtime, sessions and last seen. Data is kept for 90 days.

- The daemon reads join and leave lines from the console with the `player_events` patterns of the template (built in for
  Minecraft and Velocity; see `templates/SCHEMA.md`). The patterns cover the whole line and need the player name right after the
  log prefix, so chat such as `<Griefer> Steve joined the game` is ignored. When the server stops, crashes or goes to sleep, the
  daemon reports it and open sessions are closed with that reason.
- Safety net: if the daemon missed something (for example while it was restarting), the panel closes sessions of servers that are
  no longer running and compares a server-list ping every 5 minutes with the open sessions.
- Velocity records connecting to and leaving the proxy, not switching between backend servers.

## Domains for game servers

If an admin allows it for a server, you can attach a domain to a game server. Choose the `minecraft` protocol to get a SRV record so players
can connect without typing a port, or the `http` protocol to expose a web port (for example a dynmap) through Caddy.

## Crash handling

The daemon records exit code, out-of-memory kills and crash reports. It restarts a crashed server with exponential backoff and gives up after a limit.
The result is part of the notification.
