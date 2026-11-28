"use client";
// Installatiewizard. Bereikbaar zolang de setup niet voltooid is; daarna maakt de proxy er een 404 van
// (server/setup/proxy.ts).
import { SetupWizard } from "@/app/_components/setup/wizard";

export default function SetupPage() {
  return <SetupWizard />;
}
