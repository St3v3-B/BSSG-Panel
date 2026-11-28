/**
 * Ingang `@panel/api/webmail` (server): contract, schema's, builder en hulpfuncties van de webmail.
 * UI-code importeert waarden uit `@panel/api/webmail-schemas` of `@panel/api/webmail-util` (zonder @trpc/server);
 * types mogen ook hiervandaan (`import type`).
 */
export * from "./webmail-schemas";
export { webmailContract, type WebmailContract, type WebmailAccess, type WebmailProcDef } from "./webmail-contract";
export {
  buildWebmailRouter,
  notImplementedWebmail,
  webmailProcedurePaths,
  checkWebmailAccess,
  createWebmailCallerFactory,
  type WebmailRouter,
  type WebmailCtx,
  type WebmailSessionCtx,
  type WebmailImplementation,
  type WebmailHandler,
} from "./webmail-builder";
export * from "./webmail-util";
