"use client";
import { BackupsHubPage } from "@/app/_components/admin/backups-hub";
import { BackupSecuritySettings } from "@/app/_components/backups/backup-security-settings";

/** Beheer > Backups > Versleuteling en sleutels. */
export default function BackupEncryptionPage() {
  return (
    <BackupsHubPage page="encryption">
      <div className="max-w-3xl">
        <BackupSecuritySettings part="keys" />
      </div>
    </BackupsHubPage>
  );
}
