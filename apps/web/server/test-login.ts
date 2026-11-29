import { DiscordId } from "@panel/api";
import { z } from "zod";
import { ensureBooted } from "./boot";
import { testLoginEnabled } from "./env";
import { AUTH_IP_MAX, allowPerIp } from "./http-limits";
import { loginWithProfile } from "./login";

const Body = z.object({ discordId: DiscordId, name: z.string().min(1).max(100) });

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

export async function testLogin(req: Request): Promise<Response> {
  if (!testLoginEnabled()) return new Response("Not Found", { status: 404 });
  await ensureBooted();
  // Alleen op .test met PANEL_INSECURE_TEST_LOGIN=1. PANEL_TEST_LOGIN_IP_MAX (tests/lib/env.sh) verruimt de limiet voor de
  // e2e-suite, die veel logins vanaf één IP doet; standaard AUTH_IP_MAX per minuut.
  const max = Number(process.env.PANEL_TEST_LOGIN_IP_MAX) || AUTH_IP_MAX;
  if (!(await allowPerIp(req, "test-login", max))) return json(429, { error: "too_many_requests" }, { "retry-after": "60" });
  let input: z.output<typeof Body>;
  try {
    const r = Body.safeParse(await req.json());
    if (!r.success) return json(400, { error: "bad_request", message: r.error.issues.map((i) => i.message).join("; ") });
    input = r.data;
  } catch {
    return json(400, { error: "bad_request" });
  }
  const r = await loginWithProfile({ discordId: input.discordId, name: input.name, avatarUrl: null }, req, "test");
  if (!r.ok) return json(403, { error: "blocked" });
  return json(200, { ok: true, userId: r.userId, totpPending: r.totpPending }, { "set-cookie": r.setCookie });
}
