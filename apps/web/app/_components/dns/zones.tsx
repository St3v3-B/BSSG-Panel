"use client";
/** Eigen DNS: lijst van zones, nameservers en een zone toevoegen (pagina /dns). Zie docs/dns.md. */
import { ActivationBadge, activationPoll } from "@/app/_components/domains/activation";
import { Globe, Lock, Plus, Server, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { DnsNameserver, DnsZone } from "@panel/api";
import { isZoneName } from "@panel/api/dns-util";
import { trpc } from "@/lib/trpc";
import { PageHeader } from "@/app/_components/page-header";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Badge, type BadgeVariant } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { EmptyState } from "@/app/_components/ui/empty-state";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { CopyPill } from "@/app/_components/mail/primitives";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

export const zoneStatusVariant = (s: DnsZone["status"]): BadgeVariant => (s === "active" ? "success" : s === "error" ? "destructive" : "warning");
export const checkVariant = (s: "ok" | "warning" | "error"): BadgeVariant => (s === "ok" ? "success" : s === "warning" ? "warning" : "destructive");

/** De nameservers (hostnaam + IP's) met kopieerknoppen. */
export function NameserverList({ nameservers, testId }: { nameservers: DnsNameserver[]; testId?: string }) {
  const t = useT().ownDns;
  return (
    <ul className="divide-y divide-border rounded-xl border border-border" data-testid={testId}>
      {nameservers.map((n) => (
        <li key={n.hostname} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5">
          <Server className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <code className="min-w-0 flex-1 break-all font-mono text-sm">{n.hostname}</code>
          <span className="text-xs text-muted-foreground">{[n.ipv4, n.ipv6].filter(Boolean).join(" · ")}</span>
          <Badge variant={n.role === "primary" ? "default" : "secondary"}>{t.admin.role[n.role]}</Badge>
          <CopyPill value={n.hostname} label={n.hostname} className="max-sm:[&>span]:sr-only" />
        </li>
      ))}
    </ul>
  );
}

