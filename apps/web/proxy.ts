// Eigenaar: orchestrator (skelet). De logica zit in server/proxy.ts (panel-api).
import type { NextRequest } from "next/server";
import { authProxy } from "@/server/proxy";

export function proxy(req: NextRequest) {
  return authProxy(req);
}

// Alles behalve Next's eigen statische bestanden: ook /api/trpc en /api/remote, zodat die op het mail-domein
// 404 geven (authProxy laat /api/ op het panel-domein ongemoeid).
export const config = {
  matcher: ["/((?!_next/static|_next/image).*)"],
};
