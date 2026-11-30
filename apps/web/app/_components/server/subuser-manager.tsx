"use client";
import { Mail, Trash2, UserPlus } from "lucide-react";
import { useState } from "react";
import type { Permission, Subuser } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { permissionLabel, PermissionPicker } from "@/app/_components/permission-picker";
import { looksLikeEmail, PendingInvites } from "@/app/_components/sharing/pending-invites";
import { QueryError } from "@/app/_components/query-error";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { displayName, UserAvatar } from "@/app/_components/user-avatar";
import { errorText } from "@/app/_lib/errors";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

const DEFAULT_PERMS: Permission[] = ["console.read", "console.write", "power", "files.read", "files.write"];

export function SubuserManager({ uuid }: { uuid: string }) {
  const list = trpc.subusers.list.useQuery({ uuid });
  const t = useT();
  return (
    <div className="max-w-4xl space-y-6">
      <InviteCard uuid={uuid} />
      <PendingInvites resource={{ kind: "server", uuid }} />
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t.subusers.listTitle}</CardTitle>
          <CardDescription>{t.subusers.listText}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {list.error ? (
            <QueryError error={list.error} />
          ) : !list.data ? (
            <Skeleton className="h-20" />
          ) : list.data.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t.subusers.none}</p>
          ) : (
            list.data.map((s) => <SubuserRow key={s.user.id} uuid={uuid} sub={s} />)
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function InviteCard({ uuid }: { uuid: string }) {
  const utils = trpc.useUtils();
  const t = useT();
  const s = t.sharing;
  const [who, setWho] = useState("");
  const [perms, setPerms] = useState<Permission[]>(DEFAULT_PERMS);
  const [sent, setSent] = useState<{ email: string; expiresAt: Date } | null>(null);
  const reset = () => (setWho(""), setPerms(DEFAULT_PERMS));
  const invite = trpc.subusers.invite.useMutation({
    onSuccess: () => {
      reset();
      void utils.subusers.list.invalidate({ uuid });
    },
  });
  // Per e-mail: altijd een uitnodiging, hetzelfde antwoord of er al een account is of niet.
  const byEmail = trpc.invites.create.useMutation({
    onSuccess: (r) => {
      reset();
      setSent({ email: r.email, expiresAt: r.expiresAt });
      void utils.invites.list.invalidate({ resource: { kind: "server", uuid } });
    },
  });
  const email = looksLikeEmail(who);
  const pending = invite.isPending || byEmail.isPending;
  const error = email ? byEmail.error : invite.error;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t.subusers.addTitle}</CardTitle>
        <CardDescription>{s.addText}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            const w = who.trim();
            if (!w) return;
            setSent(null);
            if (email) byEmail.mutate({ resource: { kind: "server", uuid }, email: w, permissions: perms });
            else invite.mutate({ uuid, who: w, permissions: perms });
          }}
        >
          <div className="max-w-md space-y-1.5">
            <Label htmlFor="subuser-who">{s.who}</Label>
            <Input id="subuser-who" value={who} onChange={(e) => setWho(e.target.value)} placeholder={s.whoPlaceholder} autoComplete="off" inputMode={email ? "email" : "text"} spellCheck={false} />
          </div>
          <PermissionPicker idPrefix="invite" value={perms} onChange={setPerms} />
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {errorText(error)}
            </p>
          )}
          {sent && (
            <p className="text-sm text-success" role="status" data-testid="invite-sent">
              {s.sent(sent.email, sent.expiresAt)}
            </p>
          )}
          <Button type="submit" disabled={!who.trim() || pending}>
            {pending ? <Spinner /> : email ? <Mail /> : <UserPlus />} {email ? s.invite : t.subusers.add}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function SubuserRow({ uuid, sub }: { uuid: string; sub: Subuser }) {
  const utils = trpc.useUtils();
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [perms, setPerms] = useState<Permission[]>(sub.permissions);
  const [confirm, setConfirm] = useState(false);
  const invalidate = () => utils.subusers.list.invalidate({ uuid });
  const update = trpc.subusers.update.useMutation({ onSuccess: () => (setEditing(false), void invalidate()) });
  const remove = trpc.subusers.remove.useMutation({ onSuccess: () => void invalidate() });
  return (
    <div className="space-y-3 rounded-lg border border-border p-3" data-testid="subuser-row">
      <div className="flex flex-wrap items-center gap-3">
        <UserAvatar user={sub.user} className="size-8" />
        <div className="min-w-0 flex-1">
          <div className="font-medium">{displayName(sub.user)}</div>
          <div className="text-xs text-muted-foreground">
            {sub.user.name ? "" : t.subusers.notSignedIn}{t.subusers.added(formatDate(sub.createdAt))}
          </div>
        </div>
        {!editing && (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => (setPerms(sub.permissions), setEditing(true))}>
              {t.subusers.edit}
            </Button>
            {confirm ? (
              <>
                <Button size="sm" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate({ uuid, userId: sub.user.id })}>
                  {remove.isPending && <Spinner />} {t.subusers.confirmRemove}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
                  {t.common.cancel}
                </Button>
              </>
            ) : (
              <Button size="icon-sm" variant="ghost" aria-label={t.subusers.remove(displayName(sub.user))} onClick={() => setConfirm(true)}>
                <Trash2 />
              </Button>
            )}
          </div>
        )}
      </div>
      {editing ? (
        <div className="space-y-3">
          <PermissionPicker idPrefix={`sub-${sub.user.id}`} value={perms} onChange={setPerms} disabled={update.isPending} />
          {update.error && <p className="text-sm text-destructive">{errorText(update.error)}</p>}
          <div className="flex gap-2">
            <Button size="sm" disabled={update.isPending} onClick={() => update.mutate({ uuid, userId: sub.user.id, permissions: perms })}>
              {update.isPending && <Spinner />} {t.common.save}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              {t.common.cancel}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {sub.permissions.length === 0 && <span className="text-xs text-muted-foreground">{t.subusers.noPerms}</span>}
          {sub.permissions.map((p) => (
            <Badge key={p} variant="secondary">
              {permissionLabel(p).label}
            </Badge>
          ))}
        </div>
      )}
      {remove.error && <p className="text-sm text-destructive">{errorText(remove.error)}</p>}
    </div>
  );
}
