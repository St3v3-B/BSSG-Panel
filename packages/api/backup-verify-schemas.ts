/** Hersteltests van mailbackups (los bestand: schemas.ts en mail-features-schemas.ts gebruiken het allebei). */
import { z } from "zod";

/** Hersteltest van een mailbackup (één mailbox): gedownload, SHA-256 + MD5, ontsleuteld, uitgepakt, geldige Maildir. */
export const MailBackupVerification = z.object({
  status: z.enum(["running", "ok", "failed"]),
  at: z.date(),
  error: z.string().nullable(),
  /** Mappen (INBOX + submappen) en berichten in de backup. */
  folders: z.number().int().nullable(),
  messages: z.number().int().nullable(),
  bytes: z.number().nullable(),
  /** Leeg archief: de mailbox had nog nooit mail (geldig). */
  empty: z.boolean(),
  md5Checked: z.boolean().nullable(),
  durationMs: z.number().int().nullable(),
});
export type MailBackupVerification = z.infer<typeof MailBackupVerification>;
