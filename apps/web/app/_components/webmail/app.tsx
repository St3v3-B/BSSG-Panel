"use client";
/** Ingang van de webmail: inlogscherm zonder sessie, anders de app. */
import { Inbox } from "lucide-react";
import { useEffect } from "react";
import { useLocale, useT } from "@/app/_lib/i18n";
import { WebmailLogin } from "./login";
import { WebmailShell } from "./shell";
import { wm } from "./trpc";

export function WebmailApp() {
  const t = useT().webmail;
  const { locale, setLocale } = useLocale();
  const me = wm.auth.me.useQuery(undefined, { staleTime: 60_000, refetchOnWindowFocus: true, retry: 1 });
  const settings = wm.settings.get.useQuery(undefined, { enabled: !!me.data, staleTime: 5 * 60_000 });
  // Taal uit de instellingen van de mailbox (null = die van de browser/cookie).
  const pref = settings.data?.locale;
  useEffect(() => {
    if (pref && pref !== locale) setLocale(pref);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pref]);

  useEffect(() => {
    if (me.data === null) document.title = `${t.login.submit} · ${t.appName}`;
  }, [me.data, t]);

  if (me.isPending) return <Splash />;
  if (!me.data) return <WebmailLogin />;
  return <WebmailShell me={me.data} />;
}

function Splash() {
  return (
    <div className="grid min-h-dvh place-items-center bg-background" aria-busy="true">
      <div className="brand-gradient grid size-14 animate-pulse place-items-center rounded-2xl text-white shadow-lg shadow-primary/30">
        <Inbox className="size-7" />
      </div>
    </div>
  );
}
