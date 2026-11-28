"use client";
/** Functies aan/uit. Wizard: kiezen en met "Volgende" opslaan; Admin > Instellingen: elke schakelaar slaat meteen op. */
import type { FeatureFlags, FeatureKey } from "@panel/api";
import { FEATURE_KEYS } from "@panel/api/schemas";
import { Archive, Database, Gamepad2, GitBranch, Globe, Mail, Radio, type LucideIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { Switch } from "@/app/_components/mail/primitives";
import { Button } from "@/app/_components/ui/button";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";

const ICON: Record<FeatureKey, LucideIcon> = { games: Gamepad2, websites: Globe, databases: Database, backups: Archive, gitDeploy: GitBranch, statusPages: Radio, mail: Mail };

export function FeaturesForm({ mode, onSaved, submitLabel, extraActions }: { mode: "wizard" | "settings"; onSaved?: (f: FeatureFlags) => void; submitLabel?: string; extraActions?: ReactNode }) {
  const t = useT().setup.features;
  const utils = trpc.useUtils();
  const q = trpc.admin.settings.features.useQuery();
  const [local, setLocal] = useState<FeatureFlags | null>(null);
  useEffect(() => {
    // Nieuwe installatie: mail standaard uit (vraagt poort 25 en een PTR-record).
    if (q.data && !local) setLocal(mode === "wizard" ? { ...q.data, mail: false } : q.data);
  }, [q.data, local, mode]);
  const save = trpc.admin.settings.setFeatures.useMutation({
    onSuccess: (f) => {
      utils.admin.settings.features.setData(undefined, f);
      void utils.setup.status.invalidate();
      setLocal(f);
      onSaved?.(f);
    },
  });
  if (!local) return <Skeleton className="h-80 rounded-xl" />;
  const toggle = (k: FeatureKey, v: boolean) => {
    const next = { ...local, [k]: v };
    setLocal(next);
    if (mode === "settings") save.mutate({ [k]: v });
  };
  return (
    <div className="space-y-4" data-testid="features-form">
      <ul className="grid gap-2 sm:grid-cols-2">
        {FEATURE_KEYS.map((k) => {
          const Icon = ICON[k];
          const on = local[k];
          return (
            <li key={k}>
              <label className={cn("flex h-full cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors", on ? "border-primary/40 bg-primary/5" : "border-border bg-card/50")}>
                <span className={cn("mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg", on ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground")}>
                  <Icon className="size-[18px]" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{t.items[k].label}</span>
                  <span className="block text-xs text-muted-foreground">{t.items[k].text}</span>
                </span>
                <Switch checked={on} onCheckedChange={(v) => toggle(k, v)} label={t.items[k].label} disabled={save.isPending && mode === "settings"} data-testid={`feature-${k}`} />
              </label>
            </li>
          );
        })}
      </ul>
      {save.error && <p className="text-sm text-destructive">{errorText(save.error)}</p>}
      {mode === "wizard" && (
        <div className="flex flex-wrap items-center gap-2">
          {extraActions}
          <Button onClick={() => save.mutate(local)} disabled={save.isPending} data-testid="features-save" className="ml-auto">
            {save.isPending && <Spinner />} {submitLabel}
          </Button>
        </div>
      )}
    </div>
  );
}
