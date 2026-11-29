"use client";
/**
 * Admin > Mail > Beveiliging: uitgaande limieten en geblokkeerde afzenders, brute force (instellingen, blokkades,
 * mislukte logins), postscreen en de relay-host. Alles via `mail.security.*` en `mail.relay.*`.
 */
import { Ban, CheckCircle2, CircleAlert, Lock, Mail, Send, ShieldCheck, Trash2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { MailRelaySettings, MailSecuritySettings } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { QueryError } from "@/app/_components/query-error";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card } from "@/app/_components/ui/card";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { RelativeTime, Switch } from "./primitives";

const lines = (v: string) =>
  v
    .split(/[\n,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
const num = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN);

function Section({ icon: Icon, title, text, children, testId }: { icon: typeof Mail; title: string; text?: string; children: ReactNode; testId?: string }) {
  return (
    <Card className="space-y-4 p-5" data-testid={testId}>
      <div>
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <Icon className="size-4 text-muted-foreground" /> {title}
        </h2>
        {text && <p className="mt-1 text-sm text-muted-foreground">{text}</p>}
      </div>
      {children}
    </Card>
  );
}

function NumField({ id, label, value, onChange, suffix }: { id: string; label: string; value: string; onChange: (v: string) => void; suffix?: string }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-2">
        <Input id={id} inputMode="numeric" value={value} onChange={(e) => onChange(e.target.value)} className="w-28" aria-invalid={Number.isNaN(num(value)) || undefined} />
        {suffix && <span className="text-sm text-muted-foreground">{suffix}</span>}
      </div>
    </div>
  );
}

function SaveRow({ pending, disabled, error, saved, label }: { pending: boolean; disabled?: boolean; error: unknown; saved: boolean; label: string }) {
  const t = useT().mailsec.limits;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button type="submit" disabled={pending || disabled}>
        {label}
      </Button>
      {saved && !error && (
        <span className="flex items-center gap-1.5 text-sm text-success" role="status">
          <CheckCircle2 className="size-4" /> {t.saved}
        </span>
      )}
      {error != null && <span className="text-sm text-destructive">{errorText(error)}</span>}
    </div>
  );
}

/** Formulier op de instellingen; `pick` haalt het deel uit de instellingen, `merge` zet het terug. */
function useSettingsForm() {
  const utils = trpc.useUtils();
  const q = trpc.mail.security.settings.useQuery();
  const save = trpc.mail.security.updateSettings.useMutation({ onSuccess: (s) => utils.mail.security.settings.setData(undefined, s) });
  return { q, save, submit: (patch: Partial<MailSecuritySettings>) => q.data && save.mutate({ ...q.data, ...patch }) };
}

function LimitsCard({ s, submit, save }: { s: MailSecuritySettings; submit: (p: Partial<MailSecuritySettings>) => void; save: ReturnType<typeof useSettingsForm>["save"] }) {
  const t = useT().mailsec.limits;
  const [h, setH] = useState(String(s.sendLimitHour));
  const [d, setD] = useState(String(s.sendLimitDay));
  const [f, setF] = useState(String(s.autoBlockFactor));
  const bad = [h, d, f].some((v) => Number.isNaN(num(v)));
  return (
    <Section icon={Send} title={t.title} text={t.text} testId="sec-limits">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!bad) submit({ sendLimitHour: num(h), sendLimitDay: num(d), autoBlockFactor: num(f) });
        }}
      >
        <div className="flex flex-wrap gap-4">
          <NumField id="sl-h" label={t.hour} value={h} onChange={setH} />
          <NumField id="sl-d" label={t.day} value={d} onChange={setD} />
        </div>
        <p className="text-xs text-muted-foreground">{t.zeroHint}</p>
        <NumField id="sl-f" label={t.autoBlock} value={f} onChange={setF} suffix={t.autoBlockSuffix} />
        <p className="text-xs text-muted-foreground">{t.autoBlockHint}</p>
        <SaveRow pending={save.isPending} disabled={bad} error={save.error} saved={save.isSuccess} label={t.save} />
      </form>
    </Section>
  );
}

