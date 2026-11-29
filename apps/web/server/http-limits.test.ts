import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { GET as discordCallback } from "@/app/api/auth/discord/callback/route";
import { GET as discordLogin } from "@/app/api/auth/discord/login/route";
import { POST as stripeWebhook } from "@/app/api/billing/stripe/route";
import { GET as jwtKey } from "@/app/api/remote/jwt-key/route";
import { GET as trpcGet } from "@/app/api/trpc/[trpc]/route";
import { POST as testLoginRoute } from "@/app/api/auth/test/login/route";
import { POST as trpcPost } from "@/app/api/trpc/[trpc]/route";
import {
  AUTH_IP_MAX,
  BAD_KEY_PER_IP,
  BILLING_WEBHOOK_PER_IP,
  MUTATIONS_PER_MINUTE,
  REMOTE_BAD_TOKEN_PER_IP,
  TRPC_ANON_REQUESTS_PER_MINUTE,
  TRPC_REQUESTS_PER_MINUTE,
} from "./http-limits";
import { getLimiter } from "./lib/ratelimit";
import { createContext } from "./context";
import { useHarness } from "./test/harness";

const h = useHarness();

const testLogin = (ip: string, discordId = "630000000000000001") =>
  testLoginRoute(new Request("http://panel.test/api/auth/test/login", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify({ discordId, name: "RL" }) }));
const callback = (ip: string) => discordCallback(new NextRequest("http://panel.test/api/auth/discord/callback?code=x&state=y", { headers: { "x-forwarded-for": ip } }));
const post = (cookie: string | null, ip = "203.0.113.77") =>
  createContext(new Request("http://panel.test/api/trpc/auth.logout", { method: "POST", headers: { ...(cookie ? { cookie } : {}), "x-forwarded-for": ip } }), new Headers());

