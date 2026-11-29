"use client";
import { BackupsHubPage } from "@/app/_components/admin/backups-hub";
import { DisasterRecoveryAdmin } from "@/app/_components/disaster-recovery/disaster-recovery";

/** Beheer > Backups > Disaster recovery (was /admin/settings/disaster-recovery). */
export default function DisasterRecoveryPage() {
  return (
    <BackupsHubPage page="dr">
      <DisasterRecoveryAdmin />
    </BackupsHubPage>
  );
}
