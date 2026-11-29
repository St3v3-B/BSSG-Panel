/**
 * Sleutelbeheer voor versleutelde backups (docs/backups.md, "Encryption").
 *
 * - Panelsleutel: een age-sleutelpaar (X25519), door het panel gemaakt, in een sleutelring (`backup_keys`): de
 *   privésleutels staan versleuteld met PANEL_ENCRYPTION_KEY, de rij zonder `retired_at` is actief. Nieuwe backups
 *   gebruiken de actieve sleutel en onthouden welke (`encryption_key_id`); na een rotatie blijven oude backups met hun
 *   eigen sleutel te herstellen, te downloaden en te testen. Een oude sleutel verwijderen kan pas als geen bewaarde
 *   backup hem nog nodig heeft. De daemon krijgt bij een backup alleen de publieke sleutels en bij herstel, download
 *   of hersteltest de privésleutel van die backup, alleen voor de duur van dat verzoek.
 * - Herstelsleutel: een tweede sleutelpaar dat de admin één keer te zien krijgt; het panel bewaart alleen de publieke
 *   helft (`settings.backup_recovery_key`). Elke versleutelde backup is ook voor die sleutel versleuteld, dus zonder
 *   panel (en zonder PANEL_ENCRYPTION_KEY) te openen met `age -d -i herstelsleutel.txt`.
 *
 * Herbruikbaar (bv. voor een backup van het hele panel): `backupRecipients()` geeft de publieke sleutels voor een
 * nieuwe versleutelde upload (null = versleuteling uit), `backupIdentity(keyId)` de privésleutel om te lezen.
 */
import type { BackupKeyInfo, BackupSecurity, RecoveryKeyCreated } from "@panel/api";
import { TRPCError } from "@trpc/server";
import { asc, count, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { getDb, schema } from "./db";
import { decrypt, encrypt } from "./lib/crypto";
import { agePublicKeyOf, fingerprintOf, generateAgeKeyPair, identityFile, isAgePublicKey } from "./lib/age-keys";

export const BACKUP_SETTING_DEFAULTS = {
  backup_encryption_enabled: true,
  backup_verify_interval_days: 7,
  backup_verify_load_databases: true,
  /** Incrementele backups: `restic check --read-data-subset=<n>%` per hersteltest. */
  backup_restic_check_percent: 5,
};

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

const isRecoveryKey = (v: unknown): v is StoredRecoveryKey => !!v && typeof v === "object" && isAgePublicKey((v as StoredRecoveryKey).publicKey);

type KeyRow = typeof schema.backupKeys.$inferSelect;

function unseal(row: KeyRow): string {
  const identity = decrypt(row.identityEnc);
  if (agePublicKeyOf(identity) !== row.publicKey) throw new Error("backup key does not match its public key");
  return identity;
}

/** De actieve sleutel; maakt hem bij de eerste keer (ook als twee processen tegelijk beginnen: de eerste wint). */
async function activeKeyRow(): Promise<KeyRow> {
  const db = getDb();
  let [row] = await db.select().from(schema.backupKeys).where(isNull(schema.backupKeys.retiredAt));
  if (!row) {
    const kp = generateAgeKeyPair();
    await db.insert(schema.backupKeys).values({ publicKey: kp.publicKey, identityEnc: encrypt(kp.secretKey) }).onConflictDoNothing();
    [row] = await db.select().from(schema.backupKeys).where(isNull(schema.backupKeys.retiredAt));
    if (!row) throw new Error("backup key could not be stored");
  }
  return row;
}

/** De actieve panelsleutel (met id); maakt hem bij de eerste keer. */
export async function ensurePanelBackupKey(): Promise<{ id: number; identity: string; publicKey: string }> {
  const row = await activeKeyRow();
  return { id: row.id, identity: unseal(row), publicKey: row.publicKey };
}

/** Versleuteling voor nieuwe backups aan? (standaard aan) */
export async function encryptionEnabled(): Promise<boolean> {
  const v = (await readSettings(["backup_encryption_enabled"])).get("backup_encryption_enabled");
  return typeof v === "boolean" ? v : BACKUP_SETTING_DEFAULTS.backup_encryption_enabled;
}

/**
 * Publieke sleutels voor een nieuwe versleutelde backup (actieve panelsleutel + herstelsleutel) en de id van de
 * panelsleutel (voor `encryption_key_id` van de backup), of null als versleuteling uit staat.
 */
export async function backupRecipients(): Promise<{ keyId: number; recipients: string[] } | null> {
  if (!(await encryptionEnabled())) return null;
  const row = await activeKeyRow();
  const rec = (await readSettings(["backup_recovery_key"])).get("backup_recovery_key");
  return { keyId: row.id, recipients: isRecoveryKey(rec) && rec.publicKey !== row.publicKey ? [row.publicKey, rec.publicKey] : [row.publicKey] };
}

/**
 * Privésleutel om een versleutelde backup te lezen (alleen doorgeven aan de daemon, per verzoek): de sleutel van die
 * backup (`encryption_key_id`). null (een backup zonder sleutel-id) = de oudste sleutel, de enige van vóór de ring.
 * PRECONDITION_FAILED BACKUP_KEY_MISSING als die sleutel er niet (meer) is.
 */
export async function backupIdentity(keyId: number | null): Promise<string> {
  const db = getDb();
  const [row] = keyId === null ? await db.select().from(schema.backupKeys).orderBy(asc(schema.backupKeys.id)).limit(1) : await db.select().from(schema.backupKeys).where(eq(schema.backupKeys.id, keyId));
  if (!row) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "BACKUP_KEY_MISSING" });
  return unseal(row);
}

