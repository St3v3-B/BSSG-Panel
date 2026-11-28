/**
 * Een paar sleutels van /etc/panel/panel.env wijzigen vanuit het panel (wizard, Admin > Instellingen), via de
 * lokale daemon: PUT /api/panel-env (allowlist, validatie, atomisch schrijven; daarna past de daemon het toe met
 * `docker compose up -d`, waarbij ook dit panel herstart). Tot die herstart ziet dit proces de nieuwe waarden al
 * (process.env + resetEnv), zodat bv. mail.checks meteen de nieuwe MAIL_HOSTNAME gebruikt.
 */
import type { PanelEnvInput, PanelEnvResult, PanelEnvValues } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { DaemonClient, DaemonHttpError, toTrpcError } from "../daemon";
import { getEnv, resetEnv } from "../env";

/** camelCase (tRPC) ↔ sleutel in panel.env. Moet gelijk zijn aan de allowlist van de daemon (internal/setupenv). */
export const PANEL_ENV_KEYS = {
  mailHostname: "MAIL_HOSTNAME",
  mailPublicIpv4: "MAIL_PUBLIC_IPV4",
  mailPublicIpv6: "MAIL_PUBLIC_IPV6",
  acmeEmail: "ACME_EMAIL",
} as const satisfies Record<keyof PanelEnvValues, string>;

type Field = keyof typeof PANEL_ENV_KEYS;

export function currentPanelEnv(): PanelEnvValues {
  const e = getEnv();
  return { mailHostname: e.MAIL_HOSTNAME ?? null, mailPublicIpv4: e.MAIL_PUBLIC_IPV4 ?? null, mailPublicIpv6: e.MAIL_PUBLIC_IPV6 ?? null, acmeEmail: e.ACME_EMAIL ?? null };
}

class PanelEnvClient extends DaemonClient {
  putPanelEnv(values: Record<string, string>) {
    return this.request<{ changed: string[]; values: Record<string, string>; applying: boolean }>("PUT", "/api/panel-env", { values }, 30_000);
  }
}

async function localClient(): Promise<PanelEnvClient> {
  const env = getEnv();
  const [n] = await getDb().select({ id: schema.nodes.id }).from(schema.nodes).where(eq(schema.nodes.isLocal, true));
  return new PanelEnvClient({ nodeId: n?.id ?? 0, baseUrl: env.DAEMON_URL, token: env.NODE_TOKEN });
}

export async function setPanelEnv(input: PanelEnvInput): Promise<PanelEnvResult> {
  const values: Record<string, string> = {};
  for (const [f, v] of Object.entries(input) as Array<[Field, string | null | undefined]>) {
    if (v === undefined) continue;
    values[PANEL_ENV_KEYS[f]] = v ?? "";
  }
  if (!Object.keys(values).length) return { values: currentPanelEnv(), changed: [], restarting: false };
  let r: Awaited<ReturnType<PanelEnvClient["putPanelEnv"]>>;
  try {
    r = await (await localClient()).putPanelEnv(values);
  } catch (e) {
    if (e instanceof DaemonHttpError && e.status === 404 && e.code === "not_local") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "PANEL_ENV_NOT_LOCAL" });
    if (e instanceof DaemonHttpError && e.status === 400) throw new TRPCError({ code: "BAD_REQUEST", message: `INVALID_PANEL_ENV: ${e.message}` });
    throw toTrpcError(e);
  }
  // Dit proces ziet de nieuwe waarden meteen (de container krijgt ze bij de herstart uit panel.env).
  for (const k of Object.values(PANEL_ENV_KEYS)) {
    if (!(k in r.values)) continue;
    const v = r.values[k] ?? "";
    if (v) process.env[k] = v;
    else delete process.env[k];
  }
  resetEnv();
  const changed = r.changed.map((k) => (Object.entries(PANEL_ENV_KEYS).find(([, e]) => e === k)?.[0] ?? k));
  return { values: currentPanelEnv(), changed, restarting: r.applying };
}
