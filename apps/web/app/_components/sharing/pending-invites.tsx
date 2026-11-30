"use client";
/** Open uitnodigingen per e-mail (Server › Gebruikers en DNS-zone › Delen): rechten/rol wijzigen, opnieuw versturen, intrekken. */
import { Mail, RotateCw, Trash2 } from "lucide-react";
import { useState } from "react";
import type { DnsZoneMemberRole, InviteResource, Permission, ResourceInvite } from "@panel/api";
import { DnsZoneMemberRole as RoleEnum } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { permissionLabel, PermissionPicker } from "@/app/_components/permission-picker";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

/** Een invoer met een @ is een e-mailadres (uitnodiging); anders een Discord-ID of gebruikersnaam. */
export const looksLikeEmail = (v: string) => v.includes("@");

export function RoleSelect({ id, value, onChange, disabled }: { id: string; value: DnsZoneMemberRole; onChange: (r: DnsZoneMemberRole) => void; disabled?: boolean }) {
  const t = useT().sharing;
  return (
    <Select id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as DnsZoneMemberRole)}>
      {RoleEnum.options.map((r) => (
        <option key={r} value={r}>
          {t.roles[r].label}
        </option>
      ))}
    </Select>
  );
}

export function PendingInvites({ resource }: { resource: InviteResource }) {
  const t = useT().sharing;
  const q = trpc.invites.list.useQuery({ resource });
  if (!q.data?.length) return q.error ? <p className="text-sm text-destructive">{errorText(q.error)}</p> : null;
  return (
    <Card data-testid="pending-invites">
      <CardHeader>
        <CardTitle className="text-base">{t.pending.title}</CardTitle>
        <CardDescription>{t.pending.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {q.data.map((i) => (
          <InviteRow key={i.id} resource={resource} invite={i} />
        ))}
      </CardContent>
    </Card>
  );
}

function InviteRow({ resource, invite }: { resource: InviteResource; invite: ResourceInvite }) {
  const t = useT();
  const s = t.sharing;
  const utils = trpc.useUtils();
  const [editing, setEditing] = useState(false);
  const [perms, setPerms] = useState<Permission[]>(invite.permissions);
  const [role, setRole] = useState<DnsZoneMemberRole>(invite.dnsRole ?? "read");
  const [confirm, setConfirm] = useState(false);
  const invalidate = () => utils.invites.list.invalidate({ resource });
  const update = trpc.invites.update.useMutation({ onSuccess: () => (setEditing(false), void invalidate()) });
  const resend = trpc.invites.resend.useMutation({ onSuccess: () => void invalidate() });
  const revoke = trpc.invites.revoke.useMutation({ onSuccess: () => void invalidate() });
  const isZone = resource.kind === "dns_zone";
  const err = update.error ?? resend.error ?? revoke.error;
  return (
    <div className="space-y-3 rounded-lg border border-border p-3" data-testid="invite-row">
      <div className="flex flex-wrap items-center gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground" aria-hidden>
          <Mail className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 font-medium">
            <span className="break-all">{invite.email}</span>
            {invite.expired && <Badge variant="warning">{s.pending.expired}</Badge>}
          </div>
          <div className="text-xs text-muted-foreground">{s.pending.meta(invite.invitedBy, invite.sentAt, invite.expiresAt)}</div>
        </div>
        {!editing && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => (setPerms(invite.permissions), setRole(invite.dnsRole ?? "read"), setEditing(true))}>
              {s.pending.edit}
            </Button>
            <Button size="sm" variant="outline" disabled={resend.isPending} onClick={() => resend.mutate({ id: invite.id })}>
              {resend.isPending ? <Spinner /> : <RotateCw aria-hidden />} {s.pending.resend}
            </Button>
            {confirm ? (
              <>
                <Button size="sm" variant="destructive" disabled={revoke.isPending} onClick={() => revoke.mutate({ id: invite.id })}>
                  {revoke.isPending && <Spinner />} {s.pending.confirmRevoke}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
                  {t.common.cancel}
                </Button>
              </>
            ) : (
              <Button size="icon-sm" variant="ghost" aria-label={s.pending.revoke(invite.email)} onClick={() => setConfirm(true)}>
                <Trash2 />
              </Button>
            )}
          </div>
        )}
      </div>
      {editing ? (
        <div className="space-y-3">
          {isZone ? (
            <div className="max-w-xs space-y-1.5">
              <Label htmlFor={`invite-role-${invite.id}`}>{s.pending.role}</Label>
              <RoleSelect id={`invite-role-${invite.id}`} value={role} onChange={setRole} disabled={update.isPending} />
            </div>
          ) : (
            <PermissionPicker idPrefix={`invite-${invite.id}`} value={perms} onChange={setPerms} disabled={update.isPending} />
          )}
          <div className="flex gap-2">
            <Button size="sm" disabled={update.isPending} onClick={() => update.mutate(isZone ? { id: invite.id, dnsRole: role } : { id: invite.id, permissions: perms })}>
              {update.isPending && <Spinner />} {t.common.save}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              {t.common.cancel}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {isZone ? (
            <Badge variant="secondary">{s.roles[invite.dnsRole ?? "read"].label}</Badge>
          ) : invite.permissions.length === 0 ? (
            <span className="text-xs text-muted-foreground">{t.subusers.noPerms}</span>
          ) : (
            invite.permissions.map((p) => (
              <Badge key={p} variant="secondary">
                {permissionLabel(p).label}
              </Badge>
            ))
          )}
        </div>
      )}
      {resend.isSuccess && !err && (
        <p className="text-sm text-muted-foreground" role="status">
          {s.pending.resent}
        </p>
      )}
      {err && (
        <p className="text-sm text-destructive" role="alert">
          {errorText(err)}
        </p>
      )}
    </div>
  );
}
