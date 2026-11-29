"use client";
import { BackupsHubPage } from "@/app/_components/admin/backups-hub";
import { S3TargetsAdmin } from "@/app/_components/admin/settings";

/** Beheer > Backups > Opslaglocaties (was /admin/settings/backup-storage). */
export default function BackupLocationsPage() {
  return (
    <BackupsHubPage page="locations">
      <S3TargetsAdmin />
    </BackupsHubPage>
  );
}