function BlockedSendersCard() {
  const t = useT().mailsec;
  const utils = trpc.useUtils();
  const blocked = trpc.mail.security.blockedSenders.useQuery();
  const hits = trpc.mail.security.sendHits.useQuery({ limit: 20 });
  const unblock = trpc.mail.mailboxSecurity.unblockSending.useMutation({ onSuccess: () => void utils.mail.security.blockedSenders.invalidate() });
  return (
    <Section icon={Ban} title={t.blocked.title} testId="sec-blocked">
      {blocked.error ? (
        <QueryError error={blocked.error} />
      ) : !blocked.data ? (
        <Skeleton className="h-10 w-full" />
      ) : blocked.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t.blocked.empty}</p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
          {blocked.data.map((b) => (
            <li key={b.mailboxId} className="flex flex-wrap items-center gap-3 px-3 py-2.5 text-sm" data-testid="sec-blocked-row">
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{b.address}</div>
                <div className="text-xs text-muted-foreground">
                  {t.blocked.since} <RelativeTime date={b.blockedAt} />
                  {b.reason && ` · ${b.reason}`}
                </div>
              </div>
              <Button size="sm" variant="outline" aria-label={t.blocked.unblockLabel(b.address)} onClick={() => unblock.mutate({ id: b.mailboxId })} disabled={unblock.isPending}>
                {t.blocked.unblock}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {unblock.error && <p className="text-sm text-destructive">{errorText(unblock.error)}</p>}
      <h3 className="pt-2 text-sm font-semibold">{t.hits.title}</h3>
      {hits.data && hits.data.length === 0 && <p className="text-sm text-muted-foreground">{t.hits.empty}</p>}
      {hits.data && hits.data.length > 0 && (
        <ul className="space-y-1.5 text-sm" data-testid="sec-hits">
          {hits.data.map((x) => (
            <li key={x.id} className="flex flex-wrap gap-x-2">
              <RelativeTime date={x.at} className="text-muted-foreground" />
              <span className="font-medium">{x.address}</span>
              <span className="text-muted-foreground">
                {t.hits.window(x.window)}: {t.hits.detail(x.sent, x.limit, x.refused)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function BruteForceCard({ s, submit, save }: { s: MailSecuritySettings; submit: (p: Partial<MailSecuritySettings>) => void; save: ReturnType<typeof useSettingsForm>["save"] }) {
  const t = useT().mailsec.brute;
  const [on, setOn] = useState(s.bruteForce.enabled);
  const [mf, setMf] = useState(String(s.bruteForce.maxFailures));
  const [w, setW] = useState(String(s.bruteForce.windowMinutes));
  const [b, setB] = useState(String(s.bruteForce.blockMinutes));
  const [mb, setMb] = useState(String(s.bruteForce.maxBlockMinutes));
  const [nb, setNb] = useState(s.neverBlock.join("\n"));
  const bad = [mf, w, b, mb].some((v) => Number.isNaN(num(v)));
  return (
    <Section icon={Lock} title={t.title} text={t.text} testId="sec-brute">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!bad) submit({ bruteForce: { enabled: on, maxFailures: num(mf), windowMinutes: num(w), blockMinutes: num(b), maxBlockMinutes: num(mb) }, neverBlock: lines(nb) });
        }}
      >
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium">{t.enabled}</span>
          <Switch checked={on} onCheckedChange={setOn} label={t.enabled} />
        </div>
        <div className="flex flex-wrap gap-4">
          <NumField id="bf-mf" label={t.maxFailures} value={mf} onChange={setMf} />
          <NumField id="bf-w" label={t.windowMinutes} value={w} onChange={setW} />
          <NumField id="bf-b" label={t.blockMinutes} value={b} onChange={setB} />
          <NumField id="bf-mb" label={t.maxBlockMinutes} value={mb} onChange={setMb} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="bf-nb">{t.neverBlock}</Label>
          <textarea id="bf-nb" value={nb} onChange={(e) => setNb(e.target.value)} rows={3} className="w-full rounded-lg border border-input bg-background/40 px-3 py-2 font-mono text-sm outline-none focus:border-ring" />
          <p className="text-xs text-muted-foreground">{t.neverBlockHint}</p>
        </div>
        <SaveRow pending={save.isPending} disabled={bad} error={save.error} saved={save.isSuccess} label={t.save} />
      </form>
    </Section>
  );
}

function IpBlocksCard() {
  const t = useT().mailsec;
  const utils = trpc.useUtils();
  const [all, setAll] = useState(false);
  const list = trpc.mail.security.ipBlocks.list.useQuery({ status: all ? "all" : "active", limit: 100 });
  const failures = trpc.mail.security.authFailures.useQuery();
  const refresh = () => (void utils.mail.security.ipBlocks.list.invalidate(), void utils.mail.security.authFailures.invalidate());
  const lift = trpc.mail.security.ipBlocks.lift.useMutation({ onSuccess: refresh });
  const add = trpc.mail.security.ipBlocks.add.useMutation({ onSuccess: () => (refresh(), setIp(""), setNote("")) });
  const [ip, setIp] = useState("");
  const [min, setMin] = useState("60");
  const [note, setNote] = useState("");
  const state = (b: { active: boolean; liftedAt: Date | null }) => (b.active ? "active" : b.liftedAt ? "lifted" : "expired");
  return (
    <Section icon={ShieldCheck} title={t.blocks.title} testId="sec-ipblocks">
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> {t.blocks.showAll}
      </label>
      {list.error ? (
        <QueryError error={list.error} />
      ) : !list.data ? (
        <Skeleton className="h-10 w-full" />
      ) : list.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t.blocks.empty}</p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
          {list.data.map((b) => (
            <li key={b.id} className={cn("flex flex-wrap items-center gap-3 px-3 py-2.5 text-sm", !b.active && "text-muted-foreground")} data-testid="sec-ipblock-row">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <code className="font-mono">{b.ip}</code>
                  <Badge variant={b.active ? "destructive" : "secondary"}>{t.blocks.state[state(b)]}</Badge>
                  <span className="text-xs">{t.blocks.reason[b.reason]}</span>
                </div>
                <div className="text-xs text-muted-foreground">
                  {t.blocks.until} <RelativeTime date={b.expiresAt} /> · {t.blocks.level(b.level)}
                  {b.failures > 0 && ` · ${t.blocks.failures(b.failures)}`}
                  {b.services.length > 0 && ` · ${b.services.join(", ")}`}
                  {b.usernames.length > 0 && ` · ${b.usernames.slice(0, 3).join(", ")}`}
                  {b.note && ` · ${b.note}`}
                </div>
              </div>
              {b.active && (
                <Button size="sm" variant="outline" aria-label={t.blocks.liftLabel(b.ip)} onClick={() => lift.mutate({ id: b.id })} disabled={lift.isPending}>
                  {t.blocks.lift}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (ip.trim() && num(min) >= 1) add.mutate({ ip: ip.trim(), minutes: num(min), note: note.trim() || null });
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="ipb-ip">{t.blocks.addIp}</Label>
          <Input id="ipb-ip" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="203.0.113.7" className="w-52 font-mono" />
        </div>
        <NumField id="ipb-min" label={t.blocks.addMinutes} value={min} onChange={setMin} />
        <div className="space-y-1.5">
          <Label htmlFor="ipb-note">{t.blocks.addNote}</Label>
          <Input id="ipb-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} className="w-52" />
        </div>
        <Button type="submit" variant="outline" disabled={!ip.trim() || add.isPending} data-testid="sec-ipblock-add">
          {t.blocks.addGo}
        </Button>
      </form>
      {(add.error ?? lift.error) && <p className="text-sm text-destructive">{errorText(add.error ?? lift.error)}</p>}

      <h3 className="pt-2 text-sm font-semibold">{t.failures.title}</h3>
      {failures.data && failures.data.length === 0 && <p className="text-sm text-muted-foreground">{t.failures.empty}</p>}
      {failures.data && failures.data.length > 0 && (
        <ul className="space-y-1.5 text-sm" data-testid="sec-failures">
          {failures.data.map((f) => (
            <li key={f.ip} className="flex flex-wrap items-center gap-x-2">
              <code className="font-mono">{f.ip}</code>
              <span className="tabular-nums">{t.failures.count(f.failures)}</span>
              <span className="text-muted-foreground">{f.services.join(", ")}</span>
              <RelativeTime date={f.lastAt} className="text-muted-foreground" />
              {f.blocked && <Badge variant="destructive">{t.failures.blockedTag}</Badge>}
              {f.protected && <Badge variant="secondary">{t.failures.protectedTag}</Badge>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function PostscreenCard({ s, submit, save }: { s: MailSecuritySettings; submit: (p: Partial<MailSecuritySettings>) => void; save: ReturnType<typeof useSettingsForm>["save"] }) {
  const t = useT().mailsec.postscreen;
  const [allow, setAllow] = useState(s.postscreenAllow.join("\n"));
  const [deny, setDeny] = useState(s.postscreenDeny.join("\n"));
  const ta = "w-full rounded-lg border border-input bg-background/40 px-3 py-2 font-mono text-sm outline-none focus:border-ring";
  return (
    <Section icon={Mail} title={t.title} text={t.text} testId="sec-postscreen">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit({ postscreenAllow: lines(allow), postscreenDeny: lines(deny) });
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="ps-allow">{t.allow}</Label>
            <textarea id="ps-allow" value={allow} onChange={(e) => setAllow(e.target.value)} rows={4} className={ta} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ps-deny">{t.deny}</Label>
            <textarea id="ps-deny" value={deny} onChange={(e) => setDeny(e.target.value)} rows={4} className={ta} />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{t.hint}</p>
        <SaveRow pending={save.isPending} error={save.error} saved={save.isSuccess} label={t.save} />
      </form>
    </Section>
  );
}

function RelayForm({ r }: { r: MailRelaySettings }) {
  const t = useT().mailsec.relay;
  const utils = trpc.useUtils();
  const [on, setOn] = useState(r.enabled);
  const [host, setHost] = useState(r.host);
  const [port, setPort] = useState(String(r.port));
  const [sec, setSec] = useState<"starttls" | "tls">(r.security);
  const [user, setUser] = useState(r.username);
  const [pw, setPw] = useState("");
  const save = trpc.mail.relay.update.useMutation({ onSuccess: (v) => (utils.mail.relay.get.setData(undefined, v), setPw("")) });
  const test = trpc.mail.relay.test.useMutation();
  const p = num(port);
  const input = { host: host.trim().toLowerCase(), port: p, security: sec, username: user.trim(), password: pw ? pw : r.hasPassword ? null : user.trim() ? "" : null };
  const bad = Number.isNaN(p) || p < 1 || p > 65535 || (on && !input.host);
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!bad) save.mutate({ enabled: on, ...input, password: pw ? pw : null });
      }}
      data-testid="sec-relay-form"
    >
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">{t.enabled}</span>
        <Switch checked={on} onCheckedChange={setOn} label={t.enabled} data-testid="sec-relay-enabled" />
      </div>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <div className="space-y-1.5">
          <Label htmlFor="rl-host">{t.host}</Label>
          <Input id="rl-host" value={host} onChange={(e) => setHost(e.target.value)} placeholder="smtp.relay.example" autoCapitalize="none" spellCheck={false} />
        </div>
        <NumField id="rl-port" label={t.port} value={port} onChange={setPort} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="rl-sec">{t.security}</Label>
        <Select id="rl-sec" value={sec} onChange={(e) => setSec(e.target.value as "starttls" | "tls")}>
          <option value="starttls">{t.starttls}</option>
          <option value="tls">{t.tls}</option>
        </Select>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="rl-user">{t.username}</Label>
          <Input id="rl-user" value={user} onChange={(e) => setUser(e.target.value)} autoComplete="off" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="rl-pw">{t.password}</Label>
          <Input id="rl-pw" type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={r.hasPassword ? t.passwordKeep : ""} autoComplete="new-password" />
        </div>
      </div>
      {r.enabled && (
        <p className={cn("flex items-center gap-1.5 text-xs", r.applyError ? "text-destructive" : "text-success")} data-testid="sec-relay-state">
          {r.applyError ? <CircleAlert className="size-3.5" /> : <CheckCircle2 className="size-3.5" />}
          {r.applyError ? `${t.notApplied}: ${r.applyError}` : r.appliedAt ? t.applied : t.notApplied}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={bad || save.isPending} data-testid="sec-relay-save">
          {t.save}
        </Button>
        <Button type="button" variant="outline" disabled={bad || !input.host || test.isPending} onClick={() => test.mutate(input)} data-testid="sec-relay-test">
          {t.test}
        </Button>
        {save.error && <span className="text-sm text-destructive">{errorText(save.error)}</span>}
      </div>
      {test.data && (
        <p className={cn("text-sm", test.data.ok ? "text-success" : "text-destructive")} role="status" data-testid="sec-relay-result">
          {test.data.ok ? t.testOk : t.testFail(test.data.stage, test.data.error)}
        </p>
      )}
      {test.error && <p className="text-sm text-destructive">{errorText(test.error)}</p>}
    </form>
  );
}

function RelayCard() {
  const t = useT().mailsec.relay;
  const q = trpc.mail.relay.get.useQuery();
  return (
    <Section icon={Send} title={t.title} text={t.text} testId="sec-relay">
      {q.error ? <QueryError error={q.error} /> : !q.data ? <Skeleton className="h-40 w-full" /> : <RelayForm r={q.data} />}
    </Section>
  );
}

export function MailSecurityAdmin() {
  const { q, save, submit } = useSettingsForm();
  if (q.error) return <QueryError error={q.error} />;
  if (!q.data)
    return (
      <div className="space-y-4" aria-busy>
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  const s = q.data;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <LimitsCard s={s} submit={submit} save={save} />
      <BlockedSendersCard />
      <BruteForceCard s={s} submit={submit} save={save} />
      <IpBlocksCard />
      <PostscreenCard s={s} submit={submit} save={save} />
      <RelayCard />
    </div>
  );
}
