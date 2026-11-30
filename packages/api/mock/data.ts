/** Voorbeelddata voor de mock. Domeinen altijd *.test (zie CLAUDE.md). */
import type * as s from "../schemas";

const d = (iso: string) => new Date(iso);

export const users: s.UserPublic[] = [
  { id: 1, discordId: "100000000000000001", name: "sanne", avatarUrl: null },
  { id: 2, discordId: "100000000000000002", name: "blokgenoot", avatarUrl: null },
  { id: 3, discordId: "100000000000000003", name: null, avatarUrl: null }, // vooraf aangemaakt, nog niet ingelogd
];

export const nodes: s.Node[] = [
  { id: 1, name: "node1", fqdn: "node1.test", daemonPort: 8080, sftpPort: 2022, maxRamMb: 6144, maxDiskMb: 200_000, s3TargetId: 1, diskQuotaMode: "soft", isLocal: true, supportsDomains: true, publicPort: 443, publicIp: null, joinState: null, httpRelayNodeId: null, httpMode: "direct", role: "full" },
];

export const templates: s.TemplateDetail[] = [
  {
    id: 1,
    slug: "paper",
    name: "Paper",
    type: "game",
    version: 1,
    description: "Paper Minecraft server",
    serverCount: 2,
    yaml: "schema: 1\nslug: paper\n# zie templates/game/paper.yaml\n",
    variables: [
      { key: "MINECRAFT_VERSION", name: "Minecraft version", description: "e.g. 1.21.4 or latest", default: "latest", userEditable: true, pattern: "^(latest|\\d+\\.\\d+(\\.\\d+)?)$" },
    ],
    ports: [],
    recommended: null,
  },
  { id: 2, slug: "static", name: "Static site", type: "web", version: 1, description: "nginx", serverCount: 1, yaml: "schema: 1\nslug: static\n", variables: [], ports: [], recommended: null },
  {
    id: 3,
    slug: "valheim",
    name: "Valheim",
    type: "game",
    version: 1,
    description: "Valheim dedicated server (SteamCMD)",
    serverCount: 0,
    yaml: "schema: 1\nslug: valheim\n# zie templates/game/valheim.yaml\n",
    variables: [
      { key: "SERVER_NAME", name: "Server name", description: null, default: "My Valheim server", userEditable: true, pattern: "^[A-Za-z0-9 _.,!?#()+:'-]{1,64}$" },
      { key: "SERVER_PASSWORD", name: "Password", description: "At least 5 characters", default: "", userEditable: true, pattern: "^[A-Za-z0-9!#%()*+,.:;=?@^_~-]{5,64}$" },
    ],
    ports: [
      { env: "SERVER_PORT", name: "Game", protocol: "udp", offset: null, exact: false, required: false },
      { env: "QUERY_PORT", name: "Steam query", protocol: "udp", offset: 1, exact: true, required: false },
    ],
    recommended: { ramMb: 4096, diskMb: 4096 },
  },
  {
    id: 4,
    slug: "fabric",
    name: "Fabric",
    type: "game",
    version: 1,
    description: "Fabric Minecraft server (mods)",
    serverCount: 0,
    yaml: "schema: 1\nslug: fabric\n# zie templates/game/fabric.yaml\n",
    variables: [
      { key: "MINECRAFT_VERSION", name: "Minecraft version", description: null, default: "latest", userEditable: true, pattern: "^(latest|[0-9]+(\\.[0-9]+){1,2})$" },
      { key: "LOADER_VERSION", name: "Loader version", description: null, default: "latest", userEditable: true, pattern: "^(latest|[0-9]+(\\.[0-9]+){1,3})$" },
    ],
    ports: [],
    recommended: { ramMb: 2048, diskMb: 4096 },
  },
  {
    id: 5,
    slug: "folia",
    name: "Folia",
    type: "game",
    version: 1,
    description: "Folia Minecraft server (regionised multithreading)",
    serverCount: 0,
    yaml: "schema: 1\nslug: folia\n# zie templates/game/folia.yaml\n",
    variables: [
      { key: "MINECRAFT_VERSION", name: "Minecraft version", description: null, default: "latest", userEditable: true, pattern: "^(latest|[0-9]+(\\.[0-9]+){1,2}(-[A-Za-z0-9.-]+)?)$" },
      { key: "BUILD", name: "Build", description: null, default: "latest", userEditable: true, pattern: "^(latest|[0-9]+)$" },
    ],
    ports: [],
    recommended: { ramMb: 2048, diskMb: 4096 },
  },
  {
    id: 6,
    slug: "velocity",
    name: "Velocity",
    type: "game",
    version: 1,
    description: "Velocity proxy for a Minecraft network",
    serverCount: 0,
    yaml: "schema: 1\nslug: velocity\n# zie templates/game/velocity.yaml\n",
    variables: [
      { key: "VELOCITY_VERSION", name: "Velocity version", description: null, default: "latest", userEditable: true, pattern: "^(latest|[0-9]+(\\.[0-9]+){1,2}(-[A-Za-z0-9.-]+)?)$" },
      { key: "BUILD", name: "Build", description: null, default: "latest", userEditable: true, pattern: "^(latest|[0-9]+)$" },
    ],
    ports: [],
    recommended: { ramMb: 2048, diskMb: 4096 },
  },
  {
    id: 7,
    slug: "satisfactory",
    name: "Satisfactory",
    type: "game",
    version: 1,
    description: "Satisfactory dedicated server (SteamCMD)",
    serverCount: 0,
    yaml: "schema: 1\nslug: satisfactory\n# zie templates/game/satisfactory.yaml\n",
    variables: [{ key: "MAX_PLAYERS", name: "Max players", description: "1-64", default: "4", userEditable: true, pattern: "^([1-9]|[1-5][0-9]|6[0-4])$" }],
    ports: [
      { env: "SERVER_PORT", name: "Game + server API", protocol: "both", offset: null, exact: false, required: false },
      { env: "RELIABLE_PORT", name: "Reliable messaging", protocol: "tcp", offset: 1111, exact: false, required: true },
    ],
    recommended: { ramMb: 12288, diskMb: 15360 },
  },
  ...(["8.3", "8.4"] as const).map((v, i): s.TemplateDetail => ({
    id: 8 + i,
    slug: `php-${v.replace(".", "-")}`,
    name: `PHP ${v} (nginx + PHP-FPM)`,
    type: "web",
    version: 1,
    description: `nginx with PHP ${v}`,
    serverCount: 0,
    yaml: `schema: 1\nslug: php-${v.replace(".", "-")}\n`,
    variables: [
      { key: "PHP_MEMORY_LIMIT", name: "PHP memory limit", description: "e.g. 256M", default: "256M", userEditable: true, pattern: "^[0-9]{2,5}M$" },
      { key: "PHP_INI_SCAN_DIR", name: "PHP ini scan dir", description: null, default: "/usr/local/etc/php/conf.d", userEditable: false, pattern: null },
    ],
    ports: [],
    recommended: null,
  })),
];

