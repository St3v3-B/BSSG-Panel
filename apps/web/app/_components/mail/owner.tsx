"use client";
/** Admin: eigenaar van een maildomein kiezen (klant met mailquota) of terug naar de beheerder. */
import { Search, UserRound } from "lucide-react";
import { useState } from "react";
import type { MailDomain } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { FormDialog } from "./forms";

export function OwnerDialog({ domain, onClose }: { domain: MailDomain; onClose: () => void }) {
  const t = useT().mail.owner;
  const utils = trpc.useUtils();
  const [search, setSearch] = useState("");
  const [pick, setPick] = useState<{ id: number; name: string } | null>(domain.owner);
  const users = trpc.admin.users.list.useQuery({ limit: 20, search: search.trim() || undefined }, { placeholderData: (prev) => prev });
  const update = trpc.mail.domains.update.useMutation({
    onSuccess: () => {
      void utils.mail.domains.get.invalidate({ id: domain.id });
      void utils.mail.domains.list.invalidate();
      void utils.mail.quotas.get.invalidate();
      onClose();
    },
  });
  const opt = (id: number | null, label: string, sub?: string) => {
    const on = (pick?.id ?? null) === id;
    return (
      <li key={id ?? "admin"}>
        <button
          type="button"
          onClick={() => setPick(id === null ? null : { id, name: label })}
          className={cn("flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors", on ? "bg-primary/12 text-foreground ring-1 ring-primary/30" : "hover:bg-muted")}
          aria-pressed={on}
          data-testid="owner-option"
        >
          <span className={cn("grid size-7 shrink-0 place-items-center rounded-full", on ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground")}>
            <UserRound className="size-3.5" aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{label}</span>
            {sub && <span className="block truncate font-mono text-xs text-muted-foreground">{sub}</span>}
          </span>
        </button>
      </li>
    );
  };
  return (
    <FormDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t.title(domain.domain)}
      description={t.text}
      submitLabel={t.save}
      pending={update.isPending}
      error={update.error}
      disabled={(pick?.id ?? null) === domain.ownerUserId}
      onSubmit={() => update.mutate({ id: domain.id, ownerUserId: pick?.id ?? null })}
      testId="owner-dialog"
    >
      <div className="space-y-1.5">
        <Label htmlFor="owner-search">{t.search}</Label>
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input id="owner-search" type="search" value={search} onChange={(e) => setSearch(e.target.value)} className="pl-9" autoComplete="off" />
        </div>
      </div>
      <ul className="max-h-64 space-y-1 overflow-y-auto">
        {opt(null, t.none, t.noneHint)}
        {(users.data?.items ?? []).map((u) => opt(u.id, u.name ?? `#${u.id}`, u.discordId))}
      </ul>
      <p className="text-xs text-muted-foreground">{t.quotaHint}</p>
    </FormDialog>
  );
}
