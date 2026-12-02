/**
 * Echte DNS-stack voor tests, zoals in deploy/docker-compose.yml (profiel dns): Postgres (database pdns via
 * ensurePdnsDatabase), PowerDNS met deploy/dns/pdns.conf en dnsdist met deploy/dns/dnsdist.conf, op een eigen netwerk.
 * Alleen 127.0.0.1 met willekeurige poorten (nooit 53 op de host). Labels: panel.test=true, panel.instance=<eigen>,
 * panel.agent=<AGENT>, panel.api.pid=<pid> (reapStale ruimt containers van dode processen op).
 */
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ensurePdnsDatabase } from "../dns/bootstrap";
import { AGENT, reapStale } from "./docker-pg";
import { docker } from "./docker";

export const PDNS_IMAGE = "powerdns/pdns-auth-50:5.0.10@sha256:cdfeac364469d41adc908e20c605a544e97ed9bf1401735705671fc9456a29c7";
export const DNSDIST_IMAGE = "powerdns/dnsdist-20:2.0.12@sha256:f77615179b015637b8736d550343c99235c01539ac60dcfa4a6e02f4ffc46d05";
const DEPLOY_DNS = fileURLToPath(new URL("../../../../deploy/dns", import.meta.url));

export interface DnsStack {
  apiUrl: string;
  apiKey: string;
  /** dnsdist (zoals het internet hem ziet): 127.0.0.1 met deze poorten. */
  udpPort: number;
  tcpPort: number;
  /** PowerDNS-database (als superuser) voor controles. */
  pgUrl: string;
  /** Docker-netwerk van de stack (voor extra containers in tests). */
  network: string;
  instance: string;
  /** Containernamen. */
  names: { pg: string; pdns: string; dnsdist: string };
  logs: () => Promise<string>;
  stop: () => Promise<void>;
}

const hostPort = async (id: string, p: string) => Number((await docker("port", id, p)).split("\n")[0]!.split(":").pop());

export async function startDnsStack(opts: { rateLimitQps?: number; blockQps?: number } = {}): Promise<DnsStack> {
  await reapStale().catch(() => {});
  const instance = `${AGENT}-dns-${process.pid}-${randomBytes(3).toString("hex")}`;
  const labels = ["--label", "panel.test=true", "--label", `panel.instance=${instance}`, "--label", `panel.agent=${AGENT}`, "--label", `panel.api.pid=${process.pid}`];
  const network = instance;
  const apiKey = randomBytes(24).toString("hex");
  const dbPassword = randomBytes(16).toString("hex");
  const names = { pg: `${instance}-pg`, pdns: `${instance}-pdns`, dnsdist: `${instance}-dnsdist` };
  const stop = async () => {
    await docker("rm", "-f", "-v", names.dnsdist, names.pdns, names.pg).catch(() => {});
    await docker("network", "rm", network).catch(() => {});
  };
  try {
    await docker("network", "create", ...labels, network);
    await docker(
      "run", "-d", "--quiet", "--rm", ...labels, "--name", names.pg, "--network", network, "--network-alias", "postgres",
      "--tmpfs", "/var/lib/postgresql/data", "-e", "POSTGRES_PASSWORD=test", "-e", "POSTGRES_USER=panel", "-e", "POSTGRES_DB=panel",
      "-p", "127.0.0.1::5432", "postgres:16-alpine", "-c", "fsync=off", "-c", "synchronous_commit=off",
    );
    const pgPort = await hostPort(names.pg, "5432/tcp");
    const pgUrl = `postgres://panel:test@127.0.0.1:${pgPort}/panel`;
    // Wachten tot Postgres na de init-herstart echt draait.
    let ok = 0;
    for (const deadline = Date.now() + 60_000; ok < 2 && Date.now() < deadline; ) {
      try {
        await docker("exec", names.pg, "psql", "-U", "panel", "-d", "panel", "-h", "127.0.0.1", "-c", "select 1");
        ok++;
        if (ok < 2) await new Promise((r) => setTimeout(r, 700));
      } catch {
        ok = 0;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    await ensurePdnsDatabase(pgUrl, dbPassword);
    await docker(
      "run", "-d", "--quiet", "--rm", ...labels, "--name", names.pdns, "--network", network, "--network-alias", "panel-pdns",
      "--read-only", "--tmpfs", "/etc/powerdns/pdns.d:uid=953,gid=953", "--tmpfs", "/var/run/pdns:uid=953,gid=953", "--tmpfs", "/tmp",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
      "-v", `${DEPLOY_DNS}/pdns.conf:/etc/powerdns/pdns.conf:ro`, "-v", `${DEPLOY_DNS}/templates.d:/etc/powerdns/templates.d:ro`,
      "-e", "TEMPLATE_FILES=panel", "-e", "PDNS_DB_HOST=postgres", "-e", `PDNS_DB_PASSWORD=${dbPassword}`, "-e", `PDNS_API_KEY=${apiKey}`,
      "-e", "PDNS_RESOLVER=127.0.0.1",
      "-p", "127.0.0.1::8081", PDNS_IMAGE,
    );
    await docker(
      "run", "-d", "--quiet", "--rm", ...labels, "--name", names.dnsdist, "--network", network,
      "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
      "-v", `${DEPLOY_DNS}/dnsdist.conf:/etc/dnsdist/dnsdist.conf:ro`,
      "-e", "PDNS_BACKEND=panel-pdns:5300", "-e", `DNS_RATE_LIMIT_QPS=${opts.rateLimitQps ?? 50}`, "-e", `DNS_BLOCK_QPS=${opts.blockQps ?? 500}`,
      "-p", "127.0.0.1::53/udp", "-p", "127.0.0.1::53/tcp", DNSDIST_IMAGE,
    );
    const apiUrl = `http://127.0.0.1:${await hostPort(names.pdns, "8081/tcp")}`;
    const udpPort = await hostPort(names.dnsdist, "53/udp");
    const tcpPort = await hostPort(names.dnsdist, "53/tcp");
    const logs = async () => {
      const out: string[] = [];
      for (const n of [names.pdns, names.dnsdist]) out.push(`--- ${n}\n${await docker("logs", "--tail", "60", n).catch((e) => String(e))}`);
      return out.join("\n");
    };
    // API klaar?
    for (const deadline = Date.now() + 60_000; ; ) {
      try {
        const r = await fetch(`${apiUrl}/api/v1/servers/localhost`, { headers: { "X-API-Key": apiKey }, signal: AbortSignal.timeout(2000) });
        if (r.ok) break;
      } catch {
        /* nog niet */
      }
      if (Date.now() > deadline) throw new Error(`PowerDNS does not start:\n${await logs()}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    return { apiUrl, apiKey, udpPort, tcpPort, pgUrl, network, instance, names, logs, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
