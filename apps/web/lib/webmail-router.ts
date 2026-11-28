/**
 * Webmail-router: mock (PANEL_MOCK=1) of de echte uit server/webmail. Zie packages/api/webmail-contract.ts.
 */
import "server-only";
import { buildWebmailRouter, type WebmailCtx } from "@panel/api/webmail";
import { createWebmailMock, mockWebmailSession } from "@panel/api/mock/webmail";
import { createWebmailContext, webmailImplementation } from "@/server/webmail";

export const isWebmailMock = process.env.PANEL_MOCK === "1";

/** In mockmodus ook gebruikt door de bijlage-routes (mock-inhoud en uploads). */
export const webmailMock = isWebmailMock ? createWebmailMock() : null;

export const webmailRouter = buildWebmailRouter(webmailMock ?? webmailImplementation);

export async function webmailContextFor(req: Request, resHeaders: Headers): Promise<WebmailCtx> {
  if (isWebmailMock) return { session: mockWebmailSession(), ip: "127.0.0.1", userAgent: req.headers.get("user-agent"), resHeaders };
  return createWebmailContext(req, resHeaders);
}
