"use client";
import { ArrowRight, Eye, EyeOff, Lock, Mail } from "lucide-react";
import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { LocaleSwitcher } from "@/app/_components/locale-switcher";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorInfo } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { wm } from "./trpc";
import { WebmailThemeButton } from "./theme";

/** Maildomein uit de hostnaam ("mail.voorbeeld.nl" → "voorbeeld.nl"). */
export function domainFromHost(host: string): string | null {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  if (!h || /^[\d.]+$/.test(h) || h === "localhost" || !h.includes(".")) return null;
  return h.replace(/^(mail|webmail|post)\./, "");
}

export function WebmailLogin({ onLoggedIn }: { onLoggedIn?: () => void }) {
  const t = useT().webmail;
  const utils = wm.useUtils();
  const id = useId();
  const [domain, setDomain] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [caps, setCaps] = useState(false);
  // 2FA: na een juist wachtwoord vraagt de server een code (TOTP_REQUIRED).
  const [needTotp, setNeedTotp] = useState(false);
  const [code, setCode] = useState("");
  const login = wm.auth.login.useMutation({
    onSuccess: async (r) => {
      utils.auth.me.setData(undefined, r.me);
      onLoggedIn?.();
    },
    onError: (e) => {
      if (errorInfo(e).message === "TOTP_REQUIRED") setNeedTotp(true);
    },
  });
  useEffect(() => setDomain(domainFromHost(window.location.hostname)), []);

  const err = login.error ? errorInfo(login.error) : null;
  const errText = !err || err.message === "TOTP_REQUIRED"
    ? null
    : err.message === "INVALID_TOTP"
      ? t.login.totpInvalid
      : err.message === "INVALID_CREDENTIALS" || err.code === "UNAUTHORIZED"
      ? t.login.invalid
      : err.message === "MAILBOX_DISABLED"
        ? t.login.disabled
        : err.message === "TOO_MANY_ATTEMPTS" || err.code === "TOO_MANY_REQUESTS"
          ? t.login.tooMany
          : err.message === "MAIL_NOT_CONFIGURED"
            ? t.login.notConfigured
            : err.message === "MAIL_NOT_RUNNING"
              ? t.login.notRunning
              : t.login.failed;

  // Alleen een gebruikersnaam getypt? Vul het domein van deze server aan.
  const fullAddress = address.includes("@") || !domain ? address.trim() : address.trim() ? `${address.trim()}@${domain}` : "";
  const onKey = (e: KeyboardEvent) => setCaps(e.getModifierState?.("CapsLock") ?? false);

  return (
    <div className="relative grid min-h-dvh place-items-center overflow-hidden bg-background/30 p-4">
      <div className="absolute right-4 top-[max(1rem,env(safe-area-inset-top))] z-10 flex items-center gap-2">
        <WebmailThemeButton />
        <LocaleSwitcher />
      </div>
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-50 [background-image:radial-gradient(var(--border)_1px,transparent_1px)] [background-size:22px_22px] [mask-image:radial-gradient(ellipse_at_center,#000_15%,transparent_65%)]"
      />
      <main className="relative w-full max-w-[400px] animate-rise">
        <div className="mb-8 flex flex-col items-center gap-4 text-center">
          <div className="relative">
            <div aria-hidden className="absolute -inset-3 rounded-[28px] bg-primary/25 blur-2xl" />
            <div className="brand-gradient relative grid size-16 place-items-center rounded-[22px] text-white shadow-lg shadow-primary/30 ring-1 ring-white/20">
              <Mail className="size-8" strokeWidth={1.75} />
            </div>
          </div>
          <div className="space-y-1.5">
            <h1 className="text-2xl font-semibold tracking-tight">{t.login.title}</h1>
            <p className="text-sm text-muted-foreground" data-testid="webmail-login-domain">
              {domain ? (
                <>
                  {t.login.subtitle}{" "}
                  <span className="font-medium text-foreground">{domain}</span>
                </>
              ) : (
                t.login.subtitleGeneric
              )}
            </p>
          </div>
        </div>

        <form
          className="space-y-4 rounded-2xl border border-border bg-card/80 p-6 shadow-card backdrop-blur-xl"
          onSubmit={(e) => {
            e.preventDefault();
            if (!fullAddress || !password || login.isPending) return;
            if (needTotp && !/^\d{6}$/.test(code.trim())) return;
            login.mutate(needTotp ? { address: fullAddress, password, totp: code.trim() } : { address: fullAddress, password });
          }}
          aria-describedby={errText ? `${id}-err` : undefined}
        >
          <div className="space-y-1.5">
            <label htmlFor={`${id}-addr`} className="text-sm font-medium">
              {t.login.address}
            </label>
            <div className="group relative flex items-center rounded-xl border border-input bg-background/50 transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-4 focus-within:ring-ring/15">
              <Mail aria-hidden className="pointer-events-none ml-3 size-4 shrink-0 text-muted-foreground" />
              <input
                id={`${id}-addr`}
                name="username"
                type="text"
                inputMode="email"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
                required
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder={domain ? t.login.namePlaceholder(domain) : t.login.addressPlaceholder}
                aria-invalid={!!err && err.message === "INVALID_CREDENTIALS"}
                className="h-12 min-w-0 flex-1 bg-transparent px-3 text-[15px] outline-none placeholder:text-muted-foreground/70"
                data-testid="webmail-login-address"
              />
              {domain && address && !address.includes("@") && (
                <span aria-hidden className="mr-3 shrink-0 animate-fade text-[15px] text-muted-foreground">
                  @{domain}
                </span>
              )}
            </div>
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`${id}-pw`} className="text-sm font-medium">
              {t.login.password}
            </label>
            <div className="relative flex items-center rounded-xl border border-input bg-background/50 transition-[border-color,box-shadow] focus-within:border-ring focus-within:ring-4 focus-within:ring-ring/15">
              <Lock aria-hidden className="pointer-events-none ml-3 size-4 shrink-0 text-muted-foreground" />
              <input
                id={`${id}-pw`}
                name="password"
                type={show ? "text" : "password"}
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyUp={onKey}
                onKeyDown={onKey}
                className="h-12 min-w-0 flex-1 bg-transparent px-3 text-[15px] outline-none"
                data-testid="webmail-login-password"
              />
              <button
                type="button"
                onClick={() => setShow((s) => !s)}
                aria-label={show ? t.login.hidePassword : t.login.showPassword}
                aria-pressed={show}
                className="mr-1.5 grid size-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>
            {caps && <p className="text-xs text-warning">{t.login.capsLock}</p>}
          </div>
          {needTotp && (
            <div className="space-y-1.5 animate-fade">
              <label htmlFor={`${id}-totp`} className="text-sm font-medium">
                {t.login.totp}
              </label>
              <input
                id={`${id}-totp`}
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                className="h-12 w-full rounded-xl border border-input bg-background/50 px-3 text-center font-mono text-lg tracking-[0.4em] outline-none focus:border-ring focus:ring-4 focus:ring-ring/15"
                data-testid="webmail-login-totp"
              />
              <p className="text-xs text-muted-foreground">{t.login.totpHint}</p>
            </div>
          )}

          <div aria-live="polite">
            {errText && (
              <p id={`${id}-err`} role="alert" className="animate-fade rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="webmail-login-error">
                {errText}
              </p>
            )}
          </div>

          <button
            type="submit"
            disabled={login.isPending || !fullAddress || !password || (needTotp && code.length !== 6)}
            className={cn(
              "group relative flex h-12 w-full items-center justify-center gap-2 overflow-hidden rounded-xl bg-primary text-[15px] font-medium text-primary-foreground shadow-md shadow-primary/25 transition-[filter,transform,opacity] hover:brightness-110 active:scale-[0.99] disabled:opacity-60",
            )}
            data-testid="webmail-login-submit"
          >
            {login.isPending ? (
              <>
                <Spinner className="size-4" label={t.login.submitting} />
                {t.login.submitting}
              </>
            ) : (
              <>
                {t.login.submit}
                <ArrowRight className="size-4 transition-transform group-hover:translate-x-0.5" />
              </>
            )}
          </button>
        </form>
        <p className="mt-6 flex items-center justify-center gap-1.5 text-center text-xs text-muted-foreground">
          <Lock aria-hidden className="size-3" />
          {t.login.secure}
        </p>
      </main>
    </div>
  );
}
