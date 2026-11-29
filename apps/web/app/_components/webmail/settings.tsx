"use client";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { CalendarDays, Check, ImageIcon, KeyRound, Palmtree, PenLine, Settings2, Trash2, X, type LucideIcon } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Switch } from "@/app/_components/mail/primitives";
import { errorInfo } from "@/app/_lib/errors";
import { useLocale, useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { CalendarTab } from "./calendar";
import { EditorArea, Toolbar, useMailEditor } from "./editor";
import { AccountSecurity } from "./security";
import { THEME_ICONS, useWebmailTheme, type WebmailThemeChoice } from "./theme";
import { useToast } from "./toasts";
import { wm } from "./trpc";
import type { WebmailIdentity, WebmailMe } from "./types";

export type SettingsTab = "general" | "signatures" | "vacation" | "security" | "images" | "calendar";
const TABS: Array<[SettingsTab, LucideIcon]> = [
  ["general", Settings2],
  ["signatures", PenLine],
  ["vacation", Palmtree],
  ["security", KeyRound],
  ["images", ImageIcon],
  ["calendar", CalendarDays],
];

export function SettingsDialog({ open, onOpenChange, me, initialTab = "general" }: { open: boolean; onOpenChange: (v: boolean) => void; me: WebmailMe; initialTab?: SettingsTab }) {
  const t = useT();
  const s = t.webmail.settings;
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[55] animate-fade bg-black/50 backdrop-blur-sm" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed inset-0 z-[55] flex animate-rise flex-col overflow-hidden bg-popover text-popover-foreground shadow-pop outline-none md:inset-auto md:left-1/2 md:top-1/2 md:h-[min(680px,calc(100dvh-4rem))] md:w-[min(920px,calc(100vw-3rem))] md:-translate-x-1/2 md:-translate-y-1/2 md:flex-row md:rounded-2xl md:border md:border-border"
          data-testid="webmail-settings"
        >
          <aside className="shrink-0 border-b border-border bg-muted/30 pt-[env(safe-area-inset-top)] md:w-56 md:border-b-0 md:border-r md:pt-0">
            <div className="flex items-center justify-between px-4 py-3 md:px-5 md:py-5">
              <DialogPrimitive.Title className="text-lg font-semibold">{s.title}</DialogPrimitive.Title>
              <DialogPrimitive.Close aria-label={t.common.close} className="grid size-10 place-items-center rounded-lg text-muted-foreground hover:bg-accent md:hidden">
                <X className="size-5" />
              </DialogPrimitive.Close>
            </div>
            <div role="tablist" aria-orientation="vertical" aria-label={s.title} className="scrollbar-none flex gap-1 overflow-x-auto px-3 pb-3 md:flex-col md:px-3">
              {TABS.map(([k, Icon]) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={tab === k}
                  aria-controls={`wm-settings-${k}`}
                  onClick={() => setTab(k)}
                  className={cn("flex h-9 shrink-0 items-center gap-2.5 rounded-lg px-3 text-sm transition-colors", tab === k ? "bg-primary/12 font-semibold text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground")}
                  data-testid={`webmail-settings-tab-${k}`}
                >
                  <Icon aria-hidden className={cn("size-4", tab === k && "text-primary")} />
                  {s.tabs[k]}
                </button>
              ))}
            </div>
          </aside>
          <div id={`wm-settings-${tab}`} role="tabpanel" className="wm-scroll relative min-h-0 flex-1 overflow-y-auto px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-5 md:px-8 md:pt-7">
            <DialogPrimitive.Close aria-label={t.common.close} className="absolute right-3 top-3 hidden size-8 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground md:grid">
              <X className="size-4" />
            </DialogPrimitive.Close>
            {tab === "general" && <GeneralTab me={me} />}
            {tab === "signatures" && <SignaturesTab />}
            {tab === "vacation" && <VacationTab />}
            {tab === "security" && (
              <>
                <SecurityTab />
                <AccountSecurity />
              </>
            )}
            {tab === "images" && <ImagesTab />}
            {tab === "calendar" && <CalendarTab />}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="border-b border-border py-5 first:pt-0 last:border-0">
      <h3 className="text-sm font-semibold">{title}</h3>
      {hint && <p className="mt-0.5 text-sm text-muted-foreground">{hint}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Segmented<K extends string>({ value, options, onChange, label }: { value: K; options: Array<[K, string, LucideIcon?]>; onChange: (k: K) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap gap-1 rounded-xl bg-muted p-1">
      {options.map(([k, l, Icon]) => (
        <button
          key={k}
          type="button"
          role="radio"
          aria-checked={value === k}
          onClick={() => onChange(k)}
          className={cn("flex h-8 items-center gap-2 rounded-lg px-3 text-sm transition-[background-color,box-shadow]", value === k ? "bg-card font-medium shadow-sm" : "text-muted-foreground hover:text-foreground")}
          data-testid={`webmail-opt-${k}`}
        >
          {Icon && <Icon aria-hidden className="size-4" />}
          {l}
        </button>
      ))}
    </div>
  );
}

function useSettingsUpdate() {
  const utils = wm.useUtils();
  return wm.settings.update.useMutation({ onSuccess: (s) => utils.settings.get.setData(undefined, s) });
}

function GeneralTab({ me }: { me: WebmailMe }) {
  const t = useT().webmail.settings;
  const { locale, setLocale } = useLocale();
  const theme = useWebmailTheme();
  const settings = wm.settings.get.useQuery();
  const ids = wm.identities.list.useQuery();
  const upd = useSettingsUpdate();
  const d = settings.data;
  return (
    <div>
      <Section title={t.theme}>
        <Segmented<WebmailThemeChoice>
          label={t.theme}
          value={theme.choice}
          onChange={(c) => {
            theme.set(c);
            upd.mutate({ theme: c });
          }}
          options={[
            ["system", t.themeSystem, THEME_ICONS.system],
            ["light", t.themeLight, THEME_ICONS.light],
            ["dark", t.themeDark, THEME_ICONS.dark],
          ]}
        />
      </Section>
      <Section title={t.density}>
        <Segmented
          label={t.density}
          value={d?.density ?? "comfortable"}
          onChange={(density) => upd.mutate({ density })}
          options={[
            ["comfortable", t.densityComfortable],
            ["compact", t.densityCompact],
          ]}
        />
      </Section>
      <Section title={t.language}>
        <Segmented
          label={t.language}
          value={locale}
          onChange={(l) => {
            upd.mutate({ locale: l });
            setLocale(l);
          }}
          options={[
            ["nl", "Nederlands"],
            ["en", "English"],
          ]}
        />
      </Section>
      <Section title={t.conversation} hint={t.conversationHint}>
        <Switch checked={d?.conversationView ?? true} onCheckedChange={(v) => upd.mutate({ conversationView: v })} label={t.conversation} data-testid="webmail-conversation-toggle" />
      </Section>
      {(ids.data?.length ?? 0) > 1 && (
        <Section title={t.defaultFrom}>
          <select
            value={d?.defaultIdentity ?? me.address}
            onChange={(e) => upd.mutate({ defaultIdentity: e.target.value })}
            className="h-10 w-full max-w-md rounded-lg border border-input bg-background/50 px-3 text-sm"
            aria-label={t.defaultFrom}
          >
            {ids.data!.map((i) => (
              <option key={i.address} value={i.address}>
                {i.address}
              </option>
            ))}
          </select>
        </Section>
      )}
      <Section title={t.mailClients} hint={t.mailClientsHint}>
        <dl className="grid max-w-md grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-xl border border-border bg-muted/30 p-4 text-sm">
          <dt className="text-muted-foreground">{t.imap}</dt>
          <dd className="font-mono text-[13px]">{me.mailHostname}:993 · SSL/TLS</dd>
          <dt className="text-muted-foreground">{t.smtp}</dt>
          <dd className="font-mono text-[13px]">{me.mailHostname}:587 · STARTTLS</dd>
          <dt className="text-muted-foreground">@</dt>
          <dd className="font-mono text-[13px]">{me.address}</dd>
        </dl>
      </Section>
    </div>
  );
}

function SignaturesTab() {
  const ids = wm.identities.list.useQuery();
  if (!ids.data) return <div className="skeleton h-40 rounded-xl" />;
  return (
    <div className="space-y-6">
      {ids.data.map((i) => (
        <SignatureEditor key={i.address} identity={i} />
      ))}
    </div>
  );
}

function SignatureEditor({ identity }: { identity: WebmailIdentity }) {
  const t = useT().webmail.settings;
  const tc = useT().common;
  const toast = useToast();
  const utils = wm.useUtils();
  const settings = wm.settings.get.useQuery();
  const initial = settings.data?.signatures[identity.address] ?? identity.signatureHtml ?? "";
  const [html, setHtml] = useState(initial);
  const [dirty, setDirty] = useState(false);
  const save = wm.identities.setSignature.useMutation({
    onSuccess: () => {
      setDirty(false);
      void utils.identities.list.invalidate();
      void utils.settings.get.invalidate();
      toast.show({ text: t.signatureSaved, tone: "success" });
    },
  });
  const { editor, insertImages } = useMailEditor({
    initial,
    placeholder: t.noSignature,
    onChange: (h) => {
      setHtml(h);
      setDirty(true);
    },
    onFiles: () => {},
  });
  return (
    <section data-testid="webmail-signature">
      <h3 className="text-sm font-semibold">{t.signatureFor(identity.address)}</h3>
      <p className="mt-0.5 text-sm text-muted-foreground">{t.signatureHint}</p>
      <div className="mt-3 overflow-hidden rounded-xl border border-input bg-background/40 focus-within:border-ring focus-within:ring-4 focus-within:ring-ring/10">
        <div className="border-b border-border px-2 py-1">
          <Toolbar editor={editor} onPickImage={() => {
            const i = document.createElement("input");
            i.type = "file";
            i.accept = "image/*";
            i.onchange = () => insertImages([...(i.files ?? [])]);
            i.click();
          }} />
        </div>
        <div className="px-3 py-2 [&_.ProseMirror]:min-h-20">
          <EditorArea editor={editor} />
        </div>
      </div>
      <div className="mt-2.5 flex justify-end gap-2">
        {html && (
          <button type="button" onClick={() => (editor?.commands.clearContent(), save.mutate({ address: identity.address, html: null }))} className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground">
            <Trash2 className="size-4" />
            {tc.delete}
          </button>
        )}
        <button type="button" disabled={!dirty || save.isPending} onClick={() => save.mutate({ address: identity.address, html: html || null })} className="h-9 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:brightness-110 disabled:opacity-50" data-testid="webmail-signature-save">
          {tc.save}
        </button>
      </div>
    </section>
  );
}

function VacationTab() {
  const t = useT().webmail.settings;
  const tc = useT().common;
  const toast = useToast();
  const id = useId();
  const q = wm.vacation.get.useQuery();
  const utils = wm.useUtils();
  const [v, setV] = useState(q.data);
  useEffect(() => {
    if (q.data && !v) setV(q.data);
  }, [q.data, v]);
  const save = wm.vacation.set.useMutation({
    onSuccess: () => {
      void utils.vacation.get.invalidate();
      toast.show({ text: t.vacationSaved, tone: "success" });
    },
  });
  if (!v) return <div className="skeleton h-60 rounded-xl" />;
  const badOrder = !!v.fromDate && !!v.toDate && v.fromDate > v.toDate;
  const input = "h-10 w-full rounded-lg border border-input bg-background/50 px-3 text-sm outline-none focus:border-ring focus:ring-4 focus:ring-ring/10";
  return (
    <form
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!badOrder) save.mutate(v);
      }}
      data-testid="webmail-vacation"
    >
      <div className={cn("flex items-start gap-4 rounded-2xl border p-4 transition-colors", v.enabled ? "border-success/40 bg-success/8" : "border-border bg-muted/30")}>
        <Palmtree aria-hidden className={cn("mt-0.5 size-6 shrink-0", v.enabled ? "text-success" : "text-muted-foreground")} />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{v.enabled ? t.vacationActive : t.vacationOn}</p>
          <p className="text-sm text-muted-foreground">{t.vacationHint}</p>
        </div>
        <Switch checked={v.enabled} onCheckedChange={(enabled) => setV({ ...v, enabled })} label={t.vacationOn} size="lg" data-testid="webmail-vacation-toggle" />
      </div>
      <fieldset disabled={!v.enabled} className="space-y-4 transition-opacity disabled:opacity-55">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor={`${id}-from`} className="text-sm font-medium">
              {t.vacationFrom}
            </label>
            <input id={`${id}-from`} type="date" value={v.fromDate ?? ""} onChange={(e) => setV({ ...v, fromDate: e.target.value || null })} className={input} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor={`${id}-to`} className="text-sm font-medium">
              {t.vacationTo}
            </label>
            <input id={`${id}-to`} type="date" value={v.toDate ?? ""} onChange={(e) => setV({ ...v, toDate: e.target.value || null })} className={input} aria-invalid={badOrder} />
          </div>
        </div>
        {badOrder && <p className="text-sm text-destructive">{t.vacationDateOrder}</p>}
        <div className="space-y-1.5">
          <label htmlFor={`${id}-subj`} className="text-sm font-medium">
            {t.vacationSubject}
          </label>
          <input id={`${id}-subj`} value={v.subject} onChange={(e) => setV({ ...v, subject: e.target.value })} placeholder={t.vacationSubjectPlaceholder} maxLength={200} className={input} data-testid="webmail-vacation-subject" />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`${id}-body`} className="text-sm font-medium">
            {t.vacationBody}
          </label>
          <textarea id={`${id}-body`} value={v.body} onChange={(e) => setV({ ...v, body: e.target.value })} placeholder={t.vacationBodyPlaceholder} rows={7} maxLength={10_000} className={cn(input, "h-auto py-2.5 leading-relaxed")} data-testid="webmail-vacation-body" />
        </div>
      </fieldset>
      <div className="flex justify-end">
        <button type="submit" disabled={save.isPending || badOrder} className="h-10 rounded-lg bg-primary px-5 text-sm font-medium text-primary-foreground hover:brightness-110 disabled:opacity-50" data-testid="webmail-vacation-save">
          {tc.save}
        </button>
      </div>
    </form>
  );
}

