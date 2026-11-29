"use client";
import { BackupsHubPage } from "@/app/_components/admin/backups-hub";
import { BackupSecuritySettings } from "@/app/_components/backups/backup-security-settings";

/** Beheer > Backups > Hersteltests: interval, nu testen en de laatste uitslagen. */
export default function BackupRestoreTestsPage() {
  return (
    <BackupsHubPage page="tests">
      <div className="max-w-3xl">
        <BackupSecuritySettings part="tests" />
      </div>
    </BackupsHubPage>
  );
}
