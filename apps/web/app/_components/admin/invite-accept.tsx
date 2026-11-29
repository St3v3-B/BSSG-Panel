"use client";
import { ArrowLeft, ArrowRight, CircleAlert, ShieldCheck, UserRound } from "lucide-react";
import Link from "next/link";
import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { InviteToken, LOGIN_PASSWORD_MIN } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { RecoveryCodesList } from "@/app/_components/account/recovery-codes";
import { CopyButton } from "@/app/_components/copy-button";
import { isTotpCode, TotpCodeInput } from "@/app/_components/totp-code-input";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorInfo, errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

function QrImage({ url, alt }: { url: string; alt: string }) {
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
    <div className="mx-auto size-[200px] overflow-hidden rounded-lg bg-white" data-testid="invite-qr">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {qr ? <img src={qr} alt={alt} width={200} height={200} /> : <Skeleton className="size-full bg-zinc-200" />}
    </div>
  );
}

/** Geen sessie nodig; elk ongeldig token geeft dezelfde melding (de server lekt niet waarom). */
export function InviteAccept({ token }: { token: string }) {
  const t = useT().accounts.invite;
  const wellFormed = InviteToken.safeParse(token).success;
  const info = trpc.auth.inviteInfo.useQuery({ token }, { enabled: wellFormed, retry: false, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false });
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [step, setStep] = useState<"password" | "totp">("password");
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const totpSetup = trpc.auth.inviteTotpSetup.useMutation();
  const accept = trpc.auth.acceptInvite.useMutation({
    onSuccess: (r) => {
      if (r.recoveryCodes) setCodes(r.recoveryCodes);
      else window.location.assign("/");
    },
    onError: () => setCode(""),
  });

  const invalid = !wellFormed || (info.error && errorInfo(info.error).message === "INVALID_INVITE");
  if (invalid) {
    return (
      <Card data-testid="invite-invalid">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <CircleAlert className="size-5 text-destructive" /> {t.invalidTitle}
          </CardTitle>
          <CardDescription>{t.invalidText}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild variant="outline" className="w-full">
            <Link href="/login">{t.toLogin}</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }
  if (info.error) {
    return (
      <Alert variant="destructive" data-testid="invite-error">
        <CircleAlert />
        <AlertDescription>{errorText(info.error)}</AlertDescription>
      </Alert>
    );
  }
  if (!info.data) return <Skeleton className="h-72 rounded-xl" />;
  const inv = info.data;

  if (codes) {
    return (
      <Card data-testid="invite-recovery">
        <CardHeader>
          <CardTitle className="text-base">{t.recoveryTitle}</CardTitle>
          <CardDescription>{t.recoveryText}</CardDescription>
        </CardHeader>
        <CardContent>
          <RecoveryCodesList codes={codes} onDone={() => window.location.assign("/")} />
        </CardContent>
      </Card>
    );
  }

  const long = password.length >= LOGIN_PASSWORD_MIN;
  const same = password === repeat;
  const pwOk = long && same;
  const needsCode = inv.totp !== "none";
  const submitPassword = () => {
    if (!pwOk) return;
    if (!needsCode) return accept.mutate({ token, password });
    if (inv.totp === "setup" && !totpSetup.data) totpSetup.mutate({ token });
    setStep("totp");
  };

  if (step === "totp" && needsCode) {
    return (
      <Card data-testid="invite-totp-step">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <ShieldCheck className="size-5 text-primary" /> {t.totpTitle}
          </CardTitle>
          <CardDescription>{inv.totp === "setup" ? t.totpText : t.verifyText}</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (isTotpCode(code)) accept.mutate({ token, password, code });
            }}
          >
            {inv.totp === "setup" &&
              (totpSetup.error ? (
                <p className="text-sm text-destructive" role="alert">{errorText(totpSetup.error)}</p>
              ) : !totpSetup.data ? (
                <Skeleton className="mx-auto size-[200px] rounded-lg" />
              ) : (
                <>
                  <QrImage url={totpSetup.data.otpauthUrl} alt={t.qrAlt} />
                  <div className="space-y-1.5">
                    <Label>{t.secret}</Label>
                    <div className="flex items-center gap-1 rounded-md border border-border bg-muted/40 px-3 py-2">
                      <code className="min-w-0 flex-1 break-all font-mono text-sm" data-testid="invite-totp-secret">
                        {totpSetup.data.secret.replace(/(.{4})/g, "$1 ").trim()}
                      </code>
                      <CopyButton value={totpSetup.data.secret} />
                    </div>
                  </div>
                </>
              ))}
            <div className="space-y-1.5">
              <Label htmlFor="invite-code">{t.code}</Label>
              <TotpCodeInput id="invite-code" value={code} onChange={setCode} autoFocus disabled={accept.isPending} invalid={!!accept.error} className="max-w-48" />
            </div>
            {accept.error && (
              <p className="text-sm text-destructive" role="alert" data-testid="invite-accept-error">
                {errorText(accept.error)}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="ghost" onClick={() => (setStep("password"), accept.reset(), setCode(""))}>
                <ArrowLeft /> {t.back}
              </Button>
              <Button type="submit" className="flex-1" disabled={!isTotpCode(code) || accept.isPending || (inv.totp === "setup" && !totpSetup.data)} data-testid="invite-accept">
                {accept.isPending && <Spinner />} {t.accept}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card data-testid="invite-password-step">
      <CardHeader>
        <span className="mb-2 grid size-10 place-items-center rounded-full bg-primary/15 text-primary">
          <UserRound className="size-5" />
        </span>
        <CardTitle className="text-lg">{t.welcome(inv.displayName ?? inv.username)}</CardTitle>
        <CardDescription>{inv.isAdmin ? t.adminText : t.text}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            submitPassword();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="invite-username">{t.username}</Label>
            <Input id="invite-username" autoComplete="username" readOnly value={inv.username} className="font-mono" data-testid="invite-username" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-password">{t.password}</Label>
            <Input id="invite-password" type="password" autoComplete="new-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} aria-invalid={(!!password && !long) || undefined} aria-describedby="invite-hint" disabled={accept.isPending} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="invite-repeat">{t.repeat}</Label>
            <Input id="invite-repeat" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-invalid={(!!repeat && !same) || undefined} aria-describedby="invite-hint" disabled={accept.isPending} />
          </div>
          <p id="invite-hint" className={repeat && !same ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
            {repeat && !same ? t.mismatch : t.hint(LOGIN_PASSWORD_MIN)}
          </p>
          {accept.error && (
            <p className="text-sm text-destructive" role="alert" data-testid="invite-accept-error">
              {errorText(accept.error)}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={!pwOk || accept.isPending} data-testid="invite-next">
            {accept.isPending && <Spinner />} {needsCode ? t.next : t.accept} {needsCode && <ArrowRight />}
          </Button>
          <p className="text-center text-xs text-muted-foreground">{t.expires(inv.expiresAt)}</p>
        </form>
      </CardContent>
    </Card>
  );
}