/** Hoeveel bewaarde backups (server en mail, elke status) per sleutel. */
async function keyUsage(): Promise<Map<number, { backups: number; mailBackups: number }>> {
  const db = getDb();
  const out = new Map<number, { backups: number; mailBackups: number }>();
  const get = (id: number) => {
    if (!out.has(id)) out.set(id, { backups: 0, mailBackups: 0 });
    return out.get(id)!;
  };
  const b = schema.backups;
  const m = schema.mailBackupItems;
  for (const r of await db.select({ id: b.encryptionKeyId, n: count() }).from(b).where(isNotNull(b.encryptionKeyId)).groupBy(b.encryptionKeyId)) get(r.id!).backups = r.n;
  for (const r of await db.select({ id: m.encryptionKeyId, n: count() }).from(m).where(isNotNull(m.encryptionKeyId)).groupBy(m.encryptionKeyId)) get(r.id!).mailBackups = r.n;
  return out;
}

/** De sleutelring (nieuwste eerst), zonder privésleutels. */
export async function backupKeyring(): Promise<BackupKeyInfo[]> {
  await activeKeyRow();
  const rows = await getDb().select().from(schema.backupKeys).orderBy(desc(schema.backupKeys.id));
  const u = await keyUsage();
  return rows.map((r) => {
    const n = u.get(r.id) ?? { backups: 0, mailBackups: 0 };
    return { id: r.id, publicKey: r.publicKey, fingerprint: fingerprintOf(r.publicKey), createdAt: r.createdAt, retiredAt: r.retiredAt, active: r.retiredAt === null, backups: n.backups, mailBackups: n.mailBackups };
  });
}

const ROTATE_LOCK = sql`select pg_advisory_xact_lock(hashtext('panel.backup_keys'))`;

/**
 * Rotatie: een nieuw sleutelpaar wordt de actieve sleutel; de vorige blijft (versleuteld) in de ring voor de backups
 * die hem gebruiken.
 */
export async function rotateBackupKey(): Promise<{ id: number; publicKey: string; previousId: number | null }> {
  const kp = generateAgeKeyPair();
  return getDb().transaction(async (tx) => {
    await tx.execute(ROTATE_LOCK); // één rotatie tegelijk, ook over processen heen
    const [prev] = await tx.update(schema.backupKeys).set({ retiredAt: new Date() }).where(isNull(schema.backupKeys.retiredAt)).returning({ id: schema.backupKeys.id });
    const [row] = await tx.insert(schema.backupKeys).values({ publicKey: kp.publicKey, identityEnc: encrypt(kp.secretKey) }).returning();
    return { id: row!.id, publicKey: row!.publicKey, previousId: prev?.id ?? null };
  });
}

/**
 * Een oude sleutel verwijderen: alleen als hij niet actief is en geen enkele bewaarde backup (server of mail, in elke
 * status) hem nog gebruikt. NOT_FOUND KEY_NOT_FOUND, CONFLICT KEY_ACTIVE / KEY_IN_USE.
 */
export async function deleteBackupKey(id: number): Promise<{ publicKey: string }> {
  return getDb().transaction(async (tx) => {
    await tx.execute(ROTATE_LOCK);
    const [row] = await tx.select().from(schema.backupKeys).where(eq(schema.backupKeys.id, id));
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "KEY_NOT_FOUND" });
    if (row.retiredAt === null) throw new TRPCError({ code: "CONFLICT", message: "KEY_ACTIVE" });
    const [b] = await tx.select({ n: count() }).from(schema.backups).where(eq(schema.backups.encryptionKeyId, id));
    const [m] = await tx.select({ n: count() }).from(schema.mailBackupItems).where(eq(schema.mailBackupItems.encryptionKeyId, id));
    if ((b?.n ?? 0) + (m?.n ?? 0) > 0) throw new TRPCError({ code: "CONFLICT", message: "KEY_IN_USE" });
    // Een backup die net nu met deze sleutel ontstaat kan niet (alleen de actieve sleutel wordt gebruikt); en anders
    // houdt de foreign key (ON DELETE restrict) het tegen.
    await tx.delete(schema.backupKeys).where(eq(schema.backupKeys.id, id));
    return { publicKey: row.publicKey };
  });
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
  const keys = await backupKeyring();
  const publicKey = keys.find((k) => k.active)!.publicKey;
  const rec = (await readSettings(["backup_recovery_key"])).get("backup_recovery_key");
  const v = await verifySettings();
  return {
    encryptionEnabled: await encryptionEnabled(),
    publicKey,
    keys,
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
  await getDb().delete(schema.settings).where(inArray(schema.settings.key, ["backup_recovery_key", ...Object.keys(BACKUP_SETTING_DEFAULTS)]));
}

