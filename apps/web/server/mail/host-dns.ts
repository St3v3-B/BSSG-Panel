/**
 * mail.dns.get / mail.dns.check: de records van de mailserver zelf (./dns-auto.ts `hostRecords`) met wie ze zet en de
 * laatste live controle. De PTR zet de hoster; het panel toont de juiste waarde en controleert hem.
 */
import type { MailDnsRecord, MailHostDns } from "@panel/api";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { getEnv } from "../env";
import { dns } from "../lib/dns";
import { lookupRecords } from "./core";
import { autoStatus, HOST_CHECK_SETTING, hostRecords, hostState, mailDnsActive, type Rec } from "./dns-auto";

interface StoredHostCheck {
  checkedAt: string;
  /** "<id>|<naam>|<waarde>" → status en gevonden waarden. */
  records: Record<string, { status: MailDnsRecord["status"]; actual: string[] }>;
}
const key = (r: Rec) => `${r.id}|${r.name}|${r.value}`;

async function stored(): Promise<StoredHostCheck | null> {
  const [r] = await getDb().select({ v: schema.settings.value }).from(schema.settings).where(eq(schema.settings.key, HOST_CHECK_SETTING));
  return (r?.v as StoredHostCheck | undefined) ?? null;
}

async function view(records: MailDnsRecord[], checkedAt: Date | null): Promise<MailHostDns> {
  const host = getEnv().MAIL_HOSTNAME?.toLowerCase() ?? null;
  const st = host ? await autoStatus(records, null, await hostState(), true) : null;
  return { mailHostname: host, active: await mailDnsActive(), records: st ? records.map((r) => st.annotate(r)) : records, auto: st?.auto ?? null, checkedAt };
}

export async function hostDnsView(): Promise<MailHostDns> {
  const recs = await hostRecords();
  const s = await stored();
  const records: MailDnsRecord[] = recs.map((r) => ({ ...r, ...(s?.records[key(r)] ?? { status: "unchecked" as const, actual: [] }) }));
  return view(records, s ? new Date(s.checkedAt) : null);
}

/** Live (1.1.1.1 + 8.8.8.8) en bewaren. */
export async function checkHostDns(): Promise<MailHostDns> {
  const host = getEnv().MAIL_HOSTNAME?.toLowerCase() ?? "";
  const recs = await hostRecords();
  const { mailIps } = await import("./router");
  const ips = await mailIps();
  const records = await lookupRecords(recs, { domain: host, mailHostname: host, ...ips, dkim: null }, dns());
  const now = new Date();
  const value: StoredHostCheck = { checkedAt: now.toISOString(), records: Object.fromEntries(records.map((r) => [key(r), { status: r.status, actual: r.actual }])) };
  await getDb()
    .insert(schema.settings)
    .values({ key: HOST_CHECK_SETTING, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: now } });
  return view(records, now);
}
