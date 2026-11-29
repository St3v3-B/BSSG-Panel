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
}

export const isS3 = (t: Pick<S3TargetRow, "kind">) => !t.kind || t.kind === "s3";

/** Incrementele backups (restic): S3 direct, SFTP via restics sftp-backend, FTP en SMB via rclone (daemon). */
export const supportsIncremental = (t: Pick<S3TargetRow, "kind">) => ["s3", "sftp", "ftp", "smb"].includes(t.kind || "s3");

/** De gegevens die de daemon per verzoek krijgt (S3Credentials in openapi.yaml). */
export function s3Credentials(t: S3TargetRow): DaemonSchemas["S3Credentials"] {
  const base = { endpoint: t.endpoint, bucket: t.bucket, region: t.region, access_key: isS3(t) ? decrypt(t.accessKeyEnc) : "", secret_key: isS3(t) ? decrypt(t.secretKeyEnc) : "", path_style: t.pathStyle };
  if (isS3(t)) return base;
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

/** Wat het panel van de lokale daemon nodig heeft voor niet-S3-locaties (te faken in tests). */
export interface LocationDaemon {
  testBackupLocation(s3: DaemonSchemas["S3Credentials"]): Promise<DaemonSchemas["BackupLocationTest"]>;
  removeBackupObject(s3: DaemonSchemas["S3Credentials"], key: string): Promise<void>;
  downloadBackupObject(s3: DaemonSchemas["S3Credentials"], key: string, signal?: AbortSignal): Promise<Response>;
}

export interface TestOutcome {
  ok: boolean;
  error: string | null;
  /** SFTP: de host-sleutel (authorized_keys) en vingerafdruk die de server liet zien. */
  hostKey?: string | null;
  hostKeyFingerprint?: string | null;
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
    const body = Buffer.from("panel s3 test");
    await c.putObject(t.bucket, key, body, body.length);
    await c.removeObject(t.bucket, key);
    return { ok: true, error: null };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { ok: false, error: `${err.code ? `${err.code}: ` : ""}${err.message ?? String(e)}`.slice(0, 300) };
  }
}

export const presignGet = (t: S3TargetRow, key: string, seconds: number, filename: string) =>
  s3Client(t).presignedGetObject(t.bucket, key, seconds, { "response-content-disposition": `attachment; filename="${filename}"` });

export async function removeObject(t: S3TargetRow, key: string, daemon?: () => Promise<LocationDaemon>): Promise<void> {
  if (isS3(t)) return s3Client(t).removeObject(t.bucket, key);
  if (!daemon) throw new Error("no local daemon to delete from this location");
  await (await daemon()).removeBackupObject(s3Credentials(t), key);
}