export function DnsZonesView() {
  const t = useT().ownDns;
  const tShared = useT().sharing.zone;
  useDocumentTitle(t.docTitle);
  const status = trpc.dns.status.useQuery();
  const access = status.data?.access ?? null;
  // Zonder toegang en zonder zones: alleen de melding (geen lijst, geen formulier).
  const noAccess = !!access && !access.allowed && !access.hasZones;
  const enabled = status.data?.enabled === true && !noAccess;
  // Zolang een zone op DNS wacht: verversen (de taak op de server verifieert hem vanzelf).
  const zones = trpc.dns.zones.list.useQuery(undefined, { enabled, refetchInterval: (query) => activationPoll(query.state.data?.map((z) => ({ ...z, verifiedAt: z.status === "pending_verification" ? null : undefined }))) });
  const [adding, setAdding] = useState(false);
  const canCreate = enabled && access?.allowed !== false;
  return (
    <>
      <PageHeader
        title={t.title}
        description={t.description}
        actions={
          canCreate ? (
            <Button onClick={() => setAdding(true)} data-testid="dns-add-zone">
              <Plus aria-hidden /> {t.create.title}
            </Button>
          ) : undefined
        }
      />
      {canCreate && <CreateZoneDialog open={adding} onOpenChange={setAdding} limit={access?.limit ?? null} used={access?.zones ?? 0} />}
      {status.isLoading && <Skeleton className="h-40 rounded-xl" />}
      {noAccess && (
        <EmptyState icon={Lock} title={t.access.noAccessTitle} data-testid="dns-no-access">
          {t.access.noAccessText}
        </EmptyState>
      )}
      {status.data && !status.data.enabled && (
        <EmptyState icon={Globe} title={t.title} data-testid="dns-disabled">
          {t.disabled}
        </EmptyState>
      )}
      {enabled && (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <section aria-labelledby="dns-zones-heading" className="min-w-0 space-y-3">
            <h2 id="dns-zones-heading" className="sr-only">
              {t.title}
            </h2>
            {access && !access.allowed && (
              <Alert variant="warning" data-testid="dns-access-lost">
                <TriangleAlert aria-hidden />
                <div>
                  <AlertTitle>{t.access.lostTitle}</AlertTitle>
                  <AlertDescription className="text-foreground/80">{t.access.lostText}</AlertDescription>
                </div>
              </Alert>
            )}
            {zones.isLoading && <Skeleton className="h-32 rounded-xl" />}
            {zones.error && <p className="text-sm text-destructive">{errorText(zones.error)}</p>}
            {zones.data && zones.data.length === 0 && (
              <EmptyState icon={Globe} title={t.empty} data-testid="dns-empty">
                {t.emptyText}
              </EmptyState>
            )}
            {zones.data && zones.data.length > 0 && (
              <ul className="space-y-2" data-testid="dns-zone-list">
                {zones.data.map((z) => (
                  <li key={z.id}>
                    <Link
                      href={`/dns/${z.id}`}
                      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-border bg-card px-4 py-3 shadow-card outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring/50"
                      data-testid={`dns-zone-${z.name}`}
                    >
                      <Globe className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1 truncate font-medium">{z.name}</span>
                      {z.status === "pending_verification" ? <ActivationBadge item={{ ...z, verifiedAt: null }} /> : <Badge variant={zoneStatusVariant(z.status)}>{t.status[z.status]}</Badge>}
                      {z.lastCheckStatus && <Badge variant={checkVariant(z.lastCheckStatus)}>{t.checkStatus[z.lastCheckStatus]}</Badge>}
                      {z.readOnly && <Badge variant="secondary">{t.access.readOnlyBadge}</Badge>}
                      {z.shared && <Badge variant="info">{tShared.sharedBadge}</Badge>}
                      {z.conflicts > 0 && (
                        <Badge variant="warning">
                          <TriangleAlert aria-hidden /> {t.list.conflicts(z.conflicts)}
                        </Badge>
                      )}
                      {z.role !== "owner" && <span className="w-full text-xs text-muted-foreground sm:w-auto">{t.role[z.role]}{z.ownerName ? ` · ${z.ownerName}` : ""}</span>}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <div className="min-w-0 space-y-6">
            {(status.data?.nameservers.length ?? 0) > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">{t.nameserversTitle}</CardTitle>
                </CardHeader>
                <CardContent>
                  <NameserverList nameservers={status.data?.nameservers ?? []} testId="dns-nameservers" />
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function CreateZoneDialog({ open, onOpenChange, limit, used }: { open: boolean; onOpenChange: (o: boolean) => void; limit: number | null; used: number }) {
  const t = useT().ownDns;
  const c = useT().common;
  const router = useRouter();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const [name, setName] = useState("");
  const [owner, setOwner] = useState("");
  const create = trpc.dns.zones.create.useMutation({
    onSuccess: (z) => {
      void utils.dns.zones.list.invalidate();
      router.push(`/dns/${z.id}`);
    },
  });
  const valid = isZoneName(name);
  const ownerId = owner.trim() && /^\d+$/.test(owner.trim()) ? Number(owner.trim()) : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={c.close} data-testid="dns-add-zone-dialog">
        <DialogTitle className="text-lg font-semibold">{t.create.title}</DialogTitle>
        <DialogDescription className="mt-1 text-sm text-muted-foreground">{t.create.hint}</DialogDescription>
        {limit !== null && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="dns-zone-limit">
            {t.access.usage(used, limit)}
          </p>
        )}
        <form
          className="mt-4 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) create.mutate({ name, ownerUserId: ownerId });
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="dns-new-name">{t.create.name}</Label>
            <Input id="dns-new-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t.create.placeholder} autoComplete="off" spellCheck={false} inputMode="url" aria-invalid={(name !== "" && !valid) || undefined} data-testid="dns-new-name" />
          </div>
          {me.data?.isAdmin && (
            <div className="space-y-1.5">
              <Label htmlFor="dns-new-owner">{t.create.owner}</Label>
              <Input id="dns-new-owner" value={owner} onChange={(e) => setOwner(e.target.value)} inputMode="numeric" className="w-40" />
            </div>
          )}
          {create.error && (
            <p className="text-sm text-destructive" role="alert">
              {errorText(create.error)}
            </p>
          )}
          <Button type="submit" disabled={!valid || create.isPending || (limit !== null && used >= limit && !ownerId)} data-testid="dns-new-submit">
            {create.isPending && <Spinner />} {t.create.submit}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