function SecurityTab() {
  const w = useT().webmail;
  const t = w.settings;
  const id = useId();
  const [cur, setCur] = useState("");
  const [n1, setN1] = useState("");
  const [n2, setN2] = useState("");
  const [done, setDone] = useState<number | null>(null);
  const change = wm.account.changePassword.useMutation({
    onSuccess: (r) => {
      setDone(r.otherSessionsRevoked);
      setCur("");
      setN1("");
      setN2("");
    },
  });
  const short = n1.length > 0 && n1.length < 12;
  const mismatch = n2.length > 0 && n1 !== n2;
  const e = change.error ? errorInfo(change.error) : null;
  const input = "h-10 w-full rounded-lg border border-input bg-background/50 px-3 text-sm outline-none focus:border-ring focus:ring-4 focus:ring-ring/10 aria-invalid:border-destructive";
  return (
    <form
      className="max-w-md space-y-4"
      onSubmit={(ev) => {
        ev.preventDefault();
        setDone(null);
        if (!cur || n1.length < 12 || n1 !== n2) return;
        change.mutate({ currentPassword: cur, newPassword: n1 });
      }}
      data-testid="webmail-password"
    >
      <p className="text-sm text-muted-foreground">{t.passwordHint}</p>
      <input type="text" autoComplete="username" hidden readOnly />
      <div className="space-y-1.5">
        <label htmlFor={`${id}-c`} className="text-sm font-medium">
          {t.currentPassword}
        </label>
        <input id={`${id}-c`} type="password" autoComplete="current-password" value={cur} onChange={(ev) => setCur(ev.target.value)} className={input} aria-invalid={e?.message === "INVALID_PASSWORD"} data-testid="webmail-pw-current" />
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${id}-n`} className="text-sm font-medium">
          {t.newPassword}
        </label>
        <input id={`${id}-n`} type="password" autoComplete="new-password" value={n1} onChange={(ev) => setN1(ev.target.value)} className={input} aria-invalid={short} data-testid="webmail-pw-new" />
        {short && <p className="text-xs text-destructive">{t.passwordShort}</p>}
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${id}-r`} className="text-sm font-medium">
          {t.repeatPassword}
        </label>
        <input id={`${id}-r`} type="password" autoComplete="new-password" value={n2} onChange={(ev) => setN2(ev.target.value)} className={input} aria-invalid={mismatch} data-testid="webmail-pw-repeat" />
        {mismatch && <p className="text-xs text-destructive">{t.passwordMismatch}</p>}
      </div>
      {e && (
        <p role="alert" className="text-sm text-destructive">
          {e.message === "INVALID_PASSWORD" ? t.passwordWrong : e.message === "TOO_MANY_ATTEMPTS" ? w.login.tooMany : w.actions.failed}
        </p>
      )}
      {done != null && (
        <p role="status" className="flex items-center gap-2 text-sm text-success" data-testid="webmail-pw-done">
          <Check className="size-4" />
          {t.passwordChanged(done)}
        </p>
      )}
      <button type="submit" disabled={change.isPending || !cur || n1.length < 12 || n1 !== n2} className="h-10 rounded-lg bg-primary px-5 text-sm font-medium text-primary-foreground hover:brightness-110 disabled:opacity-50" data-testid="webmail-pw-submit">
        {t.changePassword}
      </button>
    </form>
  );
}

