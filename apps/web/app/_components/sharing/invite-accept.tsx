"use client";
/**
 * Uitnodiging voor een server of DNS-zone accepteren (/invite/r/<token>): ingelogd met één klik, anders inloggen (en
 * terugkomen) of een nieuw account maken met gebruikersnaam en wachtwoord. Elk ongeldig token geeft dezelfde melding.
 */
import { CircleAlert, Globe, LogIn, Server, UserPlus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { ResourceInviteInfo } from "@panel/api";
import { InviteToken, LOGIN_PASSWORD_MIN, LoginUsername } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { permissionLabel } from "@/app/_components/permission-picker";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Separator } from "@/app/_components/ui/separator";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { displayName } from "@/app/_components/user-avatar";
import { errorInfo, errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

const q = { retry: false, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

export function ResourceInviteAccept({ token }: { token: string }) {
  const t = useT().sharing.accept;
  const wellFormed = InviteToken.safeParse(token).success;
  const info = trpc.invites.info.useQuery({ token }, { ...q, enabled: wellFormed });
  const me = trpc.auth.me.useQuery(undefined, q);
  const invalid = !wellFormed || (info.error && errorInfo(info.error).message === "INVALID_INVITE");
  if (invalid) {
    return (
      <Card data-testid="rinvite-invalid">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <CircleAlert className="size-5 text-destructive" aria-hidden /> {t.invalidTitle}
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
  if (info.error)
    return (
      <Alert variant="destructive">
        <CircleAlert />
        <AlertDescription>{errorText(info.error)}</AlertDescription>
      </Alert>
    );
  if (!info.data || me.isLoading) return <Skeleton className="h-72 rounded-xl" />;
  const inv = info.data;
  // Een sessie die nog op TOTP of een wachtwoordwijziging wacht, telt als "nog inloggen".
  const signedIn = me.data && me.data.totpVerified !== false && !me.data.passwordChangeRequired ? me.data : null;
  return (
    <Card data-testid="rinvite">
      <CardHeader>
        <span className="mb-2 grid size-10 place-items-center rounded-full bg-primary/15 text-primary" aria-hidden>
          {inv.kind === "dns_zone" ? <Globe className="size-5" /> : <Server className="size-5" />}
        </span>
        <CardTitle className="text-lg">{t.title}</CardTitle>
        <CardDescription>{t.intro(inv.invitedBy, inv.kind === "dns_zone" ? t.zone(inv.resourceName) : t.server(inv.resourceName, inv.serverType))}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <Grant inv={inv} />
        <p className="text-xs text-muted-foreground">
          {t.sentTo(inv.email)} · {t.expires(inv.expiresAt)}
        </p>
        <Separator />
        {signedIn ? <AcceptSignedIn token={token} name={displayName(signedIn.user)} /> : <AcceptAnonymous token={token} />}
      </CardContent>
    </Card>
  );
}

function Grant({ inv }: { inv: ResourceInviteInfo }) {
  const s = useT().sharing;
  if (inv.kind === "dns_zone" && inv.dnsRole)
    return (
      <div className="space-y-1">
        <div className="text-sm font-medium">{s.accept.role}</div>
        <div className="text-sm">
          <Badge variant="secondary">{s.roles[inv.dnsRole].label}</Badge> <span className="text-muted-foreground">{s.roles[inv.dnsRole].text}</span>
        </div>
      </div>
    );
  return (
    <div className="space-y-1.5">
      <div className="text-sm font-medium">{s.accept.rights}</div>
      <div className="flex flex-wrap gap-1.5" data-testid="rinvite-rights">
        {inv.permissions.length === 0 ? (
          <span className="text-sm text-muted-foreground">{s.accept.noRights}</span>
        ) : (
          inv.permissions.map((p) => (
            <Badge key={p} variant="secondary">
              {permissionLabel(p).label}
            </Badge>
          ))
        )}
      </div>
    </div>
  );
}

function AcceptSignedIn({ token, name }: { token: string; name: string }) {
  const t = useT().sharing.accept;
  const accept = trpc.invites.accept.useMutation({ onSuccess: (r) => window.location.assign(r.href) });
  return (
    <div className="space-y-3">
      <p className="text-sm">{t.signedInAs(name)}</p>
      {accept.error && (
        <p className="text-sm text-destructive" role="alert">
          {errorText(accept.error)}
        </p>
      )}
      <Button className="w-full" disabled={accept.isPending} onClick={() => accept.mutate({ token })} data-testid="rinvite-accept">
        {accept.isPending && <Spinner />} {t.acceptAs}
      </Button>
    </div>
  );
}

function AcceptAnonymous({ token }: { token: string }) {
  const t = useT().sharing.accept;
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const acceptNew = trpc.invites.acceptNew.useMutation({ onSuccess: (r) => window.location.assign(r.href) });
  const nameOk = LoginUsername.safeParse(username).success;
  const long = password.length >= LOGIN_PASSWORD_MIN;
  const same = password === repeat;
  const ready = nameOk && long && same;
  const back = `/invite/r/${token}`;
  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <p className="text-sm font-medium">{t.haveAccount}</p>
        <Button asChild variant="outline" className="w-full">
          <Link href={`/login?redirectTo=${encodeURIComponent(back)}`} data-testid="rinvite-login">
            <LogIn aria-hidden /> {t.signIn}
          </Link>
        </Button>
      </div>
      <form
        className="space-y-4"
        aria-labelledby="rinvite-new-title"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) acceptNew.mutate({ token, username: username.trim().toLowerCase(), password });
        }}
      >
        <div>
          <p id="rinvite-new-title" className="text-sm font-medium">
            {t.newAccount}
          </p>
          <p className="text-xs text-muted-foreground">{t.newAccountText}</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="rinvite-username">{t.username}</Label>
          <Input id="rinvite-username" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} aria-invalid={(!!username && !nameOk) || undefined} aria-describedby="rinvite-username-hint" disabled={acceptNew.isPending} />
          <p id="rinvite-username-hint" className="text-xs text-muted-foreground">
            {t.usernameHint}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="rinvite-password">{t.password}</Label>
          <Input id="rinvite-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} aria-invalid={(!!password && !long) || undefined} aria-describedby="rinvite-pw-hint" disabled={acceptNew.isPending} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="rinvite-repeat">{t.passwordRepeat}</Label>
          <Input id="rinvite-repeat" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-invalid={(!!repeat && !same) || undefined} aria-describedby="rinvite-pw-hint" disabled={acceptNew.isPending} />
        </div>
        <p id="rinvite-pw-hint" className={repeat && !same ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
          {repeat && !same ? t.mismatch : t.passwordHint(LOGIN_PASSWORD_MIN)}
        </p>
        {acceptNew.error && (
          <p className="text-sm text-destructive" role="alert" data-testid="rinvite-error">
            {errorText(acceptNew.error)}
          </p>
        )}
        <Button type="submit" className="w-full" disabled={!ready || acceptNew.isPending} data-testid="rinvite-create">
          {acceptNew.isPending ? <Spinner /> : <UserPlus aria-hidden />} {t.create}
        </Button>
      </form>
    </div>
  );
}
