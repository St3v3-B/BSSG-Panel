/**
 * Backuplocaties vanuit het panel: testen, downloaden en verwijderen (de daemon doet de backups zelf).
 * S3 doet het panel rechtstreeks (presigned URL's); SFTP, FTP en SMB gaan via de lokale daemon.
 */
import { randomBytes } from "node:crypto";
import type { DaemonSchemas } from "@panel/api";
import { Client } from "minio";
import { decrypt } from "./crypto";

export interface S3TargetRow {
  kind?: string;
  endpoint: string;
  bucket: string;
  region: string;
  pathStyle: boolean;
  accessKeyEnc: string;
  secretKeyEnc: string;
  host?: string | null;
  port?: number | null;
  username?: string | null;
  passwordEnc?: string | null;
  path?: string | null;
  share?: string | null;
  domain?: string | null;
  ftpTls?: boolean;
  hostKey?: string | null;
  /** S3 Object Lock: null = uit, anders governance | compliance met objectLockDays retentie per nieuwe backup. */
  objectLockMode?: string | null;
  objectLockDays?: number | null;
}

export const isS3 = (t: Pick<S3TargetRow, "kind">) => !t.kind || t.kind === "s3";

/** Object lock staat aan op deze (S3-)locatie. */
export const isLocked = (t: Pick<S3TargetRow, "kind" | "objectLockMode">) => isS3(t) && !!t.objectLockMode;

/**
 * Incrementele backups (restic): S3 direct, SFTP via restics sftp-backend, FTP en SMB via rclone (daemon). Niet op een
 * bucket met object lock: restic verwijdert lock- en indexbestanden en prune kan daar niets vrijmaken.
 */
export const supportsIncremental = (t: Pick<S3TargetRow, "kind"> & { objectLockMode?: string | null }) => ["s3", "sftp", "ftp", "smb"].includes(t.kind || "s3") && !isLocked(t);

/** Tot wanneer een backup die nu begint vergrendeld wordt (null = geen object lock). */
export function lockUntilFor(t: S3TargetRow, from = new Date()): Date | null {
  if (!isLocked(t) || !t.objectLockDays || t.objectLockDays < 1) return null;
  return new Date(Math.ceil((from.getTime() + t.objectLockDays * 86_400_000) / 1000) * 1000);
}

/**
 * De gegevens die de daemon per verzoek krijgt (S3Credentials in openapi.yaml). Met `lockUntil` (uploads naar een
 * vergrendelde bucket) krijgt het object die retentie (S3 Object Lock).
 */
export function s3Credentials(t: S3TargetRow, o: { lockUntil?: Date | null } = {}): DaemonSchemas["S3Credentials"] {
  const base: DaemonSchemas["S3Credentials"] = { endpoint: t.endpoint, bucket: t.bucket, region: t.region, access_key: isS3(t) ? decrypt(t.accessKeyEnc) : "", secret_key: isS3(t) ? decrypt(t.secretKeyEnc) : "", path_style: t.pathStyle };
  if (isS3(t)) {
    if (o.lockUntil && t.objectLockMode) base.object_lock = { mode: t.objectLockMode === "compliance" ? "COMPLIANCE" : "GOVERNANCE", retain_until: o.lockUntil.toISOString() };
    return base;
  }
  return {
    ...base,
    kind: t.kind as "sftp" | "ftp" | "smb",
    host: t.host ?? "",
    ...(t.port ? { port: t.port } : {}),
    username: t.username ?? "",
    password: t.passwordEnc ? decrypt(t.passwordEnc) : "",
    ...(t.path ? { path: t.path } : {}),
    ...(t.share ? { share: t.share } : {}),
    ...(t.domain ? { domain: t.domain } : {}),
    ...(t.ftpTls ? { ftp_tls: true } : {}),
    ...(t.hostKey ? { host_key: t.hostKey } : {}),
  };
}

export function s3Client(t: S3TargetRow): Client {
  const u = new URL(t.endpoint);
  return new Client({
    endPoint: u.hostname,
    port: u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80,
    useSSL: u.protocol === "https:",
    accessKey: decrypt(t.accessKeyEnc),
    secretKey: decrypt(t.secretKeyEnc),
    region: t.region,
    pathStyle: t.pathStyle,
  });
}

/** Verwachte checksums van een object bij een download (null = niet bekend, oude backups hebben geen MD5). */
export interface DownloadCheck {
  sha256: string | null;
  md5: string | null;
}

/** Wat het panel van de lokale daemon nodig heeft voor niet-S3-locaties (te faken in tests). */
export interface LocationDaemon {
  testBackupLocation(s3: DaemonSchemas["S3Credentials"]): Promise<DaemonSchemas["BackupLocationTest"]>;
  removeBackupObject(s3: DaemonSchemas["S3Credentials"], key: string): Promise<void>;
  /** `check`: de daemon controleert SHA-256 en MD5 tijdens het streamen en breekt af als er iets niet klopt. */
  downloadBackupObject(s3: DaemonSchemas["S3Credentials"], key: string, signal?: AbortSignal, decrypt?: { identity: string; encrypted: boolean }, check?: DownloadCheck): Promise<Response>;
}

