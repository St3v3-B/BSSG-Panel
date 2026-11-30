"use client";
/**
 * Vraag na het inloggen om de andere inlogmethode te koppelen: Discord (wie met gebruikersnaam + wachtwoord of passkey
 * binnenkomt) of een gebruikersnaam + wachtwoord als reserve (wie alleen Discord heeft). Wat er gevraagd wordt bepaalt
 * de server (`account.loginMethods().prompt`); null = niets.
 *
 * Niet-blokkerend: een kaart onderin (geen modale dialoog). Niet tijdens de rondleiding (nog ongeziene stappen of de
 * kaart van de rondleiding open), niet op /account (daar staat het overzicht) en niet op /login, /setup, /invite of
 * bij een verplichte wachtwoordwijziging. "Later" = deze sessie niet meer, "Niet meer vragen" = op elk apparaat.
 */
import type { Me } from "@panel/api";
import { KeyRound, MessageCircle } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/app/_components/ui/button";
import { isAdminPath } from "@/app/_components/nav-items";
import { isTourBlockedPath, pendingSteps } from "@/app/_components/onboarding/tour-steps";
import { useT } from "@/app/_lib/i18n";

/** Pagina's waar de vraag nooit verschijnt. */
export const isLoginPromptBlockedPath = (pathname: string) => isTourBlockedPath(pathname) || /^\/(account|invite|setup)(\/|$)/.test(pathname);

/** Een kaart van de rondleiding staat open. */
const tourOpen = () => typeof document !== "undefined" && !!document.querySelector("[data-tour-card]");

export function LoginPrompt({ me }: { me: Me }) {
  const t = useT();
  const p = t.loginLinks.prompt;
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const utils = trpc.useUtils();
  const titleId = useId();
  const skip = me.isEmergency || !!me.passwordChangeRequired || isLoginPromptBlockedPath(pathname);
  const methods = trpc.account.loginMethods.useQuery(undefined, { enabled: !skip, staleTime: 5 * 60_000, retry: false });
  const tours = trpc.account.tours.useQuery(undefined, { enabled: !skip, staleTime: 5 * 60_000, retry: false });
  const dismiss = trpc.account.dismissLoginPrompt.useMutation({ onSettled: () => void utils.account.loginMethods.invalidate() });
  const [hidden, setHidden] = useState(false);
  // Eerst de rondleiding de kans geven om te starten (die wacht ~0,7 s); daarna pas beslissen.
  const [settled, setSettled] = useState(false);
  const [tourVisible, setTourVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), 1200);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    // De kaart van de rondleiding komt en gaat buiten deze component om: even kijken.
    const check = () => setTourVisible(tourOpen());
    check();
    const iv = setInterval(check, 500);
    return () => clearInterval(iv);
  }, []);

  const prompt = methods.data?.prompt ?? null;
  if (skip || hidden || !prompt || !settled || tourVisible || !tours.data) return null;
  const fullAdmin = me.isAdmin && me.totpEnabled && me.totpVerified;
  if (pendingSteps("user", tours.data, fullAdmin).length > 0) return null;
  if (fullAdmin && isAdminPath(pathname) && pendingSteps("admin", tours.data, fullAdmin).length > 0) return null;

  const discord = prompt === "link_discord";
  const close = (forever: boolean) => {
    setHidden(true);
    utils.account.loginMethods.setData(undefined, (old) => (old ? { ...old, prompt: null } : old));
    dismiss.mutate({ forever });
  };

  return (
    <section
      role="region"
      aria-labelledby={titleId}
      data-testid="login-prompt"
      data-prompt={prompt}
      className="mb-6 rounded-xl border border-primary/30 bg-primary/5 p-4 text-card-foreground sm:flex sm:items-center sm:gap-4"
    >
      <div className="flex min-w-0 gap-3 sm:flex-1">
        <span className="mt-0.5 text-primary" aria-hidden>
          {discord ? <MessageCircle className="size-5" /> : <KeyRound className="size-5" />}
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <h2 id={titleId} className="font-semibold">
            {discord ? p.linkDiscordTitle : p.createPasswordTitle}
          </h2>
          <p className="text-sm text-muted-foreground">{discord ? p.linkDiscordText : p.createPasswordText}</p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap justify-end gap-2 sm:mt-0 sm:shrink-0">
        <Button variant="ghost" size="sm" onClick={() => close(true)} data-testid="login-prompt-never">
          {p.never}
        </Button>
        <Button variant="outline" size="sm" onClick={() => close(false)} data-testid="login-prompt-later">
          {p.later}
        </Button>
        <Button
          size="sm"
          onClick={() => {
            // Deze sessie niet nog eens vragen; op de accountpagina gaat het formulier meteen open.
            close(false);
            router.push(discord ? "/account?setup=discord" : "/account?setup=password");
          }}
          data-testid="login-prompt-now"
        >
          {p.now}
        </Button>
      </div>
    </section>
  );
}
