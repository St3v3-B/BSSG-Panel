"use client";
/**
 * Quarantaine, trace en statistieken bestaan onder `mail.*` (admin) en `myMail.*` (klant) met dezelfde invoer en
 * uitvoer; alleen `quarantine.settings/updateSettings` zijn admin. De kant volgt de MailScopeProvider van de mailpagina's.
 */
import { trpc } from "@/lib/trpc";
import { useMailScope } from "@/app/_components/mail/scope";

export function useMailQScope() {
  const { isAdmin } = useMailScope();
  const utils = trpc.useUtils();
  const api = isAdmin ? trpc.mail : (trpc.myMail as unknown as typeof trpc.mail);
  const u = isAdmin ? utils.mail : (utils.myMail as unknown as typeof utils.mail);
  const base = isAdmin ? "/admin/mail" : "/mail";
  return { isAdmin, api, u, quarantineHref: `${base}/quarantine`, traceHref: `${base}/trace` };
}

/** Maildomeinen van deze kant (voor filters). */
export function useMailQDomains() {
  const { isAdmin } = useMailScope();
  const a = trpc.mail.domains.list.useQuery(undefined, { enabled: isAdmin, staleTime: 60_000 });
  const c = trpc.myMail.domains.list.useQuery(undefined, { enabled: !isAdmin, staleTime: 60_000 });
  return (isAdmin ? a.data : c.data) ?? [];
}