export interface TestOutcome {
  ok: boolean;
  error: string | null;
  /** SFTP: de host-sleutel (authorized_keys) en vingerafdruk die de server liet zien. */
  hostKey?: string | null;
  hostKeyFingerprint?: string | null;
  /** Object lock staat op de bucket aan (alleen gecontroleerd als de locatie object lock heeft). */
  objectLock?: boolean | null;
}

/** Echte controle: een klein object schrijven, teruglezen en verwijderen. */
export async function testTarget(t: S3TargetRow, daemon?: () => Promise<LocationDaemon>): Promise<TestOutcome> {
  if (!isS3(t)) {
    if (!daemon) return { ok: false, error: "no local daemon to test this location" };
    try {
      const r = await (await daemon()).testBackupLocation(s3Credentials(t));
      return { ok: r.ok, error: r.ok ? null : (r.error ?? "test failed").slice(0, 300), hostKey: r.host_key ?? null, hostKeyFingerprint: r.host_key_fingerprint ?? null };
    } catch (e) {
      return { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
    }
  }
  const key = `.panel-test/${randomBytes(8).toString("hex")}`;
  try {
    const c = s3Client(t);
    if (isLocked(t)) {
      // Object lock moet op de bucket aan staan (kan alleen bij het aanmaken van de bucket).
      let cfg: { objectLockEnabled?: string } = {};
      try {
        cfg = (await (c.getObjectLockConfig(t.bucket) as unknown as Promise<{ objectLockEnabled?: string }>)) ?? {};
      } catch (e) {
        if ((e as { code?: string })?.code !== "ObjectLockConfigurationNotFoundError") throw e;
      }
      if (cfg.objectLockEnabled !== "Enabled") return { ok: false, error: "OBJECT_LOCK_NOT_ENABLED: object lock is not enabled on this bucket (it can only be turned on when the bucket is created)", objectLock: false };
    }
    const body = Buffer.from("panel s3 test");
    const put = await c.putObject(t.bucket, key, body, body.length);
    // In een bucket met versiebeheer laat een gewone delete de versie staan: die ene versie weg.
    try {
      await c.removeObject(t.bucket, key, put.versionId ? { versionId: put.versionId } : undefined);
    } catch (e) {
      if (!isLocked(t)) throw e; // een standaardretentie op de bucket: het kleine testobject blijft tot die verloopt
    }
    return { ok: true, error: null, ...(isLocked(t) ? { objectLock: true } : {}) };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { ok: false, error: `${err.code ? `${err.code}: ` : ""}${err.message ?? String(e)}`.slice(0, 300) };
  }
}

export const presignGet = (t: S3TargetRow, key: string, seconds: number, filename: string) =>
  s3Client(t).presignedGetObject(t.bucket, key, seconds, { "response-content-disposition": `attachment; filename="${filename}"` });

/** S3 weigert het verwijderen omdat het object (nog) vergrendeld is. */
export class ObjectLockedError extends Error {
  constructor(key: string, detail: string) {
    super(`BACKUP_LOCKED: ${key} is protected by object lock (${detail})`);
    this.name = "ObjectLockedError";
  }
}

/**
 * Alle versies van een object weg (bucket met object lock = versiebeheer: een gewone delete zou alleen een
 * delete-marker zetten en niets vrijmaken). Een vergrendelde versie geeft ObjectLockedError.
 */
async function removeAllVersions(t: S3TargetRow, key: string): Promise<void> {
  const c = s3Client(t);
  const versions: { name: string; versionId: string }[] = [];
  await new Promise<void>((resolve, reject) => {
    const st = c.listObjects(t.bucket, key, false, { IncludeVersion: true });
    st.on("data", (o: { name?: string; versionId?: string | null }) => {
      if (o.name === key) versions.push({ name: key, versionId: o.versionId ?? "null" });
    });
    st.on("error", reject);
    st.on("end", () => resolve());
  });
  if (!versions.length) return;
  const res = (await c.removeObjects(t.bucket, versions)) as unknown as ({ Code?: string; Message?: string; Error?: { Code?: string; Message?: string } } | null | undefined)[];
  // minio-js geeft per fout { Code, Message, Key, VersionId } (oudere versies: { Error: {...} }).
  const failed = res.map((r) => r?.Error ?? (r?.Code ? r : null)).filter((e): e is { Code?: string; Message?: string } => !!e);
  if (failed.length) {
    const e = failed[0]!;
    if (e.Code === "AccessDenied" || e.Code === "ObjectLocked" || /lock|retention|WORM/i.test(e.Message ?? "")) throw new ObjectLockedError(key, e.Message ?? e.Code ?? "locked");
    throw new Error(`${e.Code ?? "S3 error"}: ${e.Message ?? ""}`);
  }
}

export async function removeObject(t: S3TargetRow, key: string, daemon?: () => Promise<LocationDaemon>): Promise<void> {
  if (isLocked(t)) return removeAllVersions(t, key);
  if (isS3(t)) return s3Client(t).removeObject(t.bucket, key);
  if (!daemon) throw new Error("no local daemon to delete from this location");
  await (await daemon()).removeBackupObject(s3Credentials(t), key);
}
