"use client";
/**
 * Domeinbeheerders van een maildomein (tab "Beheerders") en het activiteitenlog (tab "Activiteit"). Werkt met
 * `myMail.domainAdmins.*` (eigenaar of volledige beheerder) en, met `MailScopeProvider scope="admin"`, met
 * `mail.domainAdmins.*`; de invoer en uitvoer zijn gelijk. Een beheerder kan zijn eigen rechten niet wijzigen, wel het
 * domein verlaten.
 */
import { History, LogOut, Pencil, ShieldCheck, Trash2, UserPlus, UserRound } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { MailDomain, MailDomainAdmin, MailDomainPermission } from "@panel/api";
import { DEFAULT_MAIL_DOMAIN_PERMISSIONS, MAIL_DOMAIN_PERMISSIONS } from "@panel/api/schemas";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { useT } from "@/app/_lib/i18n";
import { formatDate } from "@/app/_lib/format";
import { cn } from "@/lib/utils";
import { ConfirmDialog, FormDialog } from "./forms";
import { RelativeTime } from "./primitives";
import { useMailScope } from "./scope";

const ALL = [...MAIL_DOMAIN_PERMISSIONS];

/** Vinkjes per recht, met presets (standaard, volledig, alleen kijken). */
export function PermissionPicker({ value, onChange, idBase }: { value: MailDomainPermission[]; onChange: (v: MailDomainPermission[]) => void; idBase: string }) {
  const t = useT().maila;
  const set = (p: MailDomainPermission, on: boolean) => onChange(ALL.filter((x) => (x === p ? on : value.includes(x))));
  const preset = (v: readonly MailDomainPermission[]) => onChange([...v]);
  return (
    <fieldset className="space-y-3" data-testid="permission-picker">
      <legend className="text-sm font-medium">{t.panel.rights}</legend>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => preset(DEFAULT_MAIL_DOMAIN_PERMISSIONS)}>
          {t.panel.presetDefault}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => preset(ALL)} data-testid="preset-full">
          {t.panel.presetFull}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => preset([])}>
          {t.panel.presetNone}
        </Button>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {ALL.map((p) => (
          <label key={p} htmlFor={`${idBase}-${p}`} className={cn("flex cursor-pointer gap-2.5 rounded-lg border border-border p-2.5", p === "admins" && "sm:col-span-2")}>
            <Checkbox id={`${idBase}-${p}`} className="mt-0.5" checked={value.includes(p)} onChange={(e) => set(p, e.target.checked)} data-testid={`perm-${p}`} />
            <span className="min-w-0">
              <span className="block text-sm font-medium">{t.permissions[p]}</span>
              <span className="block text-xs text-muted-foreground">{t.permissionHelp[p]}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function useAdminsApi() {
  const { isAdmin } = useMailScope();
  const utils = trpc.useUtils();
  const api = isAdmin ? trpc.mail.domainAdmins : (trpc.myMail.domainAdmins as unknown as typeof trpc.mail.domainAdmins);
  const u = isAdmin ? utils.mail.domainAdmins : (utils.myMail.domainAdmins as unknown as typeof utils.mail.domainAdmins);
  return { api, u };
}

const nameOf = (a: MailDomainAdmin, unnamed: string) => a.user.name ?? `${unnamed} ${a.user.discordId}`;

export function DomainAdminsPanel({ domain, meId }: { domain: Pick<MailDomain, "id" | "domain" | "ownerUserId" | "adminsPaused">; meId: number | null }) {
  const t = useT().maila;
  const { isAdmin } = useMailScope();
  const { api, u } = useAdminsApi();
  const q = api.list.useQuery({ domainId: domain.id });
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<MailDomainAdmin | null>(null);
  const [removing, setRemoving] = useState<MailDomainAdmin | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const remove = api.remove.useMutation({
    onSuccess: () => {
      setRemoving(null);
      void u.list.invalidate({ domainId: domain.id });
    },
  });
  if (q.error) return <QueryError error={q.error} />;
  return (
    <div className="space-y-4" data-testid="domain-admins-panel">
      <Card className="flex flex-col gap-3 p-5 sm:flex-row sm:items-start">
        <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-primary/12 text-primary">
          <ShieldCheck className="size-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold">{t.panel.title}</h3>
          <p className="text-sm text-muted-foreground">{t.panel.text}</p>
        </div>
        <Button onClick={() => (setDone(null), setAdding(true))} data-testid="domain-admin-add">
          <UserPlus /> {t.panel.add}
        </Button>
      </Card>
      {domain.adminsPaused && (
        <Alert variant="warning" data-testid="domain-admins-paused">
          <AlertTitle>{t.paused.title}</AlertTitle>
          <AlertDescription>{t.paused.text}</AlertDescription>
        </Alert>
      )}
      {isAdmin && domain.ownerUserId === null && (
        <Alert variant="info" data-testid="domain-admins-panel-domain">
          <AlertDescription className="mt-0">{t.panelDomain.text}</AlertDescription>
        </Alert>
      )}
      {done && (
        <Alert variant="info" role="status">
          <AlertDescription className="mt-0">{done}</AlertDescription>
        </Alert>
      )}
      {!q.data ? (
        <Skeleton className="h-32 rounded-2xl" />
      ) : q.data.length === 0 ? (
        <Card data-testid="domain-admins-empty">
          <EmptyState icon={UserRound} title={t.panel.empty}>
            {t.panel.emptyText}
          </EmptyState>
        </Card>
      ) : (
        <Card className="divide-y divide-border">
          {q.data.map((a) => {
            const me = a.user.id === meId;
            return (
              <div key={a.user.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center" data-testid="domain-admin-row">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate font-medium">{nameOf(a, t.panel.unnamed)}</span>
                    {me && <Badge variant="secondary">{t.panel.you}</Badge>}
                    {a.permissions.includes("admins") && <Badge variant="info">{t.panel.presetFull}</Badge>}
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {a.permissions.length === 0 ? t.panel.viewOnly : a.permissions.map((p) => t.permissions[p]).join(" · ")}
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t.panel.since} {formatDate(a.createdAt)}
                    {a.addedBy?.name ? ` · ${t.panel.addedBy(a.addedBy.name)}` : ""}
                  </p>
                </div>
                <div className="flex gap-2">
                  {!me && (
                    <Button size="sm" variant="outline" onClick={() => setEditing(a)} data-testid="domain-admin-edit">
                      <Pencil /> {t.panel.edit}
                    </Button>
                  )}
                  <Button size="sm" variant="outline" className="text-destructive hover:bg-destructive/10" onClick={() => (remove.reset(), setRemoving(a))} data-testid="domain-admin-remove">
                    {me ? <LogOut /> : <Trash2 />} {me ? t.panel.leave : t.panel.remove}
                  </Button>
                </div>
              </div>
            );
          })}
        </Card>
      )}
      {adding && <InviteDialog domainId={domain.id} onClose={() => setAdding(false)} onDone={(name) => setDone(t.panel.invited(name))} />}
      {editing && <EditDialog domainId={domain.id} admin={editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        icon={removing?.user.id === meId ? <LogOut /> : <Trash2 />}
        tone="destructive"
        title={removing ? (removing.user.id === meId ? t.panel.leaveTitle : t.panel.removeTitle(nameOf(removing, t.panel.unnamed))) : ""}
        description={removing?.user.id === meId ? t.panel.leaveText : t.panel.removeText}
        actionLabel={removing?.user.id === meId ? t.panel.leaveGo : t.panel.removeGo}
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => removing && remove.mutate({ domainId: domain.id, userId: removing.user.id })}
      />
    </div>
  );
}

function InviteDialog({ domainId, onClose, onDone }: { domainId: number; onClose: () => void; onDone: (name: string) => void }) {
  const t = useT().maila;
  const { api, u } = useAdminsApi();
  const [who, setWho] = useState("");
  const [perms, setPerms] = useState<MailDomainPermission[]>([...DEFAULT_MAIL_DOMAIN_PERMISSIONS]);
  const invite = api.invite.useMutation({
    onSuccess: (a) => {
      void u.list.invalidate({ domainId });
      onDone(nameOf(a, t.panel.unnamed));
      onClose();
    },
  });
  return (
    <FormDialog open onOpenChange={(o) => !o && onClose()} title={t.panel.add} submitLabel={t.panel.invite} pending={invite.isPending} error={invite.error} disabled={!who.trim()} onSubmit={() => invite.mutate({ domainId, who: who.trim(), permissions: perms })} testId="domain-admin-invite">
      <div className="space-y-1.5">
        <Label htmlFor="dadm-who">{t.panel.who}</Label>
        <Input id="dadm-who" value={who} onChange={(e) => setWho(e.target.value)} placeholder={t.panel.whoPlaceholder} autoFocus autoComplete="off" spellCheck={false} aria-describedby="dadm-who-hint" />
        <p id="dadm-who-hint" className="text-xs text-muted-foreground">
          {t.panel.whoHint}
        </p>
      </div>
      <PermissionPicker value={perms} onChange={setPerms} idBase="dadm-new" />
    </FormDialog>
  );
}

function EditDialog({ domainId, admin, onClose }: { domainId: number; admin: MailDomainAdmin; onClose: () => void }) {
  const t = useT().maila;
  const { api, u } = useAdminsApi();
  const [perms, setPerms] = useState<MailDomainPermission[]>([...admin.permissions]);
  const update = api.update.useMutation({
    onSuccess: () => {
      void u.list.invalidate({ domainId });
      onClose();
    },
  });
  return (
    <FormDialog open onOpenChange={(o) => !o && onClose()} title={`${t.panel.edit}: ${nameOf(admin, t.panel.unnamed)}`} submitLabel={t.panel.save} pending={update.isPending} error={update.error} onSubmit={() => update.mutate({ domainId, userId: admin.user.id, permissions: perms })} testId="domain-admin-editor">
      <PermissionPicker value={perms} onChange={setPerms} idBase="dadm-edit" />
    </FormDialog>
  );
}

/** Een beheerder zonder het recht `admins` kan het domein hier verlaten. */
export function LeaveDomainButton({ domainId, meId }: { domainId: number; meId: number }) {
  const t = useT().maila;
  const router = useRouter();
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);
  const leave = trpc.myMail.domainAdmins.remove.useMutation({
    onSuccess: () => {
      setOpen(false);
      void utils.myMail.domains.list.invalidate();
      void utils.myMail.access.invalidate();
      router.push("/mail");
    },
  });
  return (
    <>
      <Button variant="outline" onClick={() => (leave.reset(), setOpen(true))} data-testid="domain-leave">
        <LogOut /> <span className="max-sm:sr-only">{t.panel.leave}</span>
      </Button>
      <ConfirmDialog open={open} onOpenChange={setOpen} icon={<LogOut />} tone="destructive" title={t.panel.leaveTitle} description={t.panel.leaveText} actionLabel={t.panel.leaveGo} pending={leave.isPending} error={leave.error} onConfirm={() => leave.mutate({ domainId, userId: meId })} />
    </>
  );
}

/** Activiteitenlog van een domein (eigenaar, volledige beheerders, admin). */
export function DomainActivityPanel({ domainId }: { domainId: number }) {
  const t = useT().maila;
  const { isAdmin } = useMailScope();
  const api = isAdmin ? trpc.mail.domains.activity : (trpc.myMail.domains.activity as unknown as typeof trpc.mail.domains.activity);
  const q = api.useInfiniteQuery({ id: domainId, limit: 50 }, { getNextPageParam: (p) => p.nextCursor ?? undefined, initialCursor: undefined });
  if (q.error) return <QueryError error={q.error} />;
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const label = (action: string) => t.actions[action.replace(/^(admin\.)?mail\./, "")] ?? action;
  return (
    <Card data-testid="domain-activity">
      <div className="flex items-start gap-3 border-b border-border p-5">
        <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-primary/12 text-primary">
          <History className="size-5" aria-hidden />
        </span>
        <div>
          <h3 className="text-base font-semibold">{t.activity.title}</h3>
          <p className="text-sm text-muted-foreground">{t.activity.text}</p>
        </div>
      </div>
      {!q.data ? (
        <div className="p-5">
          <Skeleton className="h-24" />
        </div>
      ) : items.length === 0 ? (
        <EmptyState icon={History} title={t.activity.empty} />
      ) : (
        <ul className="divide-y divide-border">
          {items.map((i) => {
            const target = typeof i.metadata.address === "string" ? i.metadata.address : typeof i.metadata.targetName === "string" ? i.metadata.targetName : null;
            return (
              <li key={i.id} className="flex flex-col gap-1 px-5 py-3 sm:flex-row sm:items-center sm:gap-4" data-testid="domain-activity-row">
                <div className="min-w-0 flex-1">
                  <span className="font-medium">{label(i.action)}</span>
                  {target && <span className="ml-2 font-mono text-sm text-muted-foreground">{target}</span>}
                </div>
                <div className="flex items-center gap-2 text-sm">
                  <span>{i.user?.name ?? (i.user ? `#${i.user.id}` : t.activity.system)}</span>
                  <Badge variant={i.role === "manager" ? "info" : i.role === "admin" ? "warning" : "secondary"}>{t.roles[i.role ?? "system"]}</Badge>
                </div>
                <RelativeTime date={i.at} className="text-xs text-muted-foreground sm:w-32 sm:text-right" />
              </li>
            );
          })}
        </ul>
      )}
      {q.hasNextPage && (
        <div className="border-t border-border p-3 text-center">
          <Button variant="ghost" size="sm" onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
            {q.isFetchingNextPage && <Spinner />} {t.activity.more}
          </Button>
        </div>
      )}
    </Card>
  );
}
