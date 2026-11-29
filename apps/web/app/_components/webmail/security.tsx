"use client";
/**
 * Webmail > Instellingen > Beveiliging: tweestapsverificatie (TOTP), hoofdwachtwoord alleen voor de webmail en
 * app-wachtwoorden voor mailprogramma's (`account.security`, `totp*`, `setWebmailOnly`, `*AppPassword`).
 */
import QRCode from "qrcode";
import { Check, Copy, KeyRound, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Switch } from "@/app/_components/mail/primitives";
import { errorInfo } from "@/app/_lib/errors";
import { intlLocale, useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { wm } from "./trpc";

const input = "h-10 w-full rounded-lg border border-input bg-background/50 px-3 text-sm outline-none focus:border-ring focus:ring-4 focus:ring-ring/10 aria-invalid:border-destructive";
const primary = "h-10 shrink-0 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:brightness-110 disabled:opacity-50";
const outline = "h-9 shrink-0 rounded-lg border border-border px-3 text-sm hover:bg-accent disabled:opacity-50";

function useErr(e: unknown) {
  const t = useT().webmail.security;
  if (!e) return null;
  const m = errorInfo(e).message;
  return m === "INVALID_PASSWORD" ? t.wrongPassword : m === "INVALID_TOTP" ? t.wrongCode : m === "MAIL_APP_PASSWORD_LIMIT" ? t.appLimit : m === "TOO_MANY_ATTEMPTS" ? t.tooMany : t.failed;
}

function TotpSection({ enabled }: { enabled: boolean }) {
  const t = useT().webmail.security;
  const id = useId();
  const utils = wm.useUtils();
  const [pw, setPw] = useState("");
  const [code, setCode] = useState("");
  const [qr, setQr] = useState<string | null>(null);
  const setup = wm.account.totpSetup.useMutation({ onSuccess: () => setPw("") });
  const onDone = (v: Awaited<ReturnType<typeof utils.account.security.fetch>>) => {
    utils.account.security.setData(undefined, v);
    setup.reset();
    setCode("");
    setPw("");
  };
  const enable = wm.account.totpEnable.useMutation({ onSuccess: onDone });
  const disable = wm.account.totpDisable.useMutation({ onSuccess: onDone });
  useEffect(() => {
    if (!setup.data) return setQr(null);
    let live = true;
    QRCode.toDataURL(setup.data.otpauthUrl, { margin: 1, width: 180, color: { dark: "#000000", light: "#ffffff" } })
      .then((u) => live && setQr(u))
      .catch(() => live && setQr(null));
    return () => {
      live = false;
    };
  }, [setup.data]);
  const err = useErr(setup.error ?? enable.error ?? disable.error);
  return (
    <section className="space-y-3" data-testid="webmail-totp">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <ShieldCheck className="size-4" /> {t.totpTitle}
        {enabled && <span className="rounded-full bg-success/15 px-2 py-0.5 text-xs font-medium text-success">{t.on}</span>}
      </h3>
      <p className="text-sm text-muted-foreground">{t.totpHint}</p>
      {!enabled && !setup.data && (
        <form className="flex gap-2" onSubmit={(e) => (e.preventDefault(), pw && setup.mutate({ currentPassword: pw }))}>
          <input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={t.currentPassword} aria-label={t.currentPassword} className={input} data-testid="webmail-totp-password" />
          <button type="submit" disabled={!pw || setup.isPending} className={primary} data-testid="webmail-totp-setup">
            {t.setUp}
          </button>
        </form>
      )}
      {!enabled && setup.data && (
        <form className="space-y-3" onSubmit={(e) => (e.preventDefault(), /^\d{6}$/.test(code) && enable.mutate({ code }))}>
          <p className="text-sm">{t.scan}</p>
          <div className="flex flex-wrap items-center gap-4">
            {qr && <img src={qr} alt={t.qrAlt} width={180} height={180} className="rounded-lg bg-white p-1" />}
            <code className="break-all font-mono text-xs" data-testid="webmail-totp-secret">
              {setup.data.secret}
            </code>
          </div>
          <label htmlFor={`${id}-code`} className="block text-sm font-medium">
            {t.code}
          </label>
          <div className="flex gap-2">
            <input id={`${id}-code`} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} className={cn(input, "max-w-40 font-mono tracking-[0.3em]")} data-testid="webmail-totp-code" />
            <button type="submit" disabled={code.length !== 6 || enable.isPending} className={primary} data-testid="webmail-totp-enable">
              {t.enable}
            </button>
          </div>
        </form>
      )}
      {enabled && (
        <form className="flex flex-wrap gap-2" onSubmit={(e) => (e.preventDefault(), pw && code.length === 6 && disable.mutate({ currentPassword: pw, code }))}>
          <input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={t.currentPassword} aria-label={t.currentPassword} className={cn(input, "max-w-56")} />
          <input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder={t.code} aria-label={t.code} className={cn(input, "max-w-32 font-mono")} />
          <button type="submit" disabled={!pw || code.length !== 6 || disable.isPending} className={outline} data-testid="webmail-totp-disable">
            {t.disable}
          </button>
        </form>
      )}
      {err && (
        <p role="alert" className="text-sm text-destructive">
          {err}
        </p>
      )}
    </section>
  );
}

