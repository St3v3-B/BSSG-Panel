"use client";
import { CurseforgeSettingsCard } from "@/app/_components/admin/curseforge-card";
import { SettingsSubpage } from "@/app/_components/admin/settings-page";

export default function CurseforgeSettingsPage() {
  return (
    <SettingsSubpage page="curseforge">
      <CurseforgeSettingsCard />
    </SettingsSubpage>
  );
}
