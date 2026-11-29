"use client";
/**
 * De mailcomponenten werken voor de admin (`mail.*`, Admin > Mail) en voor een klant (`myMail.*`, pagina Mail).
 * `MailScopeProvider` kiest de API en de paden; zonder provider is het de admin-variant.
 *
 * De procedures die beide kanten delen (domains.list/get/delete/dnsRecords/checkDns, mailboxes.*, aliases.*) hebben
 * in het contract precies dezelfde invoer en uitvoer; daarom mag `myMail` hier als `mail` getypeerd worden. Wat
 * alleen de admin heeft (update, rotateDkim, applyDns, …) tonen de componenten alleen als `isAdmin`.
 */
import { createContext, useContext, type ReactNode } from "react";
import type { MailDomain, MailDomainPermission } from "@panel/api";
import { trpc } from "@/lib/trpc";

export type MailScopeKind = "admin" | "user";

const Ctx = createContext<MailScopeKind>("admin");

export function MailScopeProvider({ scope, children }: { scope: MailScopeKind; children: ReactNode }) {
  return <Ctx.Provider value={scope}>{children}</Ctx.Provider>;
}

export function useMailScope() {
  const scope = useContext(Ctx);
  const isAdmin = scope === "admin";
  const utils = trpc.useUtils();
  const api = isAdmin ? trpc.mail : (trpc.myMail as unknown as typeof trpc.mail);
  const u = isAdmin ? utils.mail : (utils.myMail as unknown as typeof utils.mail);
  const base = isAdmin ? "/admin/mail/domains" : "/mail/domains";
  return {
    scope,
    isAdmin,
    /** Gedeelde procedures (zie boven). */
    api,
    /** Cache-hulp voor dezelfde procedures. */
    u,
    /** Lijst van domeinen; `domainHref(id)` = detailpagina. */
    listHref: isAdmin ? "/admin/mail/domains" : "/mail",
    newHref: `${base}/new`,
    domainHref: (id: number) => `${base}/${id}`,
    /** Na een wijziging: tellers/quota opnieuw ophalen. */
    invalidateSummary: () => (isAdmin ? utils.mail.status.invalidate() : Promise.all([utils.myMail.quota.invalidate(), utils.myMail.access.invalidate()])),
  };
}

/**
 * Rechten van de gebruiker op een domein (uit `MailDomain.access`), om knoppen te verbergen; de server dwingt ze zelf af.
 * Admin-scope: alles. Zonder domein (nog aan het laden): niets.
 */
export function useDomainAccess(domain: Pick<MailDomain, "access"> | null | undefined) {
  const { isAdmin } = useMailScope();
  const a = domain?.access;
  const can = (p: MailDomainPermission) => isAdmin || (!!a && a.permissions.includes(p));
  return {
    can,
    role: isAdmin ? ("admin" as const) : (a?.role ?? null),
    isManager: !isAdmin && a?.role === "manager",
    canDelete: isAdmin || !!a?.canDelete,
  };
}
