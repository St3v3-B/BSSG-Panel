"use client";
/** Discord-koppeling (client-id, secret, bot-token) met uitleg, redirect-URI en testknop. Wizard + Admin > Instellingen. */
import type { DiscordSettings, DiscordTestResult } from "@panel/api";
import { CheckCircle2, ChevronDown, CircleAlert, CircleDashed, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc";
import { CopyButton } from "@/app/_components/copy-button";
import { Button } from "@/app/_components/ui/button";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";

function ResultLine({ label, v }: { label: string; v: DiscordTestResult["oauth"] }) {
  const r = useT().setup.discord.result;
  const Icon = v === "ok" ? CheckCircle2 : v === "invalid" ? XCircle : v === "error" ? CircleAlert : CircleDashed;
  return (
    <li className={cn("flex items-center gap-2 text-sm", v === "ok" ? "text-success" : v === "skipped" ? "text-muted-foreground" : "text-destructive")}>
      <Icon className="size-4 shrink-0" aria-hidden /> <span className="font-medium">{label}:</span> {r[v]}
    </li>
  );
}

/**
 * @param onSaved  na opslaan (wizard: naar de volgende stap)
 * @param submitLabel  tekst van de opslaan-knop (wizard: "Volgende")
 */
export function DiscordForm({ onSaved, submitLabel, extraActions }: { onSaved?: (v: DiscordSettings) => void; submitLabel?: string; extraActions?: React.ReactNode }) {
  const t = useT().setup.discord;
  const utils = trpc.useUtils();
  const q = trpc.admin.settings.discord.useQuery();
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [bot, setBot] = useState("");
  const [removeBot, setRemoveBot] = useState(false);
  const [howOpen, setHowOpen] = useState(false);
  const [savedMsg, setSavedMsg] = useState(false);
  useEffect(() => {
    if (q.data) setClientId(q.data.clientId ?? "");
  }, [q.data]);
  const after = (v: DiscordSettings) => {
    utils.admin.settings.discord.setData(undefined, v);
    void utils.setup.status.invalidate();
    setSecret("");
    setBot("");
    setRemoveBot(false);
    setSavedMsg(true);
    onSaved?.(v);
  };
  const save = trpc.admin.settings.setDiscord.useMutation({ onSuccess: after });
  const clear = trpc.admin.settings.setDiscord.useMutation({ onSuccess: after });
  const test = trpc.admin.settings.testDiscord.useMutation();

  if (!q.data) return <Skeleton className="h-64 rounded-xl" />;
  const d = q.data;
  const id = clientId.trim();
  const sameApp = id === (d.clientId ?? "");
  const canSave = /^\d{15,21}$/.test(id) && (secret.trim().length >= 8 || (sameApp && d.clientSecretSet));
  const err = save.error ?? clear.error ?? test.error;

  return (
    <form
      className="space-y-5"
      data-testid="discord-form"
      onSubmit={(e) => {
        e.preventDefault();
        setSavedMsg(false);
        if (canSave) save.mutate({ clientId: id, ...(secret.trim() ? { clientSecret: secret.trim() } : {}), ...(removeBot ? { botToken: null } : bot.trim() ? { botToken: bot.trim() } : {}) });
      }}
    >
      <div className="rounded-lg border border-border bg-muted/30">
        <button type="button" className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-sm font-medium" aria-expanded={howOpen} onClick={() => setHowOpen(!howOpen)}>
          {t.howTitle}
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", howOpen && "rotate-180")} aria-hidden />
        </button>
        {howOpen && (
          <ol className="list-decimal space-y-1 border-t border-border px-3 py-3 pl-8 text-sm text-muted-foreground" data-testid="discord-how">
            {t.how.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        )}
      </div>

      <div className="space-y-1.5">
        <Label>{t.redirect}</Label>
        <div className="flex items-center gap-1 rounded-md border border-border bg-muted/40 px-3 py-2">
          <code className="min-w-0 flex-1 break-all font-mono text-sm" data-testid="discord-redirect">
            {d.redirectUri}
          </code>
          <CopyButton value={d.redirectUri} label={t.redirect} />
        </div>
      </div>

      {d.source === "env" && <p className="text-xs text-muted-foreground">{t.fromEnv}</p>}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="discord-client-id">{t.clientId}</Label>
          <Input id="discord-client-id" inputMode="numeric" autoComplete="off" spellCheck={false} value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="123456789012345678" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="discord-secret">{t.clientSecret}</Label>
          <Input id="discord-secret" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={sameApp && d.clientSecretSet ? t.secretKeep : ""} />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="discord-bot">{t.botToken}</Label>
        <Input id="discord-bot" type="password" autoComplete="off" value={bot} disabled={removeBot} onChange={(e) => setBot(e.target.value)} placeholder={d.botTokenSet ? t.botKeep : ""} />
        {d.botTokenSet && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" className="accent-primary" checked={removeBot} onChange={(e) => setRemoveBot(e.target.checked)} /> {t.botRemove}
          </label>
        )}
      </div>

      {test.data && (
        <ul className="space-y-1 rounded-lg border border-border bg-card/60 p-3" data-testid="discord-test-result" aria-live="polite">
          <ResultLine label={t.result.oauth} v={test.data.oauth} />
          <ResultLine label={t.result.bot} v={test.data.bot} />
          {test.data.botName && <li className="pl-6 text-xs text-muted-foreground">{t.botName(test.data.botName)}</li>}
        </ul>
      )}
      {err && <p className="text-sm text-destructive">{errorText(err)}</p>}
      {savedMsg && !onSaved && <p className="text-sm text-success" data-testid="discord-saved">{t.saved}</p>}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={!canSave || save.isPending} data-testid="discord-save">
          {save.isPending && <Spinner />} {submitLabel ?? t.save}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={test.isPending || (!id && !bot.trim() && !d.botTokenSet)}
          onClick={() => test.mutate({ ...(id ? { clientId: id } : {}), ...(secret.trim() ? { clientSecret: secret.trim() } : {}), ...(bot.trim() ? { botToken: bot.trim() } : {}) })}
          data-testid="discord-test"
        >
          {test.isPending && <Spinner />} {t.test}
        </Button>
        {d.source === "settings" && !onSaved && (
          <Button type="button" variant="ghost" className="text-muted-foreground" disabled={clear.isPending} onClick={() => clear.mutate({ clientId: null })}>
            {t.remove}
          </Button>
        )}
        {extraActions}
      </div>
    </form>
  );
}
