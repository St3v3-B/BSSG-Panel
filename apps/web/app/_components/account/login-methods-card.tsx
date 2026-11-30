"use client";
/**
 * Account › Inlogmethoden: Discord (koppelen/ontkoppelen), gebruikersnaam + wachtwoord en passkeys in één overzicht.
 * Het beheer van wachtwoord en passkeys zelf staat in hun eigen kaarten eronder; deze kaart verwijst daarheen.
 * Koppelen gaat via Discord (account.discordLinkUrl) en komt terug op /account?discordLink=<uitslag>.
 */
import { CircleAlert, CircleCheck, Fingerprint, KeyRound, Link2, MessageCircle, Unlink, UserRound } from "lucide-react";
import { useState, type ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { isTotpCode, TotpCodeInput } from "@/app/_components/totp-code-input";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { browserNav } from "@/app/_lib/navigate";

export function LoginMethodsCard({
  totpEnabled,
  result,
  startLink = false,
  onManagePassword,
}: {
  totpEnabled: boolean;
  /** Uitslag van de Discord-callback (`?discordLink=`). */
  result?: string | null;
  /** Meteen het koppelformulier openen (vanuit de vraag na het inloggen). */
  startLink?: boolean;
  /** Naar de kaart van de backup-login (en zo nodig het formulier openen). */
  onManagePassword: (create: boolean) => void;
}) {
  const t = useT();
  const c = t.loginLinks.card;
  const methods = trpc.account.loginMethods.useQuery();
  const [mode, setMode] = useState<null | "link" | "unlink">(startLink ? "link" : null);
  const [unlinked, setUnlinked] = useState(false);
  const m = methods.data;
  const res = result ? (t.loginLinks.result[result] ?? t.loginLinks.result.LINK_STATE!) : null;

  return (
    <Card data-testid="login-methods-card" id="login-methods" className="scroll-mt-20">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="size-5 text-muted-foreground" />
          {c.title}
        </CardTitle>
        <CardDescription>{c.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {res && (
          <Alert variant={result === "linked" ? undefined : "warning"} className={result === "linked" ? "border-success/40 bg-success/10 text-success" : undefined} data-testid="discord-link-result" role="status">
            {result === "linked" ? <CircleCheck /> : <CircleAlert />}
            <div>
              <AlertTitle>{res.title}</AlertTitle>
              <AlertDescription>{res.text}</AlertDescription>
            </div>
          </Alert>
        )}
        {unlinked && (
          <Alert role="status" data-testid="discord-unlinked">
            <Unlink />
            <div>
              <AlertTitle>{c.unlinkedTitle}</AlertTitle>
            </div>
          </Alert>
        )}
        {methods.error ? (
          <QueryError error={methods.error} />
        ) : !m ? (
          <Skeleton className="h-32 rounded-lg" />
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            <MethodRow
              icon={<MessageCircle className="size-5" />}
              title={c.discord}
              testId="method-discord"
              on={m.discord.linked}
              status={m.discord.linked && m.discord.discordId ? c.discordLinked(m.discord.discordId) : m.discord.available ? c.discordNotLinked : c.discordOff}
              action={
                m.discord.linked ? (
                  mode !== "unlink" && (
                    <Button variant="outline" size="sm" className="text-destructive" disabled={!!m.discord.unlinkBlockedBy} onClick={() => (setMode("unlink"), setUnlinked(false))} data-testid="discord-unlink-open">
                      <Unlink /> {c.unlink}
                    </Button>
                  )
                ) : (
                  m.discord.available &&
                  mode !== "link" && (
                    <Button size="sm" onClick={() => setMode("link")} data-testid="discord-link-open">
                      <Link2 /> {c.link}
                    </Button>
                  )
                )
              }
            >
              {m.discord.linked && m.discord.unlinkBlockedBy && (
                <p className="text-xs text-muted-foreground" data-testid="discord-unlink-blocked">
                  {c.blocked[m.discord.unlinkBlockedBy]}
                </p>
              )}
              {mode === "link" && !m.discord.linked && m.discord.available && <LinkDiscord totpEnabled={totpEnabled} onCancel={() => setMode(null)} />}
              {mode === "unlink" && m.discord.linked && (
                <UnlinkDiscord
                  onCancel={() => setMode(null)}
                  onDone={() => {
                    setMode(null);
                    setUnlinked(true);
                  }}
                />
              )}
            </MethodRow>
            <MethodRow
              icon={<UserRound className="size-5" />}
              title={c.password}
              testId="method-password"
              on={m.password.enabled}
              status={m.password.enabled && m.password.username ? c.passwordOn(m.password.username) : c.passwordOff}
              action={
                <Button variant={m.password.enabled ? "outline" : "default"} size="sm" onClick={() => onManagePassword(!m.password.enabled)} data-testid="password-manage">
                  {m.password.enabled ? c.passwordManage : c.passwordCreate}
                </Button>
              }
            />
            <MethodRow
              icon={<Fingerprint className="size-5" />}
              title={c.passkeys}
              testId="method-passkeys"
              on={m.passkeys > 0}
              status={c.passkeyCount(m.passkeys)}
              action={
                <Button variant="outline" size="sm" asChild>
                  <a href="#passkeys">{c.passkeysManage}</a>
                </Button>
              }
            />
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function MethodRow({ icon, title, status, on, action, testId, children }: { icon: ReactNode; title: string; status: string; on: boolean; action?: ReactNode; testId: string; children?: ReactNode }) {
  const t = useT();
  return (
    <li className="space-y-3 p-4" data-testid={testId}>
      <div className="flex flex-wrap items-center gap-3">
        <span className={on ? "text-success" : "text-muted-foreground"} aria-hidden>
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 font-medium">
            {title}
            <Badge variant={on ? "success" : "secondary"}>{on ? t.loginLinks.card.linked : t.loginLinks.card.notLinked}</Badge>
          </div>
          <p className="break-words text-sm text-muted-foreground">{status}</p>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {children}
    </li>
  );
}

function LinkDiscord({ totpEnabled, onCancel }: { totpEnabled: boolean; onCancel: () => void }) {
  const t = useT();
  const c = t.loginLinks.card;
  const [code, setCode] = useState("");
  const start = trpc.account.discordLinkUrl.useMutation({
    onSuccess: (r) => browserNav.assign(r.url),
    onError: () => setCode(""),
  });
  const codeOk = !totpEnabled || isTotpCode(code);
  return (
    <form
      className="space-y-3"
      data-testid="discord-link-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (codeOk) start.mutate(totpEnabled ? { code } : {});
      }}
    >
      <p className="text-sm text-muted-foreground">{c.linkText}</p>
      {totpEnabled && (
        <div className="space-y-2">
          <Label htmlFor="discord-link-code">{c.linkCode}</Label>
          <TotpCodeInput id="discord-link-code" value={code} onChange={setCode} disabled={start.isPending} invalid={!!start.error} className="max-w-48" />
        </div>
      )}
      {start.error && (
        <p className="text-sm text-destructive" role="alert">
          {errorText(start.error)}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={start.isPending || start.isSuccess || !codeOk} data-testid="discord-link-go">
          {(start.isPending || start.isSuccess) && <Spinner />} {c.linkGo}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          {c.cancel}
        </Button>
      </div>
    </form>
  );
}

function UnlinkDiscord({ onCancel, onDone }: { onCancel: () => void; onDone: () => void }) {
  const t = useT();
  const c = t.loginLinks.card;
  const utils = trpc.useUtils();
  const unlink = trpc.account.unlinkDiscord.useMutation({
    onSuccess: async (r) => {
      utils.account.loginMethods.setData(undefined, r);
      await Promise.all([utils.account.get.invalidate(), utils.auth.me.invalidate()]);
      onDone();
    },
  });
  return (
    <div className="space-y-3" data-testid="discord-unlink">
      <Alert variant="warning">
        <CircleAlert />
        <div>
          <AlertTitle>{c.unlinkSure}</AlertTitle>
          <AlertDescription>{c.unlinkSureText}</AlertDescription>
        </div>
      </Alert>
      {unlink.error && (
        <p className="text-sm text-destructive" role="alert">
          {errorText(unlink.error)}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="destructive" disabled={unlink.isPending} onClick={() => unlink.mutate()} data-testid="discord-unlink-confirm">
          {unlink.isPending && <Spinner />} {c.unlink}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          {c.cancel}
        </Button>
      </div>
    </div>
  );
}