describe("rate limits op de HTTP-ingangen", () => {
  it("test-login per IP: daarna 429, ander IP kan nog", async () => {
    for (let i = 0; i < AUTH_IP_MAX; i++) expect((await testLogin("192.0.2.10")).status).toBe(200);
    const res = await testLogin("192.0.2.10");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await testLogin("192.0.2.11")).status).toBe(200);
  });

  it("Discord-callback per IP: daarna redirect naar /login?error=ratelimit", async () => {
    for (let i = 0; i < AUTH_IP_MAX; i++) expect((await callback("192.0.2.20")).headers.get("location")).toContain("error=state");
    expect((await callback("192.0.2.20")).headers.get("location")).toContain("error=ratelimit");
    expect((await callback("192.0.2.21")).headers.get("location")).toContain("error=state");
  });

  it("tRPC-mutaties per gebruiker (niet per IP); queries vallen onder de ruimere limiet", async () => {
    const a = await h.user({ discordId: "630000000000000002" });
    const b = await h.user({ discordId: "630000000000000003" });
    for (let i = 0; i < MUTATIONS_PER_MINUTE; i++) await post(a.cookie);
    await expect(post(a.cookie)).rejects.toThrow(/RATE_LIMITED/);
    await expect(post(a.cookie, "198.51.100.5")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    await expect(post(b.cookie)).resolves.toBeTruthy(); // andere gebruiker, zelfde IP
    // GET (query) valt niet onder de mutatielimiet
    await expect(createContext(new Request("http://panel.test/api/trpc/auth.me", { headers: { cookie: a.cookie } }), new Headers())).resolves.toBeTruthy();
  });

  it("de route geeft een nette TOO_MANY_REQUESTS-fout met RATE_LIMITED", async () => {
    const u = await h.user({ discordId: "630000000000000004" });
    const call = () =>
      trpcPost(new Request("http://panel.test/api/trpc/account.revokeOtherSessions", { method: "POST", headers: { cookie: u.cookie, "content-type": "application/json" }, body: "{}" }));
    for (let i = 0; i < MUTATIONS_PER_MINUTE; i++) await post(u.cookie);
    const res = await call();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.text()).toContain("RATE_LIMITED");
  });

  it("anoniem per IP", async () => {
    for (let i = 0; i < MUTATIONS_PER_MINUTE; i++) await post(null, "192.0.2.99");
    await expect(post(null, "192.0.2.99")).rejects.toThrow(/RATE_LIMITED/);
  });

  it("alle tRPC-verzoeken (ook queries) per gebruiker: route geeft 429 met Retry-After", async () => {
    const u = await h.user({ discordId: "630000000000000005" });
    const get = () => trpcGet(new Request("http://panel.test/api/trpc/auth.me?input=%7B%7D", { headers: { cookie: u.cookie, "x-forwarded-for": "203.0.113.78" } }));
    expect((await get()).status).toBe(200);
    for (let i = 1; i < TRPC_REQUESTS_PER_MINUTE; i++) await getLimiter().hit(`http:trpc-all:u:${u.id}`, 60);
    const res = await get();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.text()).toContain("RATE_LIMITED");
    // een andere gebruiker op hetzelfde IP heeft er geen last van
    const b = await h.user({ discordId: "630000000000000006" });
    expect((await trpcGet(new Request("http://panel.test/api/trpc/auth.me?input=%7B%7D", { headers: { cookie: b.cookie, "x-forwarded-for": "203.0.113.78" } }))).status).toBe(200);
  });

  it("anonieme queries per IP", async () => {
    const get = (ip: string) => trpcGet(new Request("http://panel.test/api/trpc/auth.branding?input=%7B%7D", { headers: { "x-forwarded-for": ip } }));
    for (let i = 0; i < TRPC_ANON_REQUESTS_PER_MINUTE; i++) await getLimiter().hit("http:trpc-all:ip:192.0.2.98", 60);
    expect((await get("192.0.2.98")).status).toBe(429);
    expect((await get("192.0.2.97")).status).toBe(200);
  });

  it("ongeldige API-sleutels op tRPC per IP (gedeeld met REST); een geldige sessie op dat IP blijft werken", async () => {
    const bad = (ip: string) => createContext(new Request("http://panel.test/api/trpc/auth.me", { headers: { authorization: `Bearer ${"x".repeat(40)}`, "x-forwarded-for": ip } }), new Headers());
    for (let i = 0; i < BAD_KEY_PER_IP; i++) expect((await bad("198.51.100.40")).session).toBeNull();
    const hdrs = new Headers();
    await expect(createContext(new Request("http://panel.test/api/trpc/auth.me", { headers: { authorization: `Bearer ${"y".repeat(40)}`, "x-forwarded-for": "198.51.100.40" } }), hdrs)).rejects.toThrow(/RATE_LIMITED/);
    expect(hdrs.get("retry-after")).toBe("60");
    expect((await bad("198.51.100.41")).session).toBeNull();
    const u = await h.user({ discordId: "630000000000000007" });
    const ok = await createContext(new Request("http://panel.test/api/trpc/auth.me", { headers: { cookie: u.cookie, "x-forwarded-for": "198.51.100.40" } }), new Headers());
    expect(ok.session?.userId).toBe(u.id);
  });

  it("/api/remote: alleen ongeldige node-tokens tellen per IP; de echte node blijft door", async () => {
    const req = (token: string, ip = "203.0.113.90") => jwtKey(new Request("http://panel.test/api/remote/jwt-key", { headers: { authorization: `Bearer ${token}`, "x-forwarded-for": ip } }), { params: Promise.resolve({}) });
    for (let i = 0; i < REMOTE_BAD_TOKEN_PER_IP; i++) expect((await req("fout")).status).toBe(401);
    const limited = await req("fout");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await req(h.env.NODE_TOKEN!)).status).toBe(200);
    expect((await req("fout", "203.0.113.91")).status).toBe(401);
  });

  it("Discord-login per IP: daarna redirect naar /login?error=ratelimit", async () => {
    const go = (ip: string) => discordLogin(new Request("http://panel.test/api/auth/discord/login", { headers: { "x-forwarded-for": ip } }));
    for (let i = 0; i < AUTH_IP_MAX; i++) expect((await go("192.0.2.30")).headers.get("location")).not.toContain("error=ratelimit");
    expect((await go("192.0.2.30")).headers.get("location")).toContain("error=ratelimit");
    expect((await go("192.0.2.31")).headers.get("location")).not.toContain("error=ratelimit");
  });

  it("betaal-webhooks per IP (ruim), 429 met Retry-After", async () => {
    const hook = (ip: string) => stripeWebhook(new Request("http://panel.test/api/billing/stripe", { method: "POST", headers: { "x-forwarded-for": ip }, body: "{}" }));
    for (let i = 0; i < BILLING_WEBHOOK_PER_IP; i++) await getLimiter().hit("http:billing-stripe:ip:192.0.2.40", 60);
    const res = await hook("192.0.2.40");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await hook("192.0.2.41")).status).not.toBe(429);
  });
});