function WebmailOnlySection({ enabled }: { enabled: boolean }) {
  const t = useT().webmail.security;
  const utils = wm.useUtils();
  const [want, setWant] = useState<boolean | null>(null);
  const [pw, setPw] = useState("");
  const set = wm.account.setWebmailOnly.useMutation({
    onSuccess: (v) => {
      utils.account.security.setData(undefined, v);
      setWant(null);
      setPw("");
    },
  });
  const err = useErr(set.error);
  return (
    <section className="space-y-2" data-testid="webmail-only">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-semibold">{t.webmailOnly}</div>
          <p className="text-sm text-muted-foreground">{t.webmailOnlyHint}</p>
        </div>
        <Switch checked={want ?? enabled} onCheckedChange={(v) => setWant(v === enabled ? null : v)} label={t.webmailOnly} data-testid="webmail-only-switch" />
      </div>
      {want !== null && (
        <form className="flex gap-2" onSubmit={(e) => (e.preventDefault(), pw && set.mutate({ enabled: want, currentPassword: pw }))}>
          <input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={t.currentPassword} aria-label={t.currentPassword} className={input} autoFocus data-testid="webmail-only-password" />
          <button type="submit" disabled={!pw || set.isPending} className={primary} data-testid="webmail-only-confirm">
            {t.confirm}
          </button>
        </form>
      )}
      {err && (
        <p role="alert" className="text-sm text-destructive">
          {err}
        </p>
      )}
    </section>
  );
}

function AppPasswordsSection({ list }: { list: Array<{ id: number; name: string; createdAt: Date; lastUsedAt: Date | null; lastUsedIp: string | null }> }) {
  const t = useT().webmail.security;
  const utils = wm.useUtils();
  const [name, setName] = useState("");
  const [pw, setPw] = useState("");
  const [copied, setCopied] = useState(false);
  const create = wm.account.createAppPassword.useMutation({
    onSuccess: () => {
      setName("");
      setPw("");
      void utils.account.security.invalidate();
    },
  });
  const revoke = wm.account.revokeAppPassword.useMutation({ onSuccess: () => void utils.account.security.invalidate() });
  const err = useErr(create.error ?? revoke.error);
  const fmt = (d: Date) => new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" }).format(d);
  return (
    <section className="space-y-3" data-testid="webmail-app-passwords">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <KeyRound className="size-4" /> {t.appsTitle}
      </h3>
      <p className="text-sm text-muted-foreground">{t.appsHint}</p>
      {create.data && (
        <div role="status" className="space-y-2 rounded-xl border border-success/40 bg-success/5 p-3" data-testid="webmail-app-created">
          <p className="text-sm text-success">{t.appCreated(create.data.appPassword.name)}</p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 font-mono text-base tracking-wide">{create.data.password}</code>
            <button
              type="button"
              className={outline}
              onClick={() => {
                void navigator.clipboard?.writeText(create.data!.password).then(() => setCopied(true));
              }}
              aria-label={t.copy}
            >
              {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
            </button>
          </div>
        </div>
      )}
      {list.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-sm text-muted-foreground">{t.appsEmpty}</p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
          {list.map((a) => (
            <li key={a.id} className="flex items-center gap-3 px-4 py-2.5 text-sm" data-testid="webmail-app-entry">
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{a.name}</div>
                <div className="text-xs text-muted-foreground">{a.lastUsedAt ? t.lastUsed(fmt(a.lastUsedAt), a.lastUsedIp) : t.neverUsed}</div>
              </div>
              <button type="button" onClick={() => revoke.mutate({ id: a.id })} aria-label={t.revoke(a.name)} className="grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive">
                <Trash2 className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form className="flex flex-wrap gap-2" onSubmit={(e) => (e.preventDefault(), name.trim() && pw && (setCopied(false), create.mutate({ name: name.trim(), currentPassword: pw })))}>
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={t.appName} aria-label={t.appName} className={cn(input, "min-w-0 flex-1")} data-testid="webmail-app-name" />
        <input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={t.currentPassword} aria-label={t.currentPassword} className={cn(input, "min-w-0 flex-1")} data-testid="webmail-app-password" />
        <button type="submit" disabled={!name.trim() || !pw || create.isPending} className={primary} data-testid="webmail-app-create">
          {t.create}
        </button>
      </form>
      {err && (
        <p role="alert" className="text-sm text-destructive">
          {err}
        </p>
      )}
    </section>
  );
}

export function AccountSecurity() {
  const q = wm.account.security.useQuery();
  if (!q.data) return null;
  return (
    <div className="mt-8 max-w-xl space-y-8 border-t border-border pt-6">
      <TotpSection enabled={q.data.totpEnabled} />
      <WebmailOnlySection enabled={q.data.webmailOnly} />
      <AppPasswordsSection list={q.data.appPasswords} />
    </div>
  );
}
