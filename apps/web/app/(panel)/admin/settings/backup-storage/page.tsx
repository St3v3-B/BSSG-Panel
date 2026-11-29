import { redirect } from "next/navigation";

/** Oude URL: backupopslag staat nu onder Beheer > Backups (redirect, zodat bestaande links blijven werken). */
export default function BackupStorageRedirect() {
  redirect("/admin/backups");
}
