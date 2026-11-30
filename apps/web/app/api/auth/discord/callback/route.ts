import { ensureBooted } from "@/server/boot";
import { finishLogin } from "@/server/discord";
import { finishLink, isLinkCallback } from "@/server/login-methods";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  await ensureBooted();
  // Een state met het voorvoegsel `link.` komt van "Discord koppelen" (account.discordLinkUrl), niet van een login.
  return isLinkCallback(req) ? finishLink(req) : finishLogin(req);
}
