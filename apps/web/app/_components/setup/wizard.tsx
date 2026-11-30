"use client";
/**
 * Installatiewizard (/setup): setup-code → admin-account (gebruikersnaam + wachtwoord + verplichte TOTP) → Discord
 * (optioneel) → functies → mail (alleen als die functie aan staat) → overzicht. De server bepaalt de staat
 * (setup.status); de wizard kiest daaruit de juiste stap.
 */
import type { FeatureFlags, SetupStatus } from "@panel/api";
import { LOGIN_PASSWORD_MIN } from "@panel/api/schemas";
import { ArrowLeft, ArrowRight, Check, KeyRound, LogIn, PartyPopper, ShieldCheck } from "lucide-react";
import QRCode from "qrcode";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { RecoveryCodesList } from "@/app/_components/account/recovery-codes";
import { BrandMark, ProductVersion } from "@/app/_components/branding";
import { CopyButton } from "@/app/_components/copy-button";
import { LocaleSwitcher } from "@/app/_components/locale-switcher";
import { SystemCheck } from "@/app/_components/mail/system-check";
import { ThemeToggle } from "@/app/_components/theme";
import { isTotpCode, TotpCodeInput } from "@/app/_components/totp-code-input";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { DiscordForm } from "./discord-form";
import { FeaturesForm } from "./features-form";
import { MailHostForm } from "./mail-host-form";

export type StepId = "code" | "admin" | "discord" | "features" | "mail" | "finish";

export function stepsFor(features: Pick<FeatureFlags, "mail">): StepId[] {
  return ["code", "admin", "discord", "features", ...(features.mail ? (["mail"] as const) : []), "finish"];
}

