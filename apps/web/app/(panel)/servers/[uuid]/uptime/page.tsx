"use client";
import { UptimePanel } from "@/app/_components/uptime/uptime-panel";
import { useServer } from "@/app/_hooks/use-server";

export default function UptimePage() {
  const server = useServer();
  if (!server.data) return null; // de layout toont laden en fouten
  return <UptimePanel uuid={server.data.uuid} />;
}