function ImagesTab() {
  const t = useT().webmail.settings;
  const settings = wm.settings.get.useQuery();
  const upd = useSettingsUpdate();
  const [v, setV] = useState("");
  const [bad, setBad] = useState(false);
  const list = settings.data?.externalImagesAllowlist ?? [];
  const valid = (s: string) => /^([a-z0-9_+.-]+@)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s);
  return (
    <div data-testid="webmail-images">
      <h3 className="text-sm font-semibold">{t.imagesTitle}</h3>
      <p className="mt-0.5 text-sm text-muted-foreground">{t.imagesHint}</p>
      <form
        className="mt-4 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const s = v.trim().toLowerCase();
          if (!valid(s)) return setBad(true);
          setBad(false);
          setV("");
          if (!list.includes(s)) upd.mutate({ externalImagesAllowlist: [...list, s] });
        }}
      >
        <input
          value={v}
          onChange={(e) => (setV(e.target.value), setBad(false))}
          placeholder={t.imagesAddPlaceholder}
          aria-label={t.imagesAdd}
          aria-invalid={bad}
          className="h-10 min-w-0 flex-1 rounded-lg border border-input bg-background/50 px-3 text-sm outline-none focus:border-ring focus:ring-4 focus:ring-ring/10 aria-invalid:border-destructive"
          data-testid="webmail-images-input"
        />
        <button type="submit" className="h-10 shrink-0 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground hover:brightness-110">
          {t.imagesAdd}
        </button>
      </form>
      {bad && <p className="mt-1.5 text-xs text-destructive">{t.imagesInvalid}</p>}
      {list.length === 0 ? (
        <p className="mt-6 rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">{t.imagesEmpty}</p>
      ) : (
        <ul className="mt-4 divide-y divide-border overflow-hidden rounded-xl border border-border">
          {list.map((e) => (
            <li key={e} className="flex items-center gap-3 px-4 py-2.5 text-sm" data-testid="webmail-images-entry">
              <ImageIcon aria-hidden className="size-4 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{e}</span>
              <button type="button" onClick={() => upd.mutate({ externalImagesAllowlist: list.filter((x) => x !== e) })} aria-label={t.imagesRemove(e)} className="grid size-8 place-items-center rounded-lg text-muted-foreground hover:bg-destructive/10 hover:text-destructive">
                <Trash2 className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
