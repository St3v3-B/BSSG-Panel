// Eigenaar: orchestrator (skelet). De logica zit in server/proxy.ts (panel-api) en server/setup/proxy.ts (wizard).
import type { NextRequest } from "next/server";
import { authProxy } from "@/server/proxy";
import { setupProxy } from "@/server/setup/proxy";

export async function proxy(req: NextRequest) {
  return (await setupProxy(req)) ?? authProxy(req);
}

// Alles behalve Next's eigen statische bestanden: ook /api/trpc en /api/remote, zodat die op het mail-domein
// 404 geven (authProxy laat /api/ op het panel-domein ongemoeid).
export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
