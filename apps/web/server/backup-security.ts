/**
 * Sleutelbeheer voor versleutelde backups (docs/backups.md, "Encryption").
 *
 * - Panelsleutel: één age-sleutelpaar (X25519) per panel, door het panel gemaakt; de privésleutel staat versleuteld met
 *   PANEL_ENCRYPTION_KEY in `settings.backup_key`. De daemon krijgt bij een backup alleen de publieke sleutels en bij
 *   herstel, download of hersteltest de privésleutel, alleen voor de duur van dat verzoek.
 * - Herstelsleutel: een tweede sleutelpaar dat de admin één keer te zien krijgt; het panel bewaart alleen de publieke
 *   helft (`settings.backup_recovery_key`). Elke versleutelde backup is ook voor die sleutel versleuteld, dus zonder
 *   panel (en zonder PANEL_ENCRYPTION_KEY) te openen met `age -d -i herstelsleutel.txt`.
 *
 * Herbruikbaar (bv. voor een backup van het hele panel): `backupRecipients()` geeft de publieke sleutels voor een
 * nieuwe versleutelde upload (null = versleuteling uit), `backupIdentity()` de privésleutel om te lezen.
 */
import type { BackupSecurity, RecoveryKeyCreated } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { inArray, sql } from "drizzle-orm";
import { getDb, schema } from "./db";
import { decrypt, encrypt } from "./lib/crypto";
import { agePublicKeyOf, generateAgeKeyPair, identityFile, isAgePublicKey } from "./lib/age-keys";

export const BACKUP_SETTING_DEFAULTS = {
  backup_encryption_enabled: true,
  backup_verify_interval_days: 7,
  backup_verify_load_databases: true,
  /** Incrementele backups: `restic check --read-data-subset=<n>%` per hersteltest. */
  backup_restic_check_percent: 5,
};

interface StoredPanelKey {
  identityEnc: string;
  publicKey: string;
  createdAt: string;
}
interface StoredRecoveryKey {
  publicKey: string;
  createdAt: string;
}

async function readSettings(keys: string[]): Promise<Map<string, unknown>> {
  const rows = await getDb().select().from(schema.settings).where(inArray(schema.settings.key, keys));
  return new Map(rows.map((r) => [r.key, r.value]));
}

async function writeSetting(key: string, value: unknown): Promise<void> {
  await getDb()
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value, updatedAt: sql`now()` } });
}

const isPanelKey = (v: unknown): v is StoredPanelKey => !!v && typeof v === "object" && typeof (v as StoredPanelKey).identityEnc === "string" && isAgePublicKey((v as StoredPanelKey).publicKey);
const isRecoveryKey = (v: unknown): v is StoredRecoveryKey => !!v && typeof v === "object" && isAgePublicKey((v as StoredRecoveryKey).publicKey);

/** De panelsleutel; maakt hem bij de eerste keer (ook als twee processen tegelijk beginnen: de eerste wint). */
export async function ensurePanelBackupKey(): Promise<{ identity: string; publicKey: string }> {
  let v = (await readSettings(["backup_key"])).get("backup_key");
  if (!isPanelKey(v)) {
    const kp = generateAgeKeyPair();
    const stored: StoredPanelKey = { identityEnc: encrypt(kp.secretKey), publicKey: kp.publicKey, createdAt: new Date().toISOString() };
    await getDb().insert(schema.settings).values({ key: "backup_key", value: stored }).onConflictDoNothing();
    v = (await readSettings(["backup_key"])).get("backup_key");
    if (!isPanelKey(v)) throw new Error("backup key could not be stored");
  }
  const identity = decrypt(v.identityEnc);
  if (agePublicKeyOf(identity) !== v.publicKey) throw new Error("backup key does not match its public key");
  return { identity, publicKey: v.publicKey };
}

/** Versleuteling voor nieuwe backups aan? (standaard aan) */
export async function encryptionEnabled(): Promise<boolean> {
  const v = (await readSettings(["backup_encryption_enabled"])).get("backup_encryption_enabled");
  return typeof v === "boolean" ? v : BACKUP_SETTING_DEFAULTS.backup_encryption_enabled;
}

/** Publieke sleutels voor een nieuwe versleutelde backup (panelsleutel + herstelsleutel), of null als versleuteling uit staat. */
export async function backupRecipients(): Promise<string[] | null> {
  if (!(await encryptionEnabled())) return null;
  const { publicKey } = await ensurePanelBackupKey();
  const rec = (await readSettings(["backup_recovery_key"])).get("backup_recovery_key");
  return isRecoveryKey(rec) && rec.publicKey !== publicKey ? [publicKey, rec.publicKey] : [publicKey];
}

