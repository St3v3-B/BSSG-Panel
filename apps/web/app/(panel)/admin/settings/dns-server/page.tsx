"use client";
import { DnsServerSettings } from "@/app/_components/admin/dns-server";
import { SettingsSubpage } from "@/app/_components/admin/settings-page";

export default function DnsServerSettingsPage() {
  return (
    <SettingsSubpage page="dnsServer">
      <DnsServerSettings />
    </SettingsSubpage>
  );
}
