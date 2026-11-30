/**
 * Realtime-kanaal panel → browser: Server-Sent Events op `GET /api/events` (same-origin, sessiecookie).
 * Eigenaar: orchestrator (contract). Het panel stuurt alleen gebeurtenissen die de ingelogde gebruiker mag zien
 * (zelfde regels als de tRPC-procedures: eigenaar, subuser met het juiste recht, of volledige admin).
 *
 * Opmaak: elke gebeurtenis is één SSE-bericht zonder `event:`-veld, met `data: <json>` (plat, met `type`).
 * Hartslag: een commentaarregel (`: ping`) elke 25 s; `retry: 3000` bij de start. Zonder sessie: 401.
 *
 * | type             | velden                                    | wie                                   | client                              |
 * |------------------|-------------------------------------------|---------------------------------------|-------------------------------------|
 * | hello            | userId, at                                | iedereen                              | caches verversen (na herverbinden)  |
 * | server.status    | uuid, status                              | toegang tot de server                 | servers.list/get bijwerken          |
 * | server.stats     | uuid, stats (zoals servers.stats)         | recht console.read                    | servers.stats bijwerken             |
 * | stats.tick       | –                                         | iedereen (na een nieuwe meetminuut)   | sparklines/grafieken verversen      |
 * | backup.progress  | uuid, progress (BackupProgress, of null)  | recht backup.create of backup.restore | backups.progress bijwerken          |
 * | backup.changed   | uuid                                      | recht backup.create of backup.restore | backups.list verversen              |
 * | notification     | id, level, title, link                    | alleen de ontvanger                   | inbox verversen                     |
 * | updates.changed  | –                                         | volledige admins                      | admin.updates.summary verversen     |
 * | node.status      | nodeId, online                            | volledige admins                      | admin-dashboard/nodes verversen     |
 * | domain.changed   | kind (web/mail/dns), id, uuid (web)       | eigenaar; bij web: toegang tot server | domeinlijsten/zones verversen       |
 */
import type { BackupProgress, InboxItem, ServerStatus, Stats } from "./schemas";

/** Zoals over de lijn: datums als ISO-tekst. */
export type WireBackupProgress = Omit<BackupProgress, "startedAt"> & { startedAt: string };

export type RealtimeEvent =
  | { type: "hello"; userId: number; at: number }
  | { type: "server.status"; uuid: string; status: ServerStatus }
  | { type: "server.stats"; uuid: string; stats: Stats }
  | { type: "stats.tick" }
  | { type: "backup.progress"; uuid: string; progress: WireBackupProgress | null }
  | { type: "backup.changed"; uuid: string }
  | { type: "notification"; id: number; level: InboxItem["level"]; title: string; link: string | null }
  | { type: "updates.changed" }
  | { type: "node.status"; nodeId: number; online: boolean }
  /** Automatische verificatie: een domein werd actief of de controle stopte na 14 dagen (apps/web/server/auto-verify.ts). */
  | { type: "domain.changed"; kind: "web" | "mail" | "dns"; id: number; uuid: string | null };

export type RealtimeType = RealtimeEvent["type"];

export const REALTIME_PATH = "/api/events";
export const REALTIME_HEARTBEAT_MS = 25_000;

/** Leest één `data:`-regel; onbekend of kapot → null. */
export function parseRealtime(raw: unknown): RealtimeEvent | null {
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as { type?: unknown };
    return v && typeof v.type === "string" ? (v as RealtimeEvent) : null;
  } catch {
    return null;
  }
}
