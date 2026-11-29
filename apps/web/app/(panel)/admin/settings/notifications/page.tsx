"use client";
import { AdminWebhookCard } from "@/app/_components/notifications/webhook-card";
import { AlarmDefaultsCard } from "@/app/_components/admin/alarms";
import { SettingsSubpage } from "@/app/_components/admin/settings-page";

export default function NotificationSettingsPage() {
  return (
    <SettingsSubpage page="notifications">
      <AdminWebhookCard />
      <AlarmDefaultsCard />
    </SettingsSubpage>
  );
}
