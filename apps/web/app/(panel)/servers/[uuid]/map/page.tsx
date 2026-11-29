"use client";
import { BlueMapManager } from "@/app/_components/server/bluemap-manager";
import { useServer } from "@/app/_hooks/use-server";

export default function MapPage() {
  const server = useServer();
  if (!server.data) return null;
  return <BlueMapManager server={server.data} />;
}
