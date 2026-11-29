"use client";
import { FeaturesSettingsCard } from "@/app/_components/setup/settings-cards";
import { SettingsSubpage } from "@/app/_components/admin/settings-page";

export default function FeaturesSettingsPage() {
  return (
    <SettingsSubpage page="features">
      <FeaturesSettingsCard />
    </SettingsSubpage>
  );
}