/** Privésleutel van het panel om een versleutelde backup te lezen (alleen doorgeven aan de daemon, per verzoek). */
export async function backupIdentity(): Promise<string> {
  return (await ensurePanelBackupKey()).identity;
}

export async function verifySettings(): Promise<{ intervalDays: number; loadDatabases: boolean; resticCheckPercent: number }> {
  const m = await readSettings(["backup_verify_interval_days", "backup_verify_load_databases", "backup_restic_check_percent"]);
  const n = m.get("backup_verify_interval_days");
  const l = m.get("backup_verify_load_databases");
  const p = m.get("backup_restic_check_percent");
  return {
    intervalDays: typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : BACKUP_SETTING_DEFAULTS.backup_verify_interval_days,
    loadDatabases: typeof l === "boolean" ? l : BACKUP_SETTING_DEFAULTS.backup_verify_load_databases,
    resticCheckPercent: typeof p === "number" && Number.isInteger(p) && p >= 0 && p <= 100 ? p : BACKUP_SETTING_DEFAULTS.backup_restic_check_percent,
  };
}

/** Status voor admin.backupSecurity.get (zonder privésleutels). */
export async function backupSecurityStatus(recent: BackupSecurity["recentVerifications"], recentMail: BackupSecurity["recentMailVerifications"] = []): Promise<BackupSecurity> {
  const { publicKey } = await ensurePanelBackupKey();
  const rec = (await readSettings(["backup_recovery_key"])).get("backup_recovery_key");
  const v = await verifySettings();
  return {
    encryptionEnabled: await encryptionEnabled(),
    publicKey,
    recoveryKey: isRecoveryKey(rec) ? { publicKey: rec.publicKey, createdAt: new Date(rec.createdAt) } : null,
    verifyIntervalDays: v.intervalDays,
    verifyLoadDatabases: v.loadDatabases,
    resticCheckPercent: v.resticCheckPercent,
    recentVerifications: recent,
    recentMailVerifications: recentMail,
  };
}

export async function updateBackupSecurity(input: { encryptionEnabled?: boolean; verifyIntervalDays?: number; verifyLoadDatabases?: boolean; resticCheckPercent?: number }): Promise<void> {
  if (input.encryptionEnabled !== undefined) await writeSetting("backup_encryption_enabled", input.encryptionEnabled);
  if (input.verifyIntervalDays !== undefined) await writeSetting("backup_verify_interval_days", input.verifyIntervalDays);
  if (input.verifyLoadDatabases !== undefined) await writeSetting("backup_verify_load_databases", input.verifyLoadDatabases);
  if (input.resticCheckPercent !== undefined) await writeSetting("backup_restic_check_percent", input.resticCheckPercent);
}

/**
 * Nieuwe herstelsleutel. De privésleutel gaat alleen in het antwoord (één keer); het panel bewaart de publieke helft.
 * Bestaat er al een, dan alleen met `replace` (oude backups blijven met de oude herstelsleutel te openen).
 */
export async function createRecoveryKey(replace: boolean): Promise<RecoveryKeyCreated> {
  const cur = (await readSettings(["backup_recovery_key"])).get("backup_recovery_key");
  if (isRecoveryKey(cur) && !replace) throw new TRPCError({ code: "CONFLICT", message: "RECOVERY_KEY_EXISTS" });
  const kp = generateAgeKeyPair();
  const createdAt = new Date();
  await writeSetting("backup_recovery_key", { publicKey: kp.publicKey, createdAt: createdAt.toISOString() } satisfies StoredRecoveryKey);
  return { secretKey: kp.secretKey, publicKey: kp.publicKey, createdAt, identityFile: identityFile(kp.secretKey, kp.publicKey, createdAt, "Panel backup recovery key: decrypt with `age -d -i this-file` or `panel-daemon backup-tool decrypt -i this-file`") };
}

/** Voor tests: alles terug naar de standaard. */
export async function resetBackupSecurityForTests(): Promise<void> {
  await getDb().delete(schema.settings).where(inArray(schema.settings.key, ["backup_key", "backup_recovery_key", ...Object.keys(BACKUP_SETTING_DEFAULTS)]));
}

