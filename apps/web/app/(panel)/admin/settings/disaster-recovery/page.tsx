import { redirect } from "next/navigation";

/** Oude URL: disaster recovery staat nu onder Beheer > Backups (redirect, zodat bestaande links blijven werken). */
export default function DisasterRecoveryRedirect() {
  redirect("/admin/backups/disaster-recovery");
}
