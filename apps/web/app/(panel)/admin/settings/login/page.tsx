"use client";
import { DiscordSettingsCard } from "@/app/_components/setup/settings-cards";
import { SettingsSubpage } from "@/app/_components/admin/settings-page";

export default function LoginSettingsPage() {
  return (
    <SettingsSubpage page="login">
      <DiscordSettingsCard />
    </SettingsSubpage>
  );
}
