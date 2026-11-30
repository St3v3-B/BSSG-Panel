"use client";
/** Tabblad Delen van een zone (eigenaar en admin): leden met een rol, uitnodigen per e-mail, open uitnodigingen. */
import { Mail, Trash2, UserPlus } from "lucide-react";
import { useState } from "react";
import type { DnsZoneMember, DnsZoneMemberRole } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { looksLikeEmail, PendingInvites, RoleSelect } from "@/app/_components/sharing/pending-invites";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { displayName, UserAvatar } from "@/app/_components/user-avatar";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

export function ShareTab({ zoneId, readOnly }: { zoneId: number; readOnly: boolean }) {
  const s = useT().sharing;
  const list = trpc.dns.members.list.useQuery({ id: zoneId });
  return (
    <div className="max-w-4xl space-y-6" data-testid="dns-share">
      {!readOnly && <AddMember zoneId={zoneId} />}
      <PendingInvites resource={{ kind: "dns_zone", zoneId }} />
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{s.zone.membersTitle}</CardTitle>
          <CardDescription>{s.zone.membersText}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {list.error ? (
            <p className="text-sm text-destructive">{errorText(list.error)}</p>
          ) : !list.data ? (
            <Skeleton className="h-16" />
          ) : list.data.length === 0 ? (
            <p className="text-sm text-muted-foreground">{s.zone.none}</p>
          ) : (
            list.data.map((m) => <MemberRow key={m.user.id} zoneId={zoneId} m={m} readOnly={readOnly} />)
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function AddMember({ zoneId }: { zoneId: number }) {
  const s = useT().sharing;
  const utils = trpc.useUtils();
  const [who, setWho] = useState("");
  const [role, setRole] = useState<DnsZoneMemberRole>("manage");
  const [sent, setSent] = useState<{ email: string; expiresAt: Date } | null>(null);
  const add = trpc.dns.members.add.useMutation({ onSuccess: () => (setWho(""), void utils.dns.members.list.invalidate({ id: zoneId })) });
  const invite = trpc.invites.create.useMutation({
    onSuccess: (r) => {
      setWho("");
      setSent({ email: r.email, expiresAt: r.expiresAt });
      void utils.invites.list.invalidate({ resource: { kind: "dns_zone", zoneId } });
    },
  });
  const email = looksLikeEmail(who);
  const pending = add.isPending || invite.isPending;
  const error = email ? invite.error : add.error;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{s.zone.addTitle}</CardTitle>
        <CardDescription>{s.zone.addText}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            const w = who.trim();
            if (!w) return;
            setSent(null);
            if (email) invite.mutate({ resource: { kind: "dns_zone", zoneId }, email: w, dnsRole: role });
            else add.mutate({ id: zoneId, who: w, role });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <div className="space-y-1.5">
              <Label htmlFor="dns-share-who">{s.who}</Label>
              <Input id="dns-share-who" value={who} onChange={(e) => setWho(e.target.value)} placeholder={s.whoPlaceholder} autoComplete="off" spellCheck={false} inputMode={email ? "email" : "text"} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="dns-share-role">{s.zone.roleLabel}</Label>
              <RoleSelect id="dns-share-role" value={role} onChange={setRole} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {s.roles[role].text}
          </p>
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {errorText(error)}
            </p>
          )}
          {sent && (
            <p className="text-sm text-success" role="status" data-testid="dns-share-sent">
              {s.sent(sent.email, sent.expiresAt)}
            </p>
          )}
          <Button type="submit" disabled={!who.trim() || pending} data-testid="dns-share-add">
            {pending ? <Spinner /> : email ? <Mail /> : <UserPlus />} {email ? s.invite : s.zone.add}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function MemberRow({ zoneId, m, readOnly }: { zoneId: number; m: DnsZoneMember; readOnly: boolean }) {
  const t = useT();
  const s = t.sharing;
  const utils = trpc.useUtils();
  const [confirm, setConfirm] = useState(false);
  const invalidate = () => utils.dns.members.list.invalidate({ id: zoneId });
  const update = trpc.dns.members.update.useMutation({ onSuccess: () => void invalidate() });
  const remove = trpc.dns.members.remove.useMutation({ onSuccess: () => void invalidate() });
  const name = displayName(m.user);
  const err = update.error ?? remove.error;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-3" data-testid="dns-member-row">
      <UserAvatar user={m.user} className="size-8" />
      <div className="min-w-0 flex-1">
        <div className="font-medium">{name}</div>
        <div className="text-xs text-muted-foreground">{s.zone.addedBy(m.addedBy, m.createdAt)}</div>
      </div>
      <div className="w-full sm:w-48">
        <Label htmlFor={`dns-member-${m.user.id}`} className="sr-only">
          {s.zone.changeRole(name)}
        </Label>
        <RoleSelect id={`dns-member-${m.user.id}`} value={m.role} disabled={readOnly || update.isPending} onChange={(role) => update.mutate({ id: zoneId, userId: m.user.id, role })} />
      </div>
      {confirm ? (
        <div className="flex gap-2">
          <Button size="sm" variant="destructive" disabled={remove.isPending} onClick={() => remove.mutate({ id: zoneId, userId: m.user.id })}>
            {remove.isPending && <Spinner />} {s.zone.confirmRemove}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
            {t.common.cancel}
          </Button>
        </div>
      ) : (
        <Button size="icon-sm" variant="ghost" aria-label={s.zone.remove(name)} onClick={() => setConfirm(true)}>
          <Trash2 />
        </Button>
      )}
      {err && (
        <p className="w-full text-sm text-destructive" role="alert">
          {errorText(err)}
        </p>
      )}
    </div>
  );
}
