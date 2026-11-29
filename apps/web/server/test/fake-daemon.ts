/** Nep-daemon (node:http) volgens packages/api/openapi.yaml, voor tests van de daemon-client en procedures. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { DaemonServerSpec, DaemonServerState } from "@panel/api";
import { parseTar } from "../importer/tar";

export interface RecordedRequest {
  method: string;
  path: string;
  auth: string | undefined;
  body: unknown;
}

class Raw {
  constructor(readonly text: string) {}
}

export class FakeDaemon {
  readonly requests: RecordedRequest[] = [];
  readonly servers = new Map<string, { spec: DaemonServerSpec; state: DaemonServerState["state"]; installedAt: string | null }>();
  /** "ok" | "hang" (geen antwoord) | "error500" */
  mode: "ok" | "hang" | "error500" = "ok";
  /** Vertraging (ms) voor elk antwoord, om een trage node na te bootsen. */
  delayMs = 0;
  /** Override per pad: geef een Response-achtig object terug of undefined voor standaardgedrag. */
  override: ((r: RecordedRequest) => { status: number; body?: unknown; raw?: Buffer; headers?: Record<string, string> } | undefined) | null = null;
  /** Bestanden per server: pad → inhoud; mappen apart. */
  readonly files = new Map<string, Map<string, string>>();
  readonly dirs = new Map<string, Set<string>>();
  /** Alles wat schrijft geeft 507 disk_exceeded. */
  diskFull = false;
  /** transfer/export geeft 500. */
  exportFails = false;
  /** POST /transfer/copy bestaat niet (oudere daemon: 404 unknown path). */
  copyUnsupported = false;
  /** Wordt afgewacht vóór transfer/copy en transfer/import (om een lopende kopie te kunnen afbreken in tests). */
  transferHold: (() => Promise<void>) | null = null;
  /** Publiceren: werkmap per `${uuid}:${id}` (nieuwe versie, en na de swap de oude als snapshot). */
  readonly publishes = new Map<string, { next: { files: Map<string, string>; dirs: Set<string> }; old: { files: Map<string, string>; dirs: Set<string> } | null }>();
  /** Doet alsof de daemon /publish niet kent (oude versie: 404 unknown path). */
  publishUnsupported = false;
  /** POST /publish/{id}/swap geeft 500. */
  publishSwapFails = false;
  /** Ontvangen echte tar-stromen (import). */
  importedTars: Array<{ uuid: string; bytes: number }> = [];
  readonly routes = new Map<string, Record<string, unknown>>();
  /** Velocity-netwerken (PUT /api/servers/{proxy}/network): proxy-uuid → backend-uuids. */
  readonly proxyNetworks = new Map<string, string[]>();
  /** Doet alsof de daemon PUT /network niet kent (oude versie: 404 unknown path). */
  proxyNetworkUnsupported = false;
  /** Antwoord van POST /exec (standaard: geslaagd, geen uitvoer). */
  execResult: { exit_code: number; output: string; truncated: boolean; timed_out: boolean; duration_ms: number } = { exit_code: 0, output: "", truncated: false, timed_out: false, duration_ms: 5 };
  /** Databases van de (nep-)MariaDB van deze node: naam -> gebruiker, wachtwoord en inhoud ("dump"). */
  readonly dbs = new Map<string, { username: string; password: string; data: string }>();
  /** phpMyAdmin-accounts (PUT /api/db/pma-users/{user}): laatste wachtwoord en databases per gebruiker. */
  readonly pmaUsers = new Map<string, { password: string; databases: string[] }>();
  /** Optioneel: voer de sync echt uit (bv. op een testcontainer); een fout geeft 500. */
  pmaHook: ((user: string, password: string, databases: string[]) => Promise<void>) | null = null;
  /** Antwoord van GET /api/db/status. */
  dbAvailable = true;
  dbDumpFails = false;
  dbImportFails = false;
  /** GET /api/stats bestaat (false = oudere daemon: 404). */
  statsBatch = true;
  /** Meting per server voor /stats en /api/stats (standaard vaste waarden). */
  statsFor: ((uuid: string) => Partial<Record<"cpu_pct" | "memory_bytes" | "network_rx_bytes" | "network_tx_bytes" | "disk_bytes" | "uptime_ms", number>>) | null = null;
  /** Doel van GET /api/db/tunnel (de "MariaDB van deze node"); null = 503 db_unavailable. */
  tunnelTarget: { host: string; port: number } | null = null;
  /** Aantal geopende databasetunnels. */
  tunnelsOpened = 0;
  private readonly tunnelSockets = new Set<Socket>();
  /** Lopende git-deploys per server (POST /deploy); de test rondt ze af met finishDeploy(). */
  readonly deploys = new Map<string, { req: Record<string, unknown>; phase: "fetching" | "building" | "publishing"; log: string[] }>();
  /** Antwoord van POST /api/git/host-key (null = 502 unreachable). */
  gitHostKeys: Array<{ type: string; fingerprint: string; known_hosts_line: string }> | null = [];
  /** Antwoord van GET /players voor een server die online is. */
  players: { online: number | null; max: number | null; version: string | null; sample?: Array<{ name: string; id: string }> } = { online: 2, max: 20, version: "Paper 1.21.4" };
  /** Console-backlog per server (GET /logs); POST /commands voegt toe wat `onCommand` teruggeeft. */
  readonly consoleLines = new Map<string, string[]>();
  /** Alle commando's per server, in volgorde. */
  readonly commands = new Map<string, string[]>();
  /** Uitvoer op de console voor een commando (bv. een nagebootste `list uuids`). */
  onCommand: ((uuid: string, command: string) => string[] | void) | null = null;
  /** Antwoord van GET /api/relay (HTTP(S)-relay). */
  relayState: { http_mode: "direct" | "relay"; edge: Record<string, unknown> | null; clients: Array<Record<string, unknown>> } = { http_mode: "direct", edge: null, clients: [] };
  private server: Server | null = null;
  url = "";

  constructor(public token: string) {}

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on("upgrade", (req: IncomingMessage, socket: Socket) => this.upgrade(req, socket));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  /** GET /api/db/tunnel (upgrade panel-mariadb) zoals de echte daemon: token, vast doel, 503 zonder MariaDB. */
  private upgrade(req: IncomingMessage, socket: Socket): void {
    const path = (req.url ?? "").split("?")[0];
    this.requests.push({ method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization, body: null });
    const reply = (status: number, error: string) => {
      const body = JSON.stringify({ error });
      socket.end(`HTTP/1.1 ${status} X\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
    };
    socket.on("error", () => socket.destroy());
    if (this.mode === "hang") return; // nooit antwoorden
    if (req.method !== "GET" || path !== "/api/db/tunnel") return reply(404, "not_found");
    if (req.headers.authorization !== `Bearer ${this.token}`) return reply(401, "unauthorized");
    if (String(req.headers.upgrade).toLowerCase() !== "panel-mariadb") return reply(426, "upgrade_required");
    if (this.mode === "error500") return reply(500, "internal");
    const target = this.tunnelTarget;
    if (!target) return reply(503, "db_unavailable");
    const up = connect(target.port, target.host);
    up.once("connect", () => {
      this.tunnelsOpened++;
      this.tunnelSockets.add(socket).add(up);
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: panel-mariadb\r\n\r\n");
      up.pipe(socket);
      socket.pipe(up);
      const close = () => {
        up.destroy();
        socket.destroy();
        this.tunnelSockets.delete(up);
        this.tunnelSockets.delete(socket);
      };
      up.on("close", close);
      socket.on("close", close);
    });
    up.once("error", () => {
      if (!this.tunnelSockets.has(up)) reply(503, "db_unavailable");
      else socket.destroy();
    });
  }

  /** Sluit alle open tunnels (bv. node valt weg). */
  dropTunnels(): void {
    for (const s of this.tunnelSockets) s.destroy();
    this.tunnelSockets.clear();
  }

  async stop(): Promise<void> {
    this.dropTunnels();
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private statsOf(uuid: string, spec: DaemonServerSpec, state: string) {
    return {
      cpu_pct: 12.5,
      memory_bytes: 500 * 1024 * 1024,
      memory_limit_bytes: spec.limits.memory_mb * 1024 * 1024,
      network_rx_bytes: 1,
      network_tx_bytes: 2,
      disk_bytes: 3,
      disk_limit_bytes: spec.limits.disk_mb * 1024 * 1024,
      uptime_ms: state === "online" ? 1000 : 0,
      ...this.statsFor?.(uuid),
    };
  }

  reset(): void {
    this.requests.length = 0;
    this.deploys.clear();
    this.gitHostKeys = [];
    this.servers.clear();
    this.files.clear();
    this.dirs.clear();
    this.routes.clear();
    this.proxyNetworks.clear();
    this.proxyNetworkUnsupported = false;
    this.diskFull = false;
    this.exportFails = false;
    this.copyUnsupported = false;
    this.transferHold = null;
    this.importedTars = [];
    this.publishes.clear();
    this.publishUnsupported = false;
    this.publishSwapFails = false;
    this.dbs.clear();
    this.pmaUsers.clear();
    this.tunnelTarget = null;
    this.tunnelsOpened = 0;
    this.dbAvailable = true;
    this.dbDumpFails = false;
    this.dbImportFails = false;
    this.statsBatch = true;
    this.statsFor = null;
    this.execResult = { exit_code: 0, output: "", truncated: false, timed_out: false, duration_ms: 5 };
    this.mode = "ok";
    this.delayMs = 0;
    this.override = null;
    this.relayState = { http_mode: "direct", edge: null, clients: [] };
  }

  private handleDb(kind: string, name: string | undefined, sub: string | undefined, r: RecordedRequest, query: URLSearchParams, raw: string, send: (status: number, b?: unknown) => void) {
    if (kind === "status") return send(200, { available: this.dbAvailable, host: "panel-mariadb", ...(this.dbAvailable ? {} : { error: "mariadb unavailable" }) });
    if (!this.dbAvailable) return send(503, { error: "db_unavailable", message: "no MariaDB" });
    const b = (r.body ?? {}) as { name?: string; username?: string; password?: string };
    if (!name && r.method === "POST") {
      if (this.dbs.has(b.name!)) return send(409, { error: "exists" });
      this.dbs.set(b.name!, { username: b.username!, password: b.password!, data: "" });
      return send(204);
    }
    if (!name) return send(404, { error: "not_found" });
    const d = this.dbs.get(name);
    if (!sub && r.method === "DELETE") {
      this.dbs.delete(name);
      return send(204);
    }
    if (!d) return send(404, { error: "not_found" });
    if (sub === "password") {
      d.password = b.password!;
      return send(204);
    }
    if (sub === "dump") return this.dbDumpFails ? send(500, { error: "db_error", message: "dump kapot" }) : send(200, new Raw(d.data));
    if (sub === "import") {
      if (this.dbImportFails) return send(500, { error: "import_failed", message: "import kapot" });
      d.data = raw;
      return send(204);
    }
    return send(404, { error: "not_found" });
  }

  last(method: string, pathPrefix: string): RecordedRequest | undefined {
    return [...this.requests].reverse().find((r) => r.method === method && r.path.startsWith(pathPrefix));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rawBuf = Buffer.concat(chunks);
    const raw = rawBuf.toString();
    let body: unknown = undefined;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    const r: RecordedRequest = { method: req.method ?? "GET", path: req.url ?? "/", auth: req.headers.authorization, body };
    this.requests.push(r);
    const send = (status: number, b?: unknown) => {
      if (b === undefined) {
        res.writeHead(status).end();
        return;
      }
      if (b instanceof Raw) {
        res.writeHead(status, { "content-type": "application/octet-stream" }).end(b.text);
        return;
      }
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(b));
    };
    if (this.mode === "hang") return; // nooit antwoorden
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.mode === "error500") return send(500, { error: "internal", message: "kapot" });
    if (r.auth !== `Bearer ${this.token}`) return send(401, { error: "unauthorized" });
    const o = this.override?.(r);
    if (o?.raw) return void res.writeHead(o.status, { "content-length": String(o.raw.length), ...o.headers }).end(o.raw);
    if (o) return send(o.status, o.body);

    const path = r.path.split("?")[0]!;
    const query = new URLSearchParams(r.path.split("?")[1] ?? "");
    if (r.method === "POST" && path === "/api/images/check") return send(202);
    if (r.method === "GET" && path === "/api/relay") return send(200, query.get("ssl") === "1" ? this.relayState : { ...this.relayState, clients: this.relayState.clients.map(({ ssl: _ssl, ...c }) => c) });
    if (r.method === "POST" && path === "/api/relay/refresh") return send(204);
    if (r.method === "POST" && path === "/api/npm/refresh") return send(204);
    if (r.method === "POST" && path === "/api/dns/refresh") return send(200, { enabled: true, configured: true, running: true, zones: [], errors: [] });
    if (r.method === "POST" && path === "/api/npm/test") {
      // Nep-NPM: wachtwoord "npm-good" logt in.
      const b = (r.body ?? {}) as { password?: string };
      return send(200, b.password === "npm-good" ? { state: "ok", version: "2.17.1", proxy_hosts: 3, managed_hosts: 1 } : { state: "login_failed", error: "NPM answered 401: Invalid email or password", proxy_hosts: 0, managed_hosts: 0 });
    }
    const pm = /^\/api\/db\/pma-users\/([^/]+)$/.exec(path);
    if (pm && r.method === "PUT") {
      const b = (body ?? {}) as { password?: string; databases?: string[] };
      const ok = /^pma_u[0-9]{1,18}$/.test(pm[1]!) && typeof b.password === "string" && b.password.length >= 8 && Array.isArray(b.databases) && b.databases.every((d) => /^[a-zA-Z0-9_]{1,64}$/.test(d) && !["mysql", "information_schema", "performance_schema", "sys"].includes(d.toLowerCase()));
      if (!ok) return send(400, { error: "bad_request" });
      if (!this.dbAvailable) return send(503, { error: "db_unavailable", message: "no MariaDB" });
      this.pmaUsers.set(pm[1]!, { password: b.password!, databases: b.databases! });
      try {
        await this.pmaHook?.(pm[1]!, b.password!, b.databases!);
      } catch (e) {
        return send(500, { error: "db_error", message: String(e) });
      }
      return send(204);
    }
    const dm = /^\/api\/db\/(status|databases)(?:\/([A-Za-z0-9_]+)(?:\/(password|dump|import))?)?$/.exec(path);
    if (dm) return this.handleDb(dm[1]!, dm[2], dm[3], r, query, raw, send);
    const fm = /^\/api\/servers\/([0-9a-f-]{36})\/files\/([a-z]+)$/.exec(path);
    if (fm) return this.handleFiles(fm[1]!, fm[2]!, r, query, raw, send);
    const rm = /^\/api\/routes(?:\/(.+))?$/.exec(path);
    if (rm) {
      const host = rm[1] ? decodeURIComponent(rm[1]) : null;
      if (!host && r.method === "GET") return send(200, [...this.routes.values()]);
      if (host && r.method === "PUT") {
        const route: Record<string, unknown> = { ...(body as Record<string, unknown>), ssl_status: "active", ssl_error: null, checked_at: null };
        if (!this.servers.has(route.server_uuid as string)) return send(404, { error: "not_found" });
        this.routes.set(host, route);
        return send(200, route);
      }
      if (host && r.method === "GET") return this.routes.has(host) ? send(200, this.routes.get(host)) : send(404, { error: "not_found" });
      if (host && r.method === "DELETE") {
        this.routes.delete(host);
        return send(204);
      }
      return send(404, { error: "not_found" });
    }
    const nm = /^\/api\/servers\/([0-9a-f-]{36})\/network$/.exec(path);
    if (nm) {
      if (this.proxyNetworkUnsupported) return send(404, { error: "not_found", message: "unknown path" });
      const proxy = nm[1]!;
      if (!this.servers.has(proxy)) return send(404, { error: "not_found" });
      const view = () => {
        const members = this.proxyNetworks.get(proxy) ?? [];
        return { members, network: members.length ? `panel-net-${proxy}` : "" };
      };
      if (r.method === "GET") return send(200, view());
      if (r.method !== "PUT") return send(404, { error: "not_found" });
      const members = (body as { members?: string[] }).members ?? [];
      if (members.some((u) => u === proxy || !this.servers.has(u))) return send(400, { error: "bad_request", message: "bad network member" });
      if (members.length) this.proxyNetworks.set(proxy, [...new Set(members)]);
      else this.proxyNetworks.delete(proxy);
      return send(200, view());
    }
    if (r.method === "POST" && path === "/api/git/host-key") return this.gitHostKeys ? send(200, { keys: this.gitHostKeys }) : send(422, { error: "host_unreachable", message: "no SSH server reachable" });
    const dpm = /^\/api\/servers\/([0-9a-f-]{36})\/deploy(?:\/(\d+)\/cancel)?$/.exec(path);
    if (dpm) {
      const uuid = dpm[1]!;
      const s = this.servers.get(uuid);
      if (!s) return send(404, { error: "not_found" });
      const cur = this.deploys.get(uuid);
      if (dpm[2]) {
        if (!cur || Number(cur.req.deploy_id) !== Number(dpm[2])) return send(404, { error: "not_running" });
        if (cur.phase === "publishing") return send(409, { error: "not_cancellable" });
        this.deploys.delete(uuid);
        return send(202);
      }
      if (r.method === "GET") return send(200, { deploy: cur ? { deploy_id: cur.req.deploy_id, phase: cur.phase, started_at: new Date().toISOString(), cancellable: cur.phase !== "publishing", log: cur.log, commit: null } : null });
      if (s.spec.type !== "web") return send(400, { error: "bad_request", message: "git deploy is only available for websites" });
      if (cur) return send(409, { error: "deploy_running" });
      if (this.diskFull) return send(507, { error: "disk_exceeded" });
      this.deploys.set(uuid, { req: body as Record<string, unknown>, phase: "fetching", log: ["Fetching"] });
      return send(202);
    }
    const pbm = /^\/api\/servers\/([0-9a-f-]{36})\/publish\/(\d+)(?:\/(data|copy|swap|rollback))?$/.exec(path);
    if (pbm) return this.handlePublish(pbm[1]!, pbm[2]!, pbm[3] ?? "", r, rawBuf, send);
    const tm = /^\/api\/servers\/([0-9a-f-]{36})\/transfer\/(export|import|copy)$/.exec(path);
    if (tm) {
      const s = this.servers.get(tm[1]!);
      if (!s) return send(404, { error: "not_found" });
      const stopped = (st: string) => st === "offline" || st === "install_failed" || st === "sleeping";
      const live = tm[2] === "export" && query.get("live") === "1";
      if (!stopped(s.state) && !(live && s.state !== "installing")) return send(409, { error: "invalid_state" });
      const fs = this.fs(tm[1]!);
      if (tm[2] === "copy") {
        if (this.copyUnsupported) return send(404, { error: "not_found", message: "unknown path" });
        const b = (body ?? {}) as { source_uuid?: string; live?: boolean };
        const src = this.servers.get(b.source_uuid ?? "");
        if (!src || b.source_uuid === tm[1]) return send(src ? 400 : 404, { error: src ? "bad_request" : "not_found" });
        if (!stopped(src.state) && !(b.live && src.state !== "installing")) return send(409, { error: "invalid_state" });
        if (this.exportFails) return send(500, { error: "internal", message: "copy kapot" });
        if (this.diskFull) return send(507, { error: "disk_exceeded" });
        if (this.transferHold) await this.transferHold();
        const from = this.fs(b.source_uuid!);
        for (const [p, c] of from.files) fs.files.set(p, c);
        for (const d of from.dirs) fs.dirs.add(d);
        return send(204);
      }
      if (tm[2] === "export") {
        if (this.exportFails) return send(500, { error: "internal", message: "export kapot" });
        const internal = query.get("exclude_internal") === "1" ? (p: string) => /^\/\.panel-/.test(p) : () => false;
        return send(200, new Raw(JSON.stringify({ files: [...fs.files].filter(([p]) => !internal(p)), dirs: [...fs.dirs].filter((p) => !internal(p)) })));
      }
      if (this.diskFull) return send(507, { error: "disk_exceeded" });
      if (this.transferHold) await this.transferHold();
      // Echte tar (import vanuit Pterodactyl/Pelican) of de JSON-"tar" van exportData hierboven.
      if (rawBuf[0] !== 0x7b) {
        const t = parseTar(rawBuf);
        for (const [p, c] of t.files) fs.files.set(p, Buffer.from(c).toString());
        for (const d of t.dirs) fs.dirs.add(d);
        this.importedTars.push({ uuid: tm[1]!, bytes: rawBuf.length });
        return send(204);
      }
      const t = JSON.parse(raw) as { files: [string, string][]; dirs: string[] };
      for (const [p, c] of t.files) fs.files.set(p, c);
      for (const d of t.dirs) fs.dirs.add(d);
      return send(204);
    }
    const m = /^\/api\/servers\/([0-9a-f-]{36})(\/[a-z-]+)?$/.exec(path);
    if (path === "/api/system" && r.method === "GET") {
      return send(200, {
        version: "fake-1.0",
        disk_quota_mode: "soft",
        cpu_count: 4,
        memory_total_bytes: 8 * 1024 ** 3,
        memory_used_bytes: 2 * 1024 ** 3,
        disk_total_bytes: 100 * 1024 ** 3,
        disk_free_bytes: 50 * 1024 ** 3,
        docker_version: "27.0",
        server_count: this.servers.size,
      });
    }
    if (path === "/api/servers" && r.method === "GET") return send(200, [...this.servers.keys()].map((u) => this.state(u)));
    if (path === "/api/servers" && r.method === "POST") {
      const spec = body as DaemonServerSpec;
      const skip = (spec as { skip_install?: boolean }).skip_install === true;
      this.servers.set(spec.uuid, { spec, state: skip ? "offline" : "installing", installedAt: skip ? new Date().toISOString() : null });
      return send(202, this.state(spec.uuid));
    }
    if (path === "/api/stats" && r.method === "GET") {
      if (!this.statsBatch) return send(404, { error: "not_found" });
      const running = [...this.servers.entries()].filter(([, v]) => v.state === "online" || v.state === "starting");
      return send(200, { servers: running.map(([u, v]) => ({ uuid: u, ...this.statsOf(u, v.spec, v.state) })) });
    }
    if (!m) return send(404, { error: "not_found" });
    const uuid = m[1]!;
    const sub = m[2] ?? "";
    const s = this.servers.get(uuid);
    if (!s) return send(404, { error: "not_found" });
    switch (`${r.method} ${sub}`) {
      case "GET ":
        return send(200, this.state(uuid));
      case "PUT ":
        s.spec = body as DaemonServerSpec;
        return send(200, this.state(uuid));
      case "DELETE ":
        this.servers.delete(uuid);
        this.proxyNetworks.delete(uuid);
        for (const [p, list] of this.proxyNetworks) {
          const next = list.filter((x) => x !== uuid);
          if (next.length) this.proxyNetworks.set(p, next);
          else this.proxyNetworks.delete(p);
        }
        return send(204);
      case "POST /install":
        s.state = "installing";
        return send(202);
      case "POST /power": {
        const action = (body as { action: string }).action;
        if (s.state === "installing") return send(409, { error: "invalid_state", message: "installing" });
        s.state = action === "start" || action === "restart" ? "starting" : "offline";
        return send(202);
      }
      case "POST /image-update":
        return send(202);
      case "POST /commands": {
        if (s.state !== "online" && s.state !== "starting") return send(409, { error: "not_running" });
        for (const c of ((r.body as { commands?: string[] } | undefined)?.commands ?? [])) {
          this.commands.set(uuid, [...(this.commands.get(uuid) ?? []), c]);
          const out = this.onCommand?.(uuid, c);
          if (out?.length) this.consoleLines.set(uuid, [...(this.consoleLines.get(uuid) ?? []), ...out].slice(-500));
        }
        return send(204);
      }
      case "GET /logs": {
        const n = Math.min(500, Math.max(1, Number(query.get("lines") ?? "100")));
        return send(200, { lines: (this.consoleLines.get(uuid) ?? []).slice(-n) });
      }
      case "POST /exec":
        if (s.state !== "online" && s.state !== "starting") return send(409, { error: "not_running" });
        return send(200, this.execResult);
      case "GET /players":
        return send(200, s.state === "online" ? this.players : { online: null, max: null, version: null });
      case "GET /stats":
        return send(200, this.statsOf(uuid, s.spec, s.state));
      default:
        return send(404, { error: "not_found" });
    }
  }

  private async handlePublish(uuid: string, id: string, op: string, r: RecordedRequest, rawBuf: Buffer, send: (s: number, b?: unknown) => void) {
    if (this.publishUnsupported) return send(404, { error: "not_found", message: "unknown path" });
    const s = this.servers.get(uuid);
    if (!s) return send(404, { error: "not_found" });
    const key = `${uuid}:${id}`;
    const stopped = s.state === "offline" || s.state === "install_failed" || s.state === "sleeping";
    const internal = (p: string) => /^\/\.panel-/.test(p);
    const fs = this.fs(uuid);
    const copyFs = (f: { files: Map<string, string>; dirs: Set<string> }) => ({ files: new Map(f.files), dirs: new Set(f.dirs) });
    if (op === "data" || op === "copy") {
      if (s.state === "installing") return send(409, { error: "invalid_state" });
      if (this.diskFull) return send(507, { error: "disk_exceeded" });
      let src: { files: Map<string, string>; dirs: Set<string> };
      if (op === "copy") {
        const b = (r.body ?? {}) as { source_uuid?: string };
        if (!b.source_uuid || !this.servers.has(b.source_uuid)) return send(404, { error: "not_found" });
        if (this.exportFails) return send(500, { error: "internal", message: "copy kapot" });
        if (this.transferHold) await this.transferHold();
        src = this.fs(b.source_uuid);
      } else {
        if (this.transferHold) await this.transferHold();
        const t = JSON.parse(rawBuf.toString()) as { files: [string, string][]; dirs: string[] };
        src = { files: new Map(t.files), dirs: new Set(t.dirs) };
      }
      const next = { files: new Map([...src.files].filter(([p]) => !internal(p))), dirs: new Set([...src.dirs].filter((p) => !internal(p))) };
      this.publishes.set(key, { next, old: null });
      return send(204);
    }
    const st = this.publishes.get(key);
    if (op === "swap") {
      if (!st) return send(404, { error: "not_prepared" });
      if (!stopped) return send(409, { error: "invalid_state" });
      if (this.publishSwapFails) return send(500, { error: "internal", message: "swap kapot" });
      const pats = ((r.body as { exclude?: string[] } | undefined)?.exclude ?? []).map((p) => {
        const dirOnly = p.endsWith("/");
        let g = p.replace(/\/+$/, "");
        const anchored = g.startsWith("/") || g.includes("/");
        g = g.replace(/^\/+/, "");
        const re = new RegExp(`^${g.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
        return { re, anchored, dirOnly };
      });
      const isDir = (f: { dirs: Set<string> }, p: string) => f.dirs.has(p);
      const excluded = (f: { dirs: Set<string> }, p: string) => {
        // p of een van zijn ouders matcht
        const parts = p.split("/").filter(Boolean);
        for (let i = 1; i <= parts.length; i++) {
          const sub = "/" + parts.slice(0, i).join("/");
          const rel = sub.slice(1);
          for (const x of pats) {
            if (x.dirOnly && !(i < parts.length || isDir(f, sub))) continue;
            if (x.re.test(x.anchored ? rel : parts[i - 1]!)) return true;
          }
        }
        return false;
      };
      const old = copyFs(fs);
      const kept: string[] = [];
      fs.files.clear();
      fs.dirs.clear();
      fs.dirs.add("/");
      for (const [p, c] of st.next.files) if (!excluded(st.next, p)) fs.files.set(p, c);
      for (const d of st.next.dirs) if (!excluded(st.next, d)) fs.dirs.add(d);
      for (const [p, c] of old.files) {
        if (internal(p) || excluded(old, p)) {
          fs.files.set(p, c);
          if (!internal(p)) kept.push(`kept ${p}`);
        }
      }
      for (const d of old.dirs) if (internal(d) || excluded(old, d)) fs.dirs.add(d);
      st.old = old;
      return send(200, { log: kept });
    }
    if (op === "rollback") {
      if (st?.old) {
        fs.files.clear();
        fs.dirs.clear();
        for (const [p, c] of st.old.files) fs.files.set(p, c);
        for (const d of st.old.dirs) fs.dirs.add(d);
      }
      this.publishes.delete(key);
      return send(204);
    }
    if (op === "" && r.method === "DELETE") {
      this.publishes.delete(key);
      return send(204);
    }
    return send(404, { error: "not_found" });
  }

  fs(uuid: string) {
    if (!this.files.has(uuid)) this.files.set(uuid, new Map());
    if (!this.dirs.has(uuid)) this.dirs.set(uuid, new Set(["/"]));
    return { files: this.files.get(uuid)!, dirs: this.dirs.get(uuid)! };
  }

  private entry(path: string, isDir: boolean, size: number) {
    return { name: path.split("/").pop()!, path, is_directory: isDir, is_symlink: false, size, mode: isDir ? "drwxr-xr-x" : "-rw-r--r--", mime_type: isDir ? "inode/directory" : "text/plain", modified_at: "2026-01-01T00:00:00Z" };
  }

  private handleFiles(uuid: string, op: string, r: RecordedRequest, q: URLSearchParams, raw: string, send: (s: number, b?: unknown) => void) {
    if (!this.servers.has(uuid)) return send(404, { error: "not_found" });
    const { files, dirs } = this.fs(uuid);
    const b = (r.body ?? {}) as { path?: string; from?: string; to?: string; paths?: string[]; root?: string; query?: string; content?: boolean; limit?: number; mode?: string; dir_mode?: string; allow_special?: boolean };
    const writes = ["contents:PUT", "mkdir:POST", "compress:POST", "decompress:POST"];
    if (this.diskFull && writes.includes(`${op}:${r.method}`)) return send(507, { error: "disk_exceeded", message: "disk vol" });
    const parent = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
    switch (`${op}:${r.method}`) {
      case "list:GET": {
        const dir = q.get("path") ?? "/";
        if (!dirs.has(dir)) return send(404, { error: "not_found" });
        const out = [
          ...[...dirs].filter((d) => d !== "/" && parent(d) === dir).map((d) => this.entry(d, true, 0)),
          ...[...files].filter(([f]) => parent(f) === dir).map(([f, c]) => this.entry(f, false, c.length)),
        ];
        return send(200, out);
      }
      case "contents:GET": {
        const c = files.get(q.get("path") ?? "");
        if (c === undefined) return send(404, { error: "not_found" });
        if (c.length > 5 * 1024 * 1024) return send(413, { error: "too_large" });
        return send(200, new Raw(c));
      }
      case "contents:PUT":
        files.set(q.get("path")!, raw);
        return send(204);
      case "mkdir:POST":
        if (dirs.has(b.path!)) return send(409, { error: "exists" });
        dirs.add(b.path!);
        return send(204);
      case "rename:POST": {
        const c = files.get(b.from!);
        if (c === undefined) return send(404, { error: "not_found" });
        files.delete(b.from!);
        files.set(b.to!, c);
        return send(204);
      }
      case "delete:POST":
        for (const p of b.paths ?? []) {
          files.delete(p);
          dirs.delete(p);
        }
        return send(204);
      case "compress:POST": {
        const path = `${b.root === "/" ? "" : b.root}/archive.tar.gz`;
        files.set(path, "tgz");
        return send(200, this.entry(path, false, 3));
      }
      case "decompress:POST":
        if (!files.has(b.path!)) return send(404, { error: "not_found" });
        return send(204);
      case "search:POST": {
        const q = (b.query ?? "").toLowerCase();
        const root = b.path ?? "/";
        if (!dirs.has(root)) return send(404, { error: "not_found" });
        const under = (p: string) => root === "/" || p.startsWith(`${root}/`);
        const name = (p: string) => p.split("/").pop()!.toLowerCase();
        const hits = b.content
          ? [...files].filter(([f]) => under(f)).flatMap(([f, c]) => {
              const matches = c.split("\n").flatMap((line, i) => (line.toLowerCase().includes(q) ? [{ line: i + 1, text: line }] : [])).slice(0, 5);
              return matches.length ? [{ entry: this.entry(f, false, c.length), matches }] : [];
            })
          : [
              ...[...dirs].filter((d) => d !== "/" && under(d) && name(d).includes(q)).map((d) => ({ entry: this.entry(d, true, 0), matches: [] })),
              ...[...files].filter(([f]) => under(f) && name(f).includes(q)).map(([f, c]) => ({ entry: this.entry(f, false, c.length), matches: [] })),
            ];
        const limit = b.limit || 200;
        return send(200, { results: hits.slice(0, limit), truncated: hits.length > limit, timed_out: false });
      }
      case "chmod:POST": {
        const valid = (m?: string) => !!m && /^[0-7]{3,4}$/.test(m) && (b.allow_special || m.length === 3 || m[0] === "0");
        if (!valid(b.mode) || (b.dir_mode !== undefined && !valid(b.dir_mode))) return send(400, { error: "bad_mode", message: "invalid mode" });
        for (const p of b.paths ?? []) if (!files.has(p) && !dirs.has(p)) return send(404, { error: "not_found" });
        return send(200, { changed: (b.paths ?? []).length });
      }
      default:
        return send(404, { error: "not_found" });
    }
  }

  private state(uuid: string): DaemonServerState {
    const s = this.servers.get(uuid)!;
    return { uuid, state: s.state, disk_bytes: 0, disk_exceeded: false, started_at: null, installed_at: s.installedAt };
  }
}