function Stepper({ steps, current }: { steps: StepId[]; current: StepId }) {
  const t = useT().setup;
  const idx = steps.indexOf(current);
  return (
    <nav aria-label={t.stepOf(idx + 1, steps.length)} className="w-full">
      <p className="mb-2 text-center text-xs font-medium text-muted-foreground sm:hidden">
        {t.stepOf(idx + 1, steps.length)} · {t.steps[current]}
      </p>
      <ol className="flex items-center gap-1.5 sm:gap-2" data-testid="setup-stepper">
        {steps.map((s, i) => {
          const done = i < idx;
          const active = i === idx;
          return (
            <li key={s} className={cn("flex items-center gap-1.5 sm:gap-2", i < steps.length - 1 && "flex-1")} aria-current={active ? "step" : undefined}>
              <span
                className={cn(
                  "grid size-7 shrink-0 place-items-center rounded-full border text-xs font-semibold transition-colors",
                  done && "border-primary bg-primary text-primary-foreground",
                  active && "border-primary bg-primary/15 text-primary ring-4 ring-primary/10",
                  !done && !active && "border-border bg-card text-muted-foreground",
                )}
              >
                {done ? <Check className="size-3.5" aria-hidden /> : i + 1}
              </span>
              <span className={cn("hidden whitespace-nowrap text-xs sm:block", active ? "font-medium text-foreground" : "text-muted-foreground")}>{t.steps[s]}</span>
              {i < steps.length - 1 && <span className={cn("h-px min-w-3 flex-1", done ? "bg-primary/60" : "bg-border")} aria-hidden />}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function StepCard({ icon, title, text, badge, children }: { icon?: ReactNode; title: string; text: string; badge?: string; children: ReactNode }) {
  return (
    <Card className="animate-rise bg-card/80 backdrop-blur-xl">
      <CardHeader>
        <div className="flex items-start gap-3">
          {icon && <span className="grid size-10 shrink-0 place-items-center rounded-full bg-primary/15 text-primary">{icon}</span>}
          <div className="min-w-0 space-y-1">
            <CardTitle className="flex flex-wrap items-center gap-2 text-lg">
              {title} {badge && <Badge variant="secondary">{badge}</Badge>}
            </CardTitle>
            <CardDescription>{text}</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

// ---------- stap 1: setup-code ----------

function CodeStep() {
  const t = useT().setup;
  const utils = trpc.useUtils();
  const [code, setCode] = useState("");
  const verify = trpc.setup.verifyCode.useMutation({ onSuccess: () => utils.setup.status.invalidate(), onError: () => setCode("") });
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (
    <StepCard icon={<KeyRound className="size-5" />} title={t.code.title} text={t.code.text}>
      <form
        className="space-y-4"
        data-testid="setup-code-step"
        onSubmit={(e) => {
          e.preventDefault();
          if (clean.length === 12) verify.mutate({ code: clean });
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="setup-code">{t.code.label}</Label>
          <Input
            id="setup-code"
            autoFocus
            autoComplete="one-time-code"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={16}
            placeholder="XXXX-XXXX-XXXX"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            aria-invalid={!!verify.error || undefined}
            className="h-12 text-center font-mono text-lg tracking-[0.2em] uppercase"
          />
          {verify.error && (
            <p className="text-sm text-destructive" data-testid="setup-code-error">
              {errorText(verify.error)}
            </p>
          )}
        </div>
        <details className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm">
          <summary className="cursor-pointer font-medium">{t.code.whereTitle}</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">
            {t.code.where.map((w) => (
              <li key={w} className="break-words">
                {w}
              </li>
            ))}
          </ul>
        </details>
        <Button type="submit" className="w-full" disabled={clean.length !== 12 || verify.isPending}>
          {verify.isPending && <Spinner />} {t.code.submit} <ArrowRight />
        </Button>
      </form>
    </StepCard>
  );
}

// ---------- stap 2: admin-account ----------

function QrImage({ url }: { url: string }) {
  const t = useT();
  const [qr, setQr] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(url, { margin: 1, width: 200, color: { dark: "#000000", light: "#ffffff" } })
      .then((u) => !cancelled && setQr(u))
      .catch(() => !cancelled && setQr(null));
    return () => {
      cancelled = true;
    };
  }, [url]);
  return (
    <div className="mx-auto size-[200px] overflow-hidden rounded-lg bg-white" data-testid="setup-qr">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {qr ? <img src={qr} alt={t.account.qrAlt} width={200} height={200} /> : <Skeleton className="size-full bg-zinc-200" />}
    </div>
  );
}

function AdminStep({ onDone }: { onDone: () => void }) {
  const all = useT().setup;
  const t = all.admin;
  const utils = trpc.useUtils();
  const [username, setUsername] = useState("");
  const [discordId, setDiscordId] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const totp = trpc.setup.adminTotp.useMutation();
  const create = trpc.setup.createAdmin.useMutation({
    onSuccess: (r) => setCodes(r.recoveryCodes),
    onError: () => setCode(""),
  });
  const u = username.trim().toLowerCase();
  const userOk = /^[a-z0-9][a-z0-9._-]{2,31}$/.test(u);
  const owner = discordId.trim();
  const ownerOk = /^\d{15,21}$/.test(owner);
  const pwOk = password.length >= LOGIN_PASSWORD_MIN;
  const same = password === repeat;

  if (codes) {
    return (
      <StepCard icon={<ShieldCheck className="size-5" />} title={t.recoveryTitle} text={t.recoveryText}>
        <RecoveryCodesList
          codes={codes}
          onDone={async () => {
            await utils.invalidate();
            onDone();
          }}
        />
      </StepCard>
    );
  }

  if (!totp.data) {
    return (
      <StepCard icon={<ShieldCheck className="size-5" />} title={t.title} text={t.text}>
        <form
          className="space-y-4"
          data-testid="setup-admin-step"
          onSubmit={(e) => {
            e.preventDefault();
            if (userOk && ownerOk && pwOk && same) totp.mutate();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="setup-username">{t.username}</Label>
            <Input id="setup-username" autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} aria-invalid={(!!u && !userOk) || undefined} />
            <p className="text-xs text-muted-foreground">{t.usernameHint}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="setup-owner">{t.owner}</Label>
            <Input id="setup-owner" inputMode="numeric" autoComplete="off" spellCheck={false} value={discordId} onChange={(e) => setDiscordId(e.target.value)} aria-invalid={(!!owner && !ownerOk) || undefined} data-testid="setup-owner" />
            <p className={cn("text-xs", owner && !ownerOk ? "text-destructive" : "text-muted-foreground")}>{owner && !ownerOk ? t.ownerInvalid : t.ownerHint}</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="setup-password">{t.password}</Label>
              <Input id="setup-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} aria-invalid={(!!password && !pwOk) || undefined} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="setup-repeat">{t.repeat}</Label>
              <Input id="setup-repeat" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-invalid={(!!repeat && !same) || undefined} />
            </div>
          </div>
          <p className={cn("text-xs", repeat && !same ? "text-destructive" : "text-muted-foreground")}>{repeat && !same ? t.mismatch : t.passwordHint(LOGIN_PASSWORD_MIN)}</p>
          {totp.error && <p className="text-sm text-destructive">{errorText(totp.error)}</p>}
          <Button type="submit" className="w-full" disabled={!userOk || !ownerOk || !pwOk || !same || totp.isPending} data-testid="setup-admin-continue">
            {totp.isPending && <Spinner />} {t.continue} <ArrowRight />
          </Button>
        </form>
      </StepCard>
    );
  }

  return (
    <StepCard icon={<ShieldCheck className="size-5" />} title={t.totpTitle} text={t.totpText}>
      <form
        className="grid gap-6 sm:grid-cols-[auto_1fr]"
        data-testid="setup-totp-step"
        onSubmit={(e) => {
          e.preventDefault();
          if (isTotpCode(code)) create.mutate({ username: u, password, code, ownerDiscordId: owner });
        }}
      >
        <QrImage url={totp.data.otpauthUrl} />
        <div className="min-w-0 space-y-4">
          <div className="space-y-1.5">
            <Label>{t.secret}</Label>
            <div className="flex items-center gap-1 rounded-md border border-border bg-muted/40 px-3 py-2">
              <code className="min-w-0 flex-1 break-all font-mono text-sm" data-testid="setup-totp-secret">
                {totp.data.secret.replace(/(.{4})/g, "$1 ").trim()}
              </code>
              <CopyButton value={totp.data.secret} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="setup-totp-code">{t.codeLabel}</Label>
            <TotpCodeInput id="setup-totp-code" value={code} onChange={setCode} autoFocus disabled={create.isPending} invalid={!!create.error} className="max-w-48" />
            {create.error && <p className="text-sm text-destructive">{errorText(create.error)}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="ghost" onClick={() => (totp.reset(), create.reset(), setCode(""))}>
              <ArrowLeft /> {all.back}
            </Button>
            <Button type="submit" disabled={!isTotpCode(code) || create.isPending} data-testid="setup-admin-create">
              {create.isPending && <Spinner />} {t.create}
            </Button>
          </div>
        </div>
      </form>
    </StepCard>
  );
}

function LoginRequired() {
  const t = useT().setup.admin;
  return (
    <StepCard icon={<LogIn className="size-5" />} title={t.loginTitle} text={t.loginText}>
      <Button asChild className="w-full" data-testid="setup-login">
        <a href="/login?redirectTo=%2Fsetup">
          <LogIn /> {t.loginButton}
        </a>
      </Button>
    </StepCard>
  );
}

// ---------- stap 6: overzicht ----------

function FinishStep({ status, onBack }: { status: SetupStatus; onBack: () => void }) {
  const t = useT().setup;
  const me = trpc.auth.me.useQuery();
  const env = trpc.admin.settings.panelEnv.useQuery(undefined, { enabled: status.features.mail });
  const complete = trpc.setup.complete.useMutation({ onSuccess: () => window.location.assign("/") });
  const on = (Object.keys(status.features) as Array<keyof FeatureFlags>).filter((k) => status.features[k]);
  const rows: Array<[string, ReactNode]> = [
    [t.finish.admin, me.data?.user.name ?? "…"],
    [t.finish.discord, status.discordConfigured ? <Badge variant="success">{t.finish.configured}</Badge> : <Badge variant="secondary">{t.finish.notConfigured}</Badge>],
    [t.finish.features, on.length ? on.map((k) => t.features.items[k].label).join(", ") : t.finish.none],
    [t.finish.mail, status.features.mail ? (env.data?.mailHostname ?? t.finish.none) : <Badge variant="secondary">{t.finish.off}</Badge>],
  ];
  return (
    <StepCard icon={<PartyPopper className="size-5" />} title={t.finish.title} text={t.finish.text}>
      <dl className="divide-y divide-border rounded-lg border border-border" data-testid="setup-summary">
        {rows.map(([k, v]) => (
          <div key={k} className="flex flex-col gap-1 px-3 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="font-medium sm:text-right">{v}</dd>
          </div>
        ))}
      </dl>
      {complete.error && <p className="mt-3 text-sm text-destructive">{errorText(complete.error)}</p>}
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button variant="ghost" onClick={onBack}>
          <ArrowLeft /> {t.back}
        </Button>
        <Button className="ml-auto" onClick={() => complete.mutate()} disabled={complete.isPending} data-testid="setup-complete">
          {complete.isPending && <Spinner />} {t.finish.done} <ArrowRight />
        </Button>
      </div>
    </StepCard>
  );
}

// ---------- wizard ----------

export function SetupWizard() {
  const t = useT().setup;
  useDocumentTitle(t.docTitle);
  const status = trpc.setup.status.useQuery(undefined, { retry: 1 });
  const me = trpc.auth.me.useQuery(undefined, { retry: false });
  const [step, setStep] = useState<StepId>("discord");
  const s = status.data;
  const fullAdmin = !!me.data && me.data.isAdmin && me.data.totpEnabled && me.data.totpVerified;
  const steps = useMemo(() => stepsFor(s?.features ?? { mail: false }), [s?.features]);
  // De server bepaalt de eerste twee stappen; daarna kiest de gebruiker.
  const current: StepId = !s ? "code" : s.state === "needs_admin" ? (s.codeVerified ? "admin" : "code") : steps.includes(step) ? step : "finish";
  const go = (dir: 1 | -1) => {
    const i = steps.indexOf(current) + dir;
    if (i >= 2 && i < steps.length) setStep(steps[i]!);
  };

  let body: ReactNode;
  if (!s || me.isPending) body = <Skeleton className="h-80 rounded-xl" />;
  else if (s.state === "complete")
    body = (
      <StepCard icon={<Check className="size-5" />} title={t.doneTitle} text={t.doneText}>
        <Button asChild>
          <a href="/">{t.toPanel}</a>
        </Button>
      </StepCard>
    );
  else if (current === "code") body = <CodeStep />;
  else if (current === "admin") body = <AdminStep onDone={() => setStep("discord")} />;
  else if (!fullAdmin) body = <LoginRequired />;
  else if (current === "discord")
    body = (
      <StepCard title={t.discord.title} text={t.discord.text} badge={t.optional}>
        <DiscordForm
          onSaved={() => go(1)}
          submitLabel={t.next}
          extraActions={
            <Button type="button" variant="ghost" className="sm:ml-auto" onClick={() => go(1)} data-testid="setup-skip">
              {t.skip}
            </Button>
          }
        />
      </StepCard>
    );
  else if (current === "features")
    body = (
      <StepCard title={t.features.title} text={t.features.text}>
        <FeaturesForm
          mode="wizard"
          submitLabel={t.next}
          onSaved={(f) => setStep(f.mail ? "mail" : "finish")}
          extraActions={
            <Button variant="ghost" onClick={() => go(-1)}>
              <ArrowLeft /> {t.back}
            </Button>
          }
        />
      </StepCard>
    );
  else if (current === "mail")
    body = (
      <div className="space-y-4">
        <StepCard title={t.mail.title} text={t.mail.text} badge={t.optional}>
          <MailHostForm />
          <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-border pt-4">
            <Button variant="ghost" onClick={() => go(-1)}>
              <ArrowLeft /> {t.back}
            </Button>
            <Button className="ml-auto" onClick={() => go(1)} data-testid="setup-mail-next">
              {t.next} <ArrowRight />
            </Button>
          </div>
        </StepCard>
        <MailCheck />
      </div>
    );
  else body = <FinishStep status={s} onBack={() => go(-1)} />;

  return (
    <div className="relative min-h-dvh overflow-x-hidden px-4 pb-[max(2rem,env(safe-area-inset-bottom))] pt-[max(1rem,env(safe-area-inset-top))]">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 -z-0 opacity-60 [background-image:linear-gradient(var(--border)_1px,transparent_1px),linear-gradient(90deg,var(--border)_1px,transparent_1px)] [background-size:44px_44px] [mask-image:radial-gradient(ellipse_at_top,#000_15%,transparent_65%)]"
      />
      <div className="relative z-10 flex items-center justify-end gap-2">
        <ThemeToggle />
        <LocaleSwitcher />
      </div>
      <main className="relative mx-auto mt-4 w-full max-w-2xl space-y-6 sm:mt-8" data-testid="setup-wizard">
        <div className="space-y-3 text-center">
          <BrandMark size="lg" stacked className="justify-center" />
          <h1 className="text-balance text-xl font-semibold tracking-tight sm:text-2xl">{t.title}</h1>
          <p className="mx-auto max-w-lg text-balance text-sm text-muted-foreground">{t.intro}</p>
          <ProductVersion className="justify-center" />
        </div>
        {s && s.state !== "complete" && <Stepper steps={steps} current={current} />}
        {status.error && !s ? <p className="text-center text-sm text-destructive">{errorText(status.error)}</p> : body}
      </main>
    </div>
  );
}

/** Systeemcheck na het opslaan van de mail-hostnaam (bestaande mailcomponent). */
function MailCheck() {
  const env = trpc.admin.settings.panelEnv.useQuery();
  const host = env.data?.mailHostname ?? null;
  if (!host) return null;
  return <SystemCheck host={host} configured />;
}
