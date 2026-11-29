/**
 * Rate limits voor de HTTP-ingangen (OAuth, test-login, tRPC, REST, webhooks, daemon→panel), via de gedeelde
 * limiter (Redis, anders begrensd geheugen). Vaste vensters; een 429 krijgt altijd `Retry-After`.
 */
import { TRPCError } from "@trpc/server";
import { getLimiter } from "./lib/ratelimit";
import { clientIp } from "./login";

export const AUTH_IP_MAX = 20;
export const AUTH_IP_WINDOW_SECONDS = 60;
/** tRPC-mutaties (POST) per gebruiker per minuut; anoniem per IP. */
export const MUTATIONS_PER_MINUTE = 300;
/** Alle tRPC-verzoeken (ook queries, één HTTP-verzoek = één tel, ook bij batching) per ingelogde gebruiker per minuut. */
export const TRPC_REQUESTS_PER_MINUTE = 1200;
/** Alle tRPC-verzoeken zonder sessie per IP per minuut (loginpagina, statuspagina's). */
export const TRPC_ANON_REQUESTS_PER_MINUTE = 300;
/** Ongeldige API-sleutels (Bearer) per IP per minuut, tRPC en REST samen. */
export const BAD_KEY_PER_IP = 30;
/** Ongeldige node-tokens op /api/remote/* per IP per minuut. Geldige tokens worden nooit begrensd. */
export const REMOTE_BAD_TOKEN_PER_IP = 60;
/** Webhooks van betaalproviders per IP per minuut (ruim: Stripe/Mollie sturen bursts bij retries). */
export const BILLING_WEBHOOK_PER_IP = 120;

const ipOf = (req: Request) => clientIp(req) ?? "unknown";

/** Telt een verzoek voor `name` per IP; false als de limiet bereikt is. */
export async function allowPerIp(req: Request, name: string, max = AUTH_IP_MAX, windowSeconds = AUTH_IP_WINDOW_SECONDS): Promise<boolean> {
  return (await getLimiter().hit(`http:${name}:ip:${ipOf(req)}`, windowSeconds)) <= max;
}

/** JSON-antwoord 429 met Retry-After (seconden). */
export function tooManyResponse(retryAfterSeconds = 60, error = "rate_limited"): Response {
  return new Response(JSON.stringify({ error }), {
    status: 429,
    headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": String(retryAfterSeconds) },
  });
}

/** Per IP begrenzen; geeft een 429-Response als de limiet bereikt is, anders null. */
export async function limitPerIp(req: Request, name: string, max: number, windowSeconds = 60): Promise<Response | null> {
  return (await allowPerIp(req, name, max, windowSeconds)) ? null : tooManyResponse(windowSeconds);
}

/** TOO_MANY_REQUESTS `RATE_LIMITED` voor tRPC; zet Retry-After in de response-headers (de route geeft die mee). */
export function rateLimited(resHeaders: Headers | null, retryAfterSeconds = 60): TRPCError {
  resHeaders?.set("retry-after", String(retryAfterSeconds));
  return new TRPCError({ code: "TOO_MANY_REQUESTS", message: "RATE_LIMITED" });
}

/** Een ongeldige Bearer-sleutel telt per IP (tegen raden en log-ruis); daarna RATE_LIMITED. */
export async function limitBadKey(req: Request, resHeaders: Headers | null): Promise<void> {
  if (!(await allowPerIp(req, "apikey-bad", BAD_KEY_PER_IP, 60))) throw rateLimited(resHeaders);
}

/**
 * tRPC-mutaties (POST) per gebruiker, anoniem per IP. Ruim bemeten: bedoeld tegen runaway scripts,
 * niet tegen normaal gebruik. Gooit TOO_MANY_REQUESTS met message RATE_LIMITED.
 */
export async function limitMutations(req: Request, userId: number | null, resHeaders: Headers | null = null): Promise<void> {
  if (req.method !== "POST") return;
  const key = userId !== null ? `http:trpc:u:${userId}` : `http:trpc:ip:${ipOf(req)}`;
  if ((await getLimiter().hit(key, 60)) > MUTATIONS_PER_MINUTE) throw rateLimited(resHeaders);
}

/** Alle tRPC-verzoeken: per ingelogde gebruiker (sessie of sleutel) of anoniem per IP, plus de mutatielimiet. */
export async function limitTrpc(req: Request, userId: number | null, resHeaders: Headers | null = null): Promise<void> {
  const [key, max] = userId !== null ? [`http:trpc-all:u:${userId}`, TRPC_REQUESTS_PER_MINUTE] : [`http:trpc-all:ip:${ipOf(req)}`, TRPC_ANON_REQUESTS_PER_MINUTE];
  if ((await getLimiter().hit(key, 60)) > max) throw rateLimited(resHeaders);
  await limitMutations(req, userId, resHeaders);
}