export const allocations: s.Allocation[] = [
  { id: 1, nodeId: 1, ip: "203.0.113.10", port: 25565, serverUuid: "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6", primary: true, role: "game", protocol: "both", label: null },
  { id: 2, nodeId: 1, ip: "203.0.113.10", port: 25566, serverUuid: "3a1d9b7c-5e6f-4a8b-9c0d-112233445566", primary: true, role: "game", protocol: "both", label: null },
  { id: 3, nodeId: 1, ip: "203.0.113.10", port: 25567, serverUuid: null, primary: false, role: "game", protocol: "both", label: null },
  { id: 4, nodeId: 1, ip: "203.0.113.10", port: 25568, serverUuid: null, primary: false, role: "game", protocol: "both", label: null },
];

const limits = { cpuPct: 200, ramMb: 4096, swapMb: 0, diskMb: 20_000 };

export const servers: (Omit<s.ServerDetail, "terminal"> & { ownerId: number })[] = [
  {
    uuid: "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6",
    shortId: "8f6c1a2e",
    name: "SMP",
    type: "game",
    status: "online",
    templateName: "Paper",
    templateSlug: "paper",
    nodeName: "node1",
    primaryAddress: "203.0.113.10:25565",
    limits,
    isOwner: true,
    owner: users[0]!,
    ownerId: 1,
    permissions: [],
    allocations: [allocations[0]!],
    variables: [{ key: "MINECRAFT_VERSION", name: "Minecraft version", description: null, value: "1.21.4", default: "latest", userEditable: true, pattern: null }],
    node: { id: 1, name: "node1", fqdn: "node1.test", supportsDomains: true },
    sftp: { host: "node1.test", port: 2022, username: "sanne.8f6c1a2e" },
    suspended: null,
    network: { role: "none", members: [], proxy: null, connectAddress: null, forcedHosts: [], forcedHostSuggestions: [] },
    domainsAllowed: false,
    sleep: { supported: true, enabled: true, idleMinutes: 10 },
    imageUpdate: { policy: null, effectivePolicy: "notify", available: true, reinstallRequired: false, checkedAt: new Date("2026-11-27T04:10:00Z") },
    installedAt: d("2026-11-20T10:00:00Z"),
    createdAt: d("2026-11-20T09:58:00Z"),
  },
  {
    uuid: "3a1d9b7c-5e6f-4a8b-9c0d-112233445566",
    shortId: "3a1d9b7c",
    name: "Creative",
    type: "game",
    status: "offline",
    templateName: "Paper",
    templateSlug: "paper",
    nodeName: "node1",
    primaryAddress: "203.0.113.10:25566",
    limits: { ...limits, ramMb: 2048 },
    isOwner: false,
    owner: users[1]!,
    ownerId: 2,
    permissions: [],
    allocations: [allocations[1]!],
    variables: [],
    node: { id: 1, name: "node1", fqdn: "node1.test", supportsDomains: true },
    sftp: { host: "node1.test", port: 2022, username: "sanne.3a1d9b7c" },
    suspended: null,
    network: { role: "none", members: [], proxy: null, connectAddress: null, forcedHosts: [], forcedHostSuggestions: [] },
    domainsAllowed: false,
    sleep: { supported: true, enabled: false, idleMinutes: 10 },
    imageUpdate: { policy: "auto", effectivePolicy: "auto", available: false, reinstallRequired: false, checkedAt: new Date("2026-11-27T04:10:00Z") },
    installedAt: d("2026-11-21T10:00:00Z"),
    createdAt: d("2026-11-21T09:58:00Z"),
  },
  {
    uuid: "c0ffee00-1234-4abc-8def-0123456789ab",
    shortId: "c0ffee00",
    name: "harbor-panel.test",
    type: "web",
    status: "installing",
    templateName: "Static site",
    templateSlug: "static",
    nodeName: "node1",
    primaryAddress: "harbor-panel.test",
    limits: { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 2000 },
    isOwner: true,
    owner: users[0]!,
    ownerId: 1,
    permissions: [],
    allocations: [],
    variables: [],
    node: { id: 1, name: "node1", fqdn: "node1.test", supportsDomains: true },
    sftp: { host: "node1.test", port: 2022, username: "sanne.c0ffee00" },
    suspended: null,
    network: { role: "none", members: [], proxy: null, connectAddress: null, forcedHosts: [], forcedHostSuggestions: [] },
    domainsAllowed: false,
    sleep: { supported: false, enabled: false, idleMinutes: 10 },
    imageUpdate: { policy: null, effectivePolicy: "notify", available: true, reinstallRequired: true, checkedAt: new Date("2026-11-27T04:10:00Z") },
    installedAt: null,
    createdAt: d("2026-11-25T09:58:00Z"),
  },
];

