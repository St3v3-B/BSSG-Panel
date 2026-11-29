/**
 * Scheduler-tik voor de uitbreidingen van de mailmodule: TLS-RPT ophalen (elke 5 min), lopende imports, mailbackups en
 * herstelacties bijwerken, vervallen backupschema's starten, en elk uur de lijstenmap opnieuw naar de daemon (na een
 * herstart van Rspamd of een gemiste wijziging).
 */
import { getEnv } from "../env";
import { mailBackupTick } from "./backups";
import { importsTick } from "./imports";
import { pushLists } from "./router";
import { tlsRptTick } from "./tlsrpt";

let lastLists = 0;

export async function mailFeaturesTick(now = new Date()): Promise<void> {
  if (!getEnv().MAIL_HOSTNAME) return;
  await tlsRptTick(now).catch((e) => console.warn(`[mail] tlsrpt: ${(e as Error).message}`));
  await importsTick().catch((e) => console.warn(`[mail] imports: ${(e as Error).message}`));
  await mailBackupTick(now).catch((e) => console.warn(`[mail] backups: ${(e as Error).message}`));
  if (now.getTime() - lastLists >= 3_600_000) {
    lastLists = now.getTime();
    await pushLists();
  }
}
