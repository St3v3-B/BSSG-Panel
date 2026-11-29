"use client";
/**
 * Beveiliging van één mailbox (admin: `mail.mailboxSecurity.*`, klant: `myMail.mailboxSecurity.*`): uitgaande limiet,
 * verzendblokkade, webmail-only, webmail-2FA en app-wachtwoorden. Limieten en (de)blokkeren alleen voor admins.
 */
import { Ban, CheckCircle2, KeyRound, ShieldAlert, Trash2 } from "lucide-react";
import { useState } from "react";
import type { MailMailbox, MailMailboxSecurity } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Button } from "@/app/_components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { CopyPill, RelativeTime, Switch } from "./primitives";
import { useMailScope } from "./scope";

/** Getal of leeg (= erven). */
const parseLimit = (v: string): number | null | undefined => (v.trim() === "" ? null : /^\d+$/.test(v.trim()) ? Number(v.trim()) : undefined);

export function MailboxSecurityDialog({ m, onClose }: { m: MailMailbox; onClose: () => void }) {
  const all = useT();
  const t = all.mailsec.mailbox;
  const { isAdmin } = useMailScope();
  const utils = trpc.useUtils();
  // Admin en klant hebben voor get/update/resetTotp/app-wachtwoorden dezelfde in- en uitvoer.
  const api = isAdmin ? trpc.mail.mailboxSecurity : (trpc.myMail.mailboxSecurity as unknown as typeof trpc.mail.mailboxSecurity);
  const q = api.get.useQuery({ id: m.id });
  const setData = (v: MailMailboxSecurity) => (isAdmin ? utils.mail.mailboxSecurity.get.setData({ id: m.id }, v) : utils.myMail.mailboxSecurity.get.setData({ id: m.id }, v));
  const update = api.update.useMutation({ onSuccess: setData });
  const reset = api.resetTotp.useMutation({ onSuccess: setData });
  const unblock = trpc.mail.mailboxSecurity.unblockSending.useMutation({ onSuccess: setData });
  const block = trpc.mail.mailboxSecurity.blockSending.useMutation({ onSuccess: setData });
  const create = api.createAppPassword.useMutation({ onSuccess: () => void q.refetch() });
  const revoke = api.revokeAppPassword.useMutation({ onSuccess: () => void q.refetch() });
  const [hour, setHour] = useState<string | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [name, setName] = useState("");
  const s = q.data;
  const h = hour ?? (s?.sendLimitHour == null ? "" : String(s.sendLimitHour));
  const d = day ?? (s?.sendLimitDay == null ? "" : String(s.sendLimitDay));
  const hv = parseLimit(h);
  const dv = parseLimit(d);
  const err = update.error ?? reset.error ?? unblock.error ?? block.error ?? create.error ?? revoke.error;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent closeLabel={all.common.close} className="sm:max-w-xl" data-testid="mailbox-security">
        <DialogTitle className="pr-8 text-lg font-semibold break-all">{t.title(m.address)}</DialogTitle>
        <DialogDescription className="sr-only">{t.title(m.address)}</DialogDescription>
        {q.error ? (
          <QueryError error={q.error} />
        ) : !s ? (
          <div className="mt-5 space-y-3" aria-busy>
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <div className="mt-5 space-y-6">
            {s.sendBlockedAt && (
              <Alert variant="destructive" data-testid="mailbox-blocked">
                <Ban />
                <AlertTitle>{t.blockedTitle}</AlertTitle>
                <AlertDescription className="mt-1">
                  {t.blockedText(s.sendBlockedReason)} {!isAdmin && t.blockedUser}
                  {isAdmin && (
                    <div className="mt-3">
                      <Button size="sm" variant="outline" onClick={() => unblock.mutate({ id: m.id })} disabled={unblock.isPending} data-testid="mailbox-unblock">
                        {t.unblock}
                      </Button>
                    </div>
                  )}
                </AlertDescription>
              </Alert>
            )}

            <section className="space-y-2">
              <h3 className="text-sm font-semibold">{t.limitsTitle}</h3>
              <p className="text-sm text-muted-foreground" data-testid="mailbox-limit-effective">
                {t.effective(s.effective.hour, s.effective.day)} · {t.source[s.effective.hourSource]}
                {s.effective.daySource !== s.effective.hourSource && ` / ${t.source[s.effective.daySource]}`}
              </p>
              {isAdmin && (
                <form
                  className="flex flex-wrap items-end gap-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (hv === undefined || dv === undefined) return;
                    update.mutate({ id: m.id, sendLimitHour: hv, sendLimitDay: dv }, { onSuccess: () => (setHour(null), setDay(null)) });
                  }}
                >
                  <div className="space-y-1.5">
                    <Label htmlFor="ms-h">{all.mailsec.limits.hour}</Label>
                    <Input id="ms-h" inputMode="numeric" value={h} onChange={(e) => setHour(e.target.value)} className="w-28" aria-invalid={hv === undefined || undefined} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ms-d">{all.mailsec.limits.day}</Label>
                    <Input id="ms-d" inputMode="numeric" value={d} onChange={(e) => setDay(e.target.value)} className="w-28" aria-invalid={dv === undefined || undefined} />
                  </div>
                  <Button type="submit" variant="outline" disabled={update.isPending || hv === undefined || dv === undefined} data-testid="mailbox-limit-save">
                    {all.mailsec.limits.save}
                  </Button>
                  <p className="w-full text-xs text-muted-foreground">
                    {t.inheritHint}; {all.mailsec.limits.zeroHint}
                  </p>
                </form>
              )}
              {isAdmin && !s.sendBlockedAt && (
                <Button size="sm" variant="ghost" className="text-destructive" onClick={() => block.mutate({ id: m.id, reason: null })} disabled={block.isPending} data-testid="mailbox-block">
                  <ShieldAlert /> {t.block}
                </Button>
              )}
              {s.recentHits.length > 0 && (
                <div>
                  <h4 className="mt-2 text-xs font-medium text-muted-foreground">{t.hitsTitle}</h4>
                  <ul className="mt-1 space-y-1 text-xs">
                    {s.recentHits.map((x) => (
                      <li key={x.id} className="flex gap-2">
                        <RelativeTime date={x.at} className="text-muted-foreground" />
                        <span>
                          {all.mailsec.hits.window(x.window)}: {all.mailsec.hits.detail(x.sent, x.limit, x.refused)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            <section className="space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-sm font-medium">{t.webmailOnly}</div>
                  <p className="text-xs text-muted-foreground">{t.webmailOnlyHint}</p>
                </div>
                <Switch checked={s.webmailOnly} onCheckedChange={(v) => update.mutate({ id: m.id, webmailOnly: v })} disabled={update.isPending} label={t.webmailOnly} data-testid="mailbox-webmail-only" />
              </div>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-sm font-medium">{t.totp}</div>
                  <p className="text-xs text-muted-foreground">{s.totpEnabled ? t.totpOn : t.totpOff}</p>
                </div>
                {s.totpEnabled && (
                  <Button size="sm" variant="outline" onClick={() => reset.mutate({ id: m.id })} disabled={reset.isPending} data-testid="mailbox-reset-totp">
                    {t.resetTotp}
                  </Button>
                )}
              </div>
            </section>

            <section className="space-y-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <KeyRound className="size-4" /> {t.apps}
              </h3>
              <p className="text-xs text-muted-foreground">{t.appsHint}</p>
              {create.data && (
                <div className="space-y-2 rounded-xl border border-success/40 bg-success/5 p-3" role="status" data-testid="app-password-created">
                  <div className="flex items-center gap-2 text-sm text-success">
                    <CheckCircle2 className="size-4" /> {t.appCreated}
                  </div>
                  <div className="flex items-center gap-2">
                    <code className="min-w-0 flex-1 truncate font-mono text-base tracking-wide">{create.data.password}</code>
                    <CopyPill value={create.data.password} label={`${all.mail.copy} ${create.data.appPassword.name}`} />
                  </div>
                </div>
              )}
              {s.appPasswords.length === 0 ? (
                <p className="rounded-xl border border-dashed border-border px-4 py-4 text-center text-sm text-muted-foreground">{t.appsEmpty}</p>
              ) : (
                <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border" data-testid="app-password-list">
                  {s.appPasswords.map((a) => (
                    <li key={a.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">{a.name}</div>
                        <div className="text-xs text-muted-foreground">
                          {t.lastUsed}: {a.lastUsedAt ? <RelativeTime date={a.lastUsedAt} /> : t.never}
                          {a.lastUsedIp && ` · ${a.lastUsedIp}`}
                        </div>
                      </div>
                      <Button size="icon-sm" variant="ghost" aria-label={t.revokeLabel(a.name)} onClick={() => revoke.mutate({ id: a.id })} disabled={revoke.isPending}>
                        <Trash2 />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!name.trim()) return;
                  create.mutate({ mailboxId: m.id, name: name.trim() }, { onSuccess: () => setName("") });
                }}
              >
                <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={t.appNamePlaceholder} aria-label={t.appName} data-testid="app-password-name" />
                <Button type="submit" disabled={!name.trim() || create.isPending} data-testid="app-password-create">
                  {t.appCreate}
                </Button>
              </form>
            </section>
            {err && <p className="text-sm text-destructive">{errorText(err)}</p>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
