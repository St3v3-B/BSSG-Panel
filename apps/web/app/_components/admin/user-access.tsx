"use client";
import { Clock, KeyRound, Link2, XCircle } from "lucide-react";
import { useState } from "react";
import type { AdminUser, InviteLink, TemporaryPassword } from "@panel/api";
import { LoginUsername } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { AccessSecret } from "@/app/_components/admin/new-user";
import { AdminError } from "@/app/_components/admin/nodes";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Spinner } from "@/app/_components/ui/spinner";
import { useT } from "@/app/_lib/i18n";

/** Beheer › Gebruiker: opnieuw uitnodigen, tijdelijk wachtwoord of uitnodiging intrekken. */
export function UserAccessSection({ user }: { user: AdminUser }) {
  const t = useT().accounts.detail;
  const c = useT().common;
  const utils = trpc.useUtils();
  const [username, setUsername] = useState("");
  const [sendEmail, setSendEmail] = useState(false);
  const [confirmTemp, setConfirmTemp] = useState(false);
  const [shown, setShown] = useState<{ invite: InviteLink | null; temporaryPassword: TemporaryPassword | null } | null>(null);
  const refresh = () => {
    void utils.admin.users.get.invalidate({ id: user.id });
    void utils.admin.users.list.invalidate();
    void utils.admin.users.getPasswordLogin.invalidate({ id: user.id });
    void utils.admin.activity.search.invalidate();
  };
  const invite = trpc.admin.users.invite.useMutation({ onSuccess: (r) => (setShown({ invite: r, temporaryPassword: null }), refresh()) });
  const temp = trpc.admin.users.temporaryPassword.useMutation({ onSuccess: (r) => (setShown({ invite: null, temporaryPassword: r }), setConfirmTemp(false), refresh()) });
  const revoke = trpc.admin.users.revokeInvite.useMutation({ onSuccess: () => (setShown(null), refresh()) });
  const needsName = !user.loginUsername;
  const nameOk = !needsName || LoginUsername.safeParse(username).success;
  const name = needsName ? username.trim().toLowerCase() : undefined;
  const busy = invite.isPending || temp.isPending || revoke.isPending;
  const error = invite.error ?? temp.error ?? revoke.error;

  return (
    <Card data-testid="user-access">
      <CardHeader>
        <CardTitle className="text-base">{t.accessTitle}</CardTitle>
        <CardDescription>{t.accessText}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {user.inviteExpiresAt && (
          <p className="flex items-center gap-1.5 text-sm" data-testid="user-invite-pending">
            <Clock className="size-4 text-muted-foreground" /> {t.invitePending(user.inviteExpiresAt)}
          </p>
        )}
        {user.passwordChangeRequired && (
          <p className="flex items-center gap-1.5 text-sm text-warning">
            <KeyRound className="size-4" /> {t.mustChange}
          </p>
        )}
        {needsName && (
          <div className="max-w-sm space-y-1.5">
            <Label htmlFor="ua-username">{t.username}</Label>
            <Input id="ua-username" autoCapitalize="none" spellCheck={false} value={username} onChange={(e) => setUsername(e.target.value)} aria-invalid={(!!username && !nameOk) || undefined} aria-describedby="ua-username-hint" />
            <p id="ua-username-hint" className="text-xs text-muted-foreground">{t.usernameNeeded}</p>
          </div>
        )}
        {user.email && (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={sendEmail} onChange={(e) => setSendEmail(e.target.checked)} /> {t.sendEmail} <span className="text-muted-foreground">({user.email})</span>
          </label>
        )}
        {confirmTemp ? (
          <div className="flex flex-wrap items-center gap-2" data-testid="ua-temp-confirm">
            <span className="text-sm text-muted-foreground">{t.temporaryConfirm}</span>
            <Button variant="destructive" disabled={busy} onClick={() => temp.mutate({ id: user.id, username: name })}>
              {temp.isPending && <Spinner />} {t.temporaryPassword}
            </Button>
            <Button variant="ghost" onClick={() => setConfirmTemp(false)}>
              {c.cancel}
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={busy || !nameOk || (needsName && !username) || user.blocked} onClick={() => invite.mutate({ id: user.id, username: name, sendEmail: sendEmail && !!user.email })} data-testid="ua-invite">
              {invite.isPending ? <Spinner /> : <Link2 />} {t.invite}
            </Button>
            <Button variant="outline" disabled={busy || !nameOk || (needsName && !username)} onClick={() => setConfirmTemp(true)} data-testid="ua-temp">
              <KeyRound /> {t.temporaryPassword}
            </Button>
            {user.inviteExpiresAt && (
              <Button variant="outline" className="text-destructive" disabled={busy} onClick={() => revoke.mutate({ id: user.id })} data-testid="ua-revoke">
                {revoke.isPending ? <Spinner /> : <XCircle />} {t.revokeInvite}
              </Button>
            )}
          </div>
        )}
        {revoke.isSuccess && !shown && (
          <p className="text-sm text-success" role="status">
            {t.revoked}
          </p>
        )}
        {error && <AdminError error={error} />}
        {shown && <AccessSecret invite={shown.invite} temporaryPassword={shown.temporaryPassword} />}
      </CardContent>
    </Card>
  );
}
