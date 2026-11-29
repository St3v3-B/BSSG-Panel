"use client";
import { Timer, X } from "lucide-react";
import { useState } from "react";
import type { RestartCountdownConfig, ServerDetail } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Button } from "@/app/_components/ui/button";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatDate } from "@/app/_lib/format";
import { useLocale, useT } from "@/app/_lib/i18n";

export const DEFAULT_WARNINGS = "600, 300, 60, 10";

/** "600, 300, 60" → [600, 300, 60]; null als het niet klopt (1-10 verschillende hele getallen 1..3600). */
export function parseWarnings(v: string): number[] | null {
  const parts = v.split(/[\s,;]+/).filter(Boolean);
  if (parts.length < 1 || parts.length > 10 || parts.some((p) => !/^\d+$/.test(p))) return null;
  const n = parts.map(Number);
  if (n.some((x) => x < 1 || x > 3600) || new Set(n).size !== n.length) return null;
  return n.sort((a, b) => b - a);
}

const UNITS = { nl: { m: ["minuut", "minuten"], s: ["seconde", "seconden"] }, en: { m: ["minute", "minutes"], s: ["second", "seconds"] } } as const;
/** Zelfde opmaak als de server (countdown.ts), voor het voorbeeld. */
export function previewText(message: string | null, language: "nl" | "en", sec: number): string {
  const u = UNITS[language];
  const time = sec >= 60 && sec % 60 === 0 ? `${sec / 60} ${u.m[sec === 60 ? 0 : 1]}` : `${sec} ${u.s[sec === 1 ? 0 : 1]}`;
  const tpl = message?.trim() || (language === "nl" ? "De server herstart over {time}." : "The server restarts in {time}.");
  return tpl.includes("{time}") ? tpl.replaceAll("{time}", time) : `${tpl} (${time})`;
}

/** Velden voor de aftelinstellingen (knop en schema-formulier). */
export function CountdownFields({ id, value, onChange }: { id: string; value: { warnings: string; message: string; language: "nl" | "en"; onlyWithPlayers: boolean }; onChange: (v: { warnings: string; message: string; language: "nl" | "en"; onlyWithPlayers: boolean }) => void }) {
  const c = useT().mcx.countdown;
  const parsed = parseWarnings(value.warnings);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1 sm:col-span-2">
        <Label htmlFor={`${id}-warnings`}>{c.warnings}</Label>
        <Input id={`${id}-warnings`} className="font-mono" value={value.warnings} onChange={(e) => onChange({ ...value, warnings: e.target.value })} aria-invalid={!parsed || undefined} />
        <p className={parsed ? "text-xs text-muted-foreground" : "text-xs text-destructive"}>{parsed ? c.warningsHint : c.warningsInvalid}</p>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-lang`}>{c.language}</Label>
        <Select id={`${id}-lang`} value={value.language} onChange={(e) => onChange({ ...value, language: e.target.value as "nl" | "en" })}>
          <option value="nl">{c.languageNl}</option>
          <option value="en">{c.languageEn}</option>
        </Select>
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-msg`}>{c.message}</Label>
        <Input id={`${id}-msg`} value={value.message} maxLength={200} placeholder={c.messagePlaceholder} onChange={(e) => onChange({ ...value, message: e.target.value })} />
      </div>
      <p className="text-xs text-muted-foreground sm:col-span-2">{c.messageHint}</p>
      {parsed && <p className="text-xs sm:col-span-2" data-testid={`${id}-preview`}>{c.preview(previewText(value.message, value.language, parsed[0]!))}</p>}
      <label className="flex items-center gap-2 text-sm sm:col-span-2">
        <Checkbox checked={value.onlyWithPlayers} onChange={(e) => onChange({ ...value, onlyWithPlayers: e.target.checked })} /> {c.onlyWithPlayers}
      </label>
    </div>
  );
}

export const toConfig = (v: { warnings: string; message: string; language: "nl" | "en"; onlyWithPlayers: boolean }): RestartCountdownConfig | null => {
  const w = parseWarnings(v.warnings);
  return w ? { warnings: w, message: v.message.trim() || null, language: v.language, onlyWithPlayers: v.onlyWithPlayers } : null;
};

/** Knop "Herstart met aftellen" met dialoog. */
export function RestartCountdownButton({ server }: { server: ServerDetail }) {
  const t = useT();
  const c = t.mcx.countdown;
  const utils = trpc.useUtils();
  const [open, setOpen] = useState(false);
  const { locale } = useLocale();
  const [form, setForm] = useState({ warnings: DEFAULT_WARNINGS, message: "", language: locale as "nl" | "en", onlyWithPlayers: true });
  const [immediate, setImmediate] = useState(false);
  const start = trpc.restarts.start.useMutation({
    onSuccess: (st) => {
      void utils.restarts.status.invalidate({ uuid: server.uuid });
      setImmediate(st === null);
      if (st) setOpen(false);
    },
  });
  const cfg = toConfig(form);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => (start.reset(), setImmediate(false), setOpen(true))} data-testid="countdown-open">
        <Timer /> {c.button}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent closeLabel={t.common.close}>
          <DialogTitle className="text-base font-semibold">{c.dialogTitle}</DialogTitle>
          <DialogDescription className="mb-4 text-sm text-muted-foreground">{c.dialogText}</DialogDescription>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (cfg) start.mutate({ uuid: server.uuid, countdown: cfg });
            }}
          >
            <CountdownFields id="cd" value={form} onChange={setForm} />
            {server.templateSlug === "velocity" && <p className="text-xs text-muted-foreground">{c.velocityNote}</p>}
            {start.error && <p className="text-sm text-destructive" role="alert">{errorText(start.error)}</p>}
            {immediate && <p className="text-sm text-success" role="status">{c.immediate}</p>}
            <div className="flex gap-2">
              <Button type="submit" disabled={!cfg || start.isPending}>
                {start.isPending ? <Spinner /> : <Timer />} {c.start}
              </Button>
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                {immediate ? t.common.close : t.common.cancel}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Melding met de lopende aftelling en een annuleerknop (wie `power` heeft). */
export function RestartCountdownBanner({ server }: { server: ServerDetail }) {
  const c = useT().mcx.countdown;
  const utils = trpc.useUtils();
  const st = trpc.restarts.status.useQuery({ uuid: server.uuid }, { refetchInterval: (q) => (q.state.data ? 5_000 : 30_000) });
  const cancel = trpc.restarts.cancel.useMutation({ onSettled: () => void utils.restarts.status.invalidate({ uuid: server.uuid }) });
  if (!st.data) return null;
  const d = st.data;
  return (
    <Alert variant="warning" data-testid="countdown-banner">
      <Timer />
      <div className="flex-1">
        <AlertTitle>{c.running(formatDate(d.restartAt))}</AlertTitle>
        <AlertDescription>
          {[d.nextWarningAt ? c.nextWarning(formatDate(d.nextWarningAt)) : null, d.scheduleId ? c.byschedule : null].filter(Boolean).join(" · ")}
          {cancel.error && <span className="block text-destructive">{errorText(cancel.error)}</span>}
        </AlertDescription>
      </div>
      {server.permissions.includes("power") && (
        <Button size="sm" variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate({ uuid: server.uuid })}>
          {cancel.isPending ? <Spinner /> : <X />} {c.cancel}
        </Button>
      )}
    </Alert>
  );
}