export const domains: s.Domain[] = [
  { id: 1, serverUuid: "c0ffee00-1234-4abc-8def-0123456789ab", hostname: "harbor-panel.test", protocol: "http", targetPort: null, redirectTo: null, wildcard: false, dnsProviderId: null, sslStatus: "pending", dnsStatus: "missing", lastCheckedAt: d("2026-11-25T10:00:00Z"), readOnly: false },
  { id: 2, serverUuid: "c0ffee00-1234-4abc-8def-0123456789ab", hostname: "www.harbor-panel.test", protocol: "http", targetPort: null, redirectTo: "harbor-panel.test", wildcard: false, dnsProviderId: null, sslStatus: "pending", dnsStatus: "missing", lastCheckedAt: null, readOnly: false },
];

export const files: s.FileEntry[] = [
  { name: "plugins", path: "/plugins", isDirectory: true, isSymlink: false, size: 4096, mode: "drwxr-xr-x", mimeType: "inode/directory", modifiedAt: d("2026-11-24T12:00:00Z") },
  { name: "world", path: "/world", isDirectory: true, isSymlink: false, size: 4096, mode: "drwxr-xr-x", mimeType: "inode/directory", modifiedAt: d("2026-11-26T03:00:00Z") },
  { name: "server.properties", path: "/server.properties", isDirectory: false, isSymlink: false, size: 1432, mode: "-rw-r--r--", mimeType: "text/plain", modifiedAt: d("2026-11-24T12:00:00Z") },
  { name: "server.jar", path: "/server.jar", isDirectory: false, isSymlink: false, size: 48_000_000, mode: "-rw-r--r--", mimeType: "application/java-archive", modifiedAt: d("2026-11-20T10:00:00Z") },
];

