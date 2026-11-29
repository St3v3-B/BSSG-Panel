/**
 * Disaster recovery: panelbackups (Admin > Disaster recovery), zie docs/disaster-recovery.md.
 *
 * Een panelbackup is één versleuteld archief (age, X25519) met de paneldatabase, panel.env, de daemon-state, de
 * MariaDB-databases, certificaten en mail; géén serverbestanden. Het panel bewaart alleen de publieke sleutel; de
 * herstelsleutel ziet de admin één keer (generateKey).
 */
import { z } from "zod";

const Id = z.number().int().positive();

export const PanelBackupStatus = z.enum(["pending", "running", "completed", "failed", "cancelled"]);
export type PanelBackupStatus = z.infer<typeof PanelBackupStatus>;

/** Een onderdeel uit manifest.json (pad in het archief, grootte, SHA-256). */
export const PanelBackupFile = z.object({ path: z.string(), size: z.number().int(), sha256: z.string() });

export const PanelBackup = z.object({
  id: Id,
  name: z.string(),
  status: PanelBackupStatus,
  /** manual | schedule */
  trigger: z.enum(["manual", "schedule"]),
  s3TargetId: Id.nullable(),
  s3TargetName: z.string().nullable(),
  /** Objectnaam op de locatie (…/panel-backup-<tijd>.tar.zst.age); ernaast `<key>.sha256` en `<key>.md5`. */
  key: z.string(),
  sizeBytes: z.number().int().nullable(),
  /** SHA-256 van het versleutelde archief (ook in `<key>.sha256`). */
  sha256: z.string().nullable(),
  /** MD5 van het versleutelde archief (ook in `<key>.md5`, formaat van md5sum); null bij oudere panelbackups. */
  md5: z.string().nullable().default(null),
  /** Vingerafdruk van de herstelsleutel waarmee deze backup te openen is. */
  keyFingerprint: z.string(),
  /** Bytes van de (onversleutelde) tar tot nu toe, alleen tijdens het lopen. */
  progressBytes: z.number().int().nullable(),
  databases: z.array(z.string()),
  volumes: z.array(z.string()),
  files: z.array(PanelBackupFile),
  error: z.string().nullable(),
  createdAt: z.date(),
  completedAt: z.date().nullable(),
  /**
   * Herstelcommando voor een nieuwe machine (zonder geheimen: wachtwoorden/sleutels van de locatie als variabelen en
   * de herstelsleutel wordt gevraagd). null zolang de backup niet klaar is.
   */
  restoreCommand: z.string().nullable(),
});
export type PanelBackup = z.infer<typeof PanelBackup>;

export const PanelBackupSettings = z.object({
  /** Automatisch volgens `cron` (Europe/Amsterdam). */
  enabled: z.boolean(),
  cron: z.string().min(9).max(100),
  /** null = de standaardlocatie van de lokale node (of de enige locatie). */
  s3TargetId: Id.nullable(),
  /** Bewaren: zoveel voltooide panelbackups; oudere gaan van de locatie en uit de lijst. */
  keep: z.number().int().min(1).max(365),
  /** Ook de Postfix-wachtrij (standaard niet). */
  postfixSpool: z.boolean(),
});
export type PanelBackupSettings = z.infer<typeof PanelBackupSettings>;

export const PanelBackupOverview = z.object({
  /** null = nog geen herstelsleutel: dan kan er geen panelbackup gemaakt worden. */
  key: z.object({ fingerprint: z.string(), createdAt: z.date(), source: z.enum(["panel", "cli"]) }).nullable(),
  settings: PanelBackupSettings,
  nextRunAt: z.date().nullable(),
  /** Laatste voltooide panelbackup. */
  lastCompletedAt: z.date().nullable(),
  /** De lokale node heeft een panel-checkout (de daemon kan panelbackups maken). */
  available: z.boolean(),
});
export type PanelBackupOverview = z.infer<typeof PanelBackupOverview>;

/** Eén keer getoond: de herstelsleutel zelf. */
export const RecoveryKey = z.object({ key: z.string(), fingerprint: z.string(), createdAt: z.date() });
export type RecoveryKey = z.infer<typeof RecoveryKey>;
