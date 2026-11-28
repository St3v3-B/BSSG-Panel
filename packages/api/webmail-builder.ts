/**
 * Bouwt de webmail-router uit ./webmail-contract.ts plus een implementatie (zelfde opzet als ./trpc-builder.ts,
 * maar met een eigen context: een webmail-sessie in plaats van een panelsessie).
 */
import { initTRPC, TRPCError } from "@trpc/server";
import type { TRPCBuiltRouter, TRPCMutationProcedure, TRPCQueryProcedure } from "@trpc/server";
import superjson from "superjson";
import type { z } from "zod";
import { webmailContract, type WebmailAccess, type WebmailContract, type WebmailProcDef } from "./webmail-contract";

/** Webmail-sessie zoals de implementatie hem in de context zet. */
export interface WebmailSessionCtx {
  sessionId: string;
  mailboxId: number;
  /** Het mailboxadres (kleine letters). Procedures gebruiken uitsluitend dit adres. */
  address: string;
  domainId: number;
  expiresAt: Date;
}

export interface WebmailCtx {
  session: WebmailSessionCtx | null;
  ip: string | null;
  userAgent: string | null;
  /** Response-headers (Set-Cookie). */
  resHeaders: Headers;
}

type IsProc<T> = T extends WebmailProcDef ? true : false;

export type WebmailHandler<P extends WebmailProcDef> = (opts: {
  input: z.output<P["input"]>;
  ctx: WebmailCtx;
}) => Promise<z.input<P["output"]>> | z.input<P["output"]>;

export type WebmailImplementation<T = WebmailContract> = {
  [K in keyof T]: IsProc<T[K]> extends true ? WebmailHandler<T[K] & WebmailProcDef> : WebmailImplementation<T[K]>;
};

const t = initTRPC.context<WebmailCtx>().create({ transformer: superjson });
type Root = typeof t._config.$types;

type ProcOf<P extends WebmailProcDef> = P["kind"] extends "query"
  ? TRPCQueryProcedure<{ input: z.input<P["input"]>; output: z.output<P["output"]>; meta: unknown }>
  : TRPCMutationProcedure<{ input: z.input<P["input"]>; output: z.output<P["output"]>; meta: unknown }>;

type RecordOf<T> = {
  [K in keyof T]: IsProc<T[K]> extends true ? ProcOf<T[K] & WebmailProcDef> : RecordOf<T[K]>;
};

export type WebmailRouter = TRPCBuiltRouter<Root, RecordOf<WebmailContract>>;

export function checkWebmailAccess(access: WebmailAccess, ctx: WebmailCtx): void {
  if (access === "public") return;
  if (!ctx.session) throw new TRPCError({ code: "UNAUTHORIZED" });
}

function isProc(v: unknown): v is WebmailProcDef {
  return typeof v === "object" && v !== null && "kind" in v && "access" in v && "input" in v;
}

function build(def: Record<string, unknown>, impl: Record<string, unknown>, path: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, node] of Object.entries(def)) {
    const p = path ? `${path}.${key}` : key;
    const handler = impl?.[key];
    if (isProc(node)) {
      if (typeof handler !== "function") throw new Error(`webmail implementation missing for ${p}`);
      const access = node.access;
      const proc = t.procedure
        .use(({ ctx, next }) => {
          checkWebmailAccess(access, ctx);
          return next();
        })
        .input(node.input)
        .output(node.output);
      const fn = handler as (o: { input: unknown; ctx: WebmailCtx }) => unknown;
      out[key] = node.kind === "query" ? proc.query(({ input, ctx }) => fn({ input, ctx }) as never) : proc.mutation(({ input, ctx }) => fn({ input, ctx }) as never);
    } else {
      out[key] = build(node as Record<string, unknown>, (handler ?? {}) as Record<string, unknown>, p);
    }
  }
  return out;
}

export function buildWebmailRouter(impl: WebmailImplementation): WebmailRouter {
  return t.router(build(webmailContract as unknown as Record<string, unknown>, impl as unknown as Record<string, unknown>, "") as never) as unknown as WebmailRouter;
}

/** Elke procedure gooit NOT_IMPLEMENTED; startpunt voor een implementatie. */
export function notImplementedWebmail(): WebmailImplementation {
  const walk = (def: Record<string, unknown>, path: string): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(def).map(([k, v]) => {
        const p = path ? `${path}.${k}` : k;
        return [
          k,
          isProc(v)
            ? () => {
                throw new TRPCError({ code: "NOT_IMPLEMENTED", message: `NOT_IMPLEMENTED: webmail.${p}` });
              }
            : walk(v as Record<string, unknown>, p),
        ];
      }),
    );
  return walk(webmailContract as unknown as Record<string, unknown>, "") as unknown as WebmailImplementation;
}

/** Alle procedurepaden ("messages.list", …). */
export function webmailProcedurePaths(): Array<{ path: string; def: WebmailProcDef }> {
  const out: Array<{ path: string; def: WebmailProcDef }> = [];
  const walk = (def: Record<string, unknown>, path: string) => {
    for (const [k, v] of Object.entries(def)) {
      const p = path ? `${path}.${k}` : k;
      if (isProc(v)) out.push({ path: p, def: v });
      else walk(v as Record<string, unknown>, p);
    }
  };
  walk(webmailContract as unknown as Record<string, unknown>, "");
  return out;
}

export const createWebmailCallerFactory = t.createCallerFactory;
