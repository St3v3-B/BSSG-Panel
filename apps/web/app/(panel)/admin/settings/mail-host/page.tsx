"use client";
import { MailHostSettingsCard } from "@/app/_components/setup/settings-cards";
import { SettingsSubpage } from "@/app/_components/admin/settings-page";

export default function MailHostSettingsPage() {
  return (
    <SettingsSubpage page="mailHost">
      <MailHostSettingsCard />
    </SettingsSubpage>
  );
}