export const fileContents: Record<string, string> = {
  "/server.properties": "motd=Harbor SMP\nserver-port=25565\nmax-players=20\nonline-mode=true\n",
};

export const backups: s.Backup[] = [
  { id: 1, serverUuid: "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6", name: "daily 2026-11-26", sizeBytes: 812_000_000, sha256: "a".repeat(64), md5: "b".repeat(32), status: "completed", includesDatabases: false, error: null, createdAt: d("2026-11-26T03:00:00Z"), completedAt: d("2026-11-26T03:04:10Z"), kind: "full", snapshotId: null, addedBytes: null, encrypted: true, lockedUntil: null, verification: { status: "ok", at: d("2026-11-27T04:00:00Z"), error: null, files: 18_342, bytes: 1_904_000_000, databases: [], kind: "full", md5Checked: true, readDataPercent: null, sampleFile: null, durationMs: 95_000 } },
];

export const schedules: s.Schedule[] = [
  { id: 1, serverUuid: "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6", name: "Daily restart", cron: "0 5 * * *", action: "restart", payload: null, active: true, lastRunAt: d("2026-11-26T04:00:00Z"), nextRunAt: d("2026-11-27T04:00:00Z"), lastResult: "ok", lastOutput: null, countdown: { warnings: [600, 300, 60, 10], message: null, language: "nl", onlyWithPlayers: true } },
];

export const activity: s.ActivityEntry[] = [
  { id: 3, action: "server.power.start", user: users[0]!, serverUuid: servers[0]!.uuid, serverName: "SMP", metadata: {}, ip: "198.51.100.7", at: d("2026-11-26T08:01:00Z") },
  { id: 2, action: "admin.server.create", user: users[0]!, serverUuid: servers[1]!.uuid, serverName: "Creative", metadata: { template: "paper" }, ip: "198.51.100.7", at: d("2026-11-21T09:58:00Z") },
  { id: 1, action: "auth.login", user: users[0]!, serverUuid: null, serverName: null, metadata: { method: "discord" }, ip: "198.51.100.7", at: d("2026-11-20T09:00:00Z") },
];
