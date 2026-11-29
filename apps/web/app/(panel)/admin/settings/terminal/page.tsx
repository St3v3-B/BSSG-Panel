"use client";
import { TerminalSettingsCard } from "@/app/_components/admin/terminal-toggles";
import { SettingsSubpage } from "@/app/_components/admin/settings-page";

export default function TerminalSettingsPage() {
  return (
    <SettingsSubpage page="terminal">
      <TerminalSettingsCard />
    </SettingsSubpage>
  );
}
