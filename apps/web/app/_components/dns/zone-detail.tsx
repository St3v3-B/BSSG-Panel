"use client";
/** Eén zone op eigen DNS (pagina /dns/[id]): records, nameservers en DNSSEC, importeren/exporteren, activiteit. */
import { ActivationBadge, ActivationInfo } from "@/app/_components/domains/activation";
import { ArrowLeft, Download, FileUp, History, KeyRound, ListTree, LogOut, Pencil, Plus, RefreshCw, ShieldCheck, Trash2, TriangleAlert, Users } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import type { DnsRrset, DnsZoneCheck, DnsZoneDetail } from "@panel/api";
import { DNS_TTL_CHOICES } from "@panel/api/dns-util";
import { trpc } from "@/lib/trpc";
import { PageHeader } from "@/app/_components/page-header";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { CopyPill, CopyValue, RelativeTime, TabPanel, Tabs, type TabDef } from "@/app/_components/mail/primitives";
import { useDocumentTitle } from "@/app/_hooks/use-document-title";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { checkVariant, NameserverList, zoneStatusVariant } from "./zones";
import { RecordDialog } from "./record-dialog";
import { ShareTab } from "./share-tab";
import { ZoneMailButton } from "@/app/_components/mail/domain-suggestions";

type Tab = "records" | "setup" | "transfer" | "share" | "activity";

export function DnsZoneView({ id }: { id: number }) {
  const t = useT().ownDns;
  const tShare = useT().sharing;
  // Wacht de zone op DNS, dan af en toe verversen: de taak op de server verifieert hem vanzelf.
  const q = trpc.dns.zones.get.useQuery({ id }, { refetchInterval: (query) => (query.state.data?.status === "pending_verification" ? 30_000 : false) });
  const utils = trpc.useUtils();
  const [tab, setTab] = useState<Tab>("records");
  useDocumentTitle(q.data ? `${q.data.name} · ${t.docTitle}` : t.docTitle);
  const setData = (z: DnsZoneDetail) => utils.dns.zones.get.setData({ id }, z);
  if (q.error)
    return (
      <>
        <BackLink />
        <p className="mt-4 text-sm text-destructive" role="alert">
          {errorText(q.error)}
        </p>
      </>
    );
  if (!q.data) return <Skeleton className="h-64 rounded-xl" />;
  const z = q.data;
  const tabs: TabDef<Tab>[] = [
    { key: "records", label: t.tabs.records, icon: ListTree, count: z.rrsets.length },
    // Alleen-lezen (eigenaar zonder toegang): de tabs blijven om te kijken, exporteren en (eigenaar) te verwijderen.
    // Alleen lezen (lid met `read`) ziet nameservers, de controle en de export, zonder iets te wijzigen.
    ...(z.permissions.records || z.role === "viewer" || (z.readOnly && z.role !== "mail") ? [{ key: "setup" as const, label: t.tabs.setup, icon: ShieldCheck }, { key: "transfer" as const, label: t.tabs.transfer, icon: FileUp }] : []),
    ...(z.permissions.share ? [{ key: "share" as const, label: tShare.zone.tab, icon: Users }] : []),
    ...(z.permissions.manage || (z.readOnly && z.permissions.delete) ? [{ key: "activity" as const, label: t.tabs.activity, icon: History }] : []),
  ];
  return (
    <>
      <BackLink />
      <PageHeader
        title={<span className="break-all">{z.name}</span>}
        actions={<ZoneMailButton zone={z} />}
        description={
          <span className="flex flex-wrap items-center gap-2">
            {z.status === "pending_verification" ? (
              <ActivationBadge item={{ ...z, verifiedAt: null }} />
            ) : (
              <Badge variant={zoneStatusVariant(z.status)} data-testid="dns-zone-status">
                {t.status[z.status]}
              </Badge>
            )}
            {z.role !== "owner" && <Badge variant="secondary">{t.role[z.role]}</Badge>}
            {z.shared && (
              <Badge variant="info" title={tShare.zone.sharedWithYou(z.ownerName)}>
                {tShare.zone.sharedBadge}
              </Badge>
            )}
            {z.dnssec && z.status === "active" && (
              <Badge variant="info">
                <KeyRound aria-hidden /> DNSSEC
              </Badge>
            )}
            {z.serial !== null && <span className="text-xs text-muted-foreground">SOA {z.serial}</span>}
          </span>
        }
      />
      {z.shared && <LeaveZone z={z} />}
      {z.readOnly && (
        <Alert variant="warning" className="mb-4" data-testid="dns-zone-readonly">
          <TriangleAlert aria-hidden />
          <div>
            <AlertTitle>{t.access.readOnlyTitle}</AlertTitle>
            <AlertDescription className="text-foreground/80">{z.role === "owner" ? t.access.readOnlyOwner : t.access.readOnlyOther}</AlertDescription>
          </div>
        </Alert>
      )}
      {z.syncError && (
        <Alert variant="warning" className="mb-4">
          <TriangleAlert aria-hidden />
          <AlertDescription className="break-words">{z.syncError}</AlertDescription>
        </Alert>
      )}
      {z.status === "pending_verification" ? (
        <VerifyCard z={z} onDone={setData} />
      ) : (
        <div className="space-y-4">
          <Tabs tabs={tabs} value={tab} onChange={setTab} label={z.name} idBase="dns-zone" />
          <TabPanel idBase="dns-zone" k={tab}>
            {tab === "records" && <RecordsTab z={z} onChange={setData} />}
            {tab === "setup" && <SetupTab z={z} onChange={setData} />}
            {tab === "transfer" && <TransferTab z={z} />}
            {tab === "share" && <ShareTab zoneId={z.id} readOnly={z.readOnly} />}
            {tab === "activity" && <ActivityTab id={z.id} />}
          </TabPanel>
        </div>
      )}
    </>
  );
}

/** Lid via Delen: "Stop met deze zone". */
function LeaveZone({ z }: { z: DnsZoneDetail }) {
  const s = useT().sharing.zone;
  const router = useRouter();
  const utils = trpc.useUtils();
  const leave = trpc.dns.members.leave.useMutation({
    onSuccess: () => {
      void utils.dns.zones.list.invalidate();
      void utils.dns.status.invalidate();
      router.push("/dns");
    },
  });
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3" data-testid="dns-zone-shared">
      <p className="min-w-0 flex-1 text-sm text-muted-foreground">
        {s.sharedWithYou(z.ownerName)}. {s.leaveText}
      </p>
      <Button size="sm" variant="outline" disabled={leave.isPending} onClick={() => window.confirm(s.leaveConfirm(z.name)) && leave.mutate({ id: z.id })} data-testid="dns-zone-leave">
        {leave.isPending ? <Spinner /> : <LogOut aria-hidden />} {s.leave}
      </Button>
      {leave.error && (
        <p className="w-full text-sm text-destructive" role="alert">
          {errorText(leave.error)}
        </p>
      )}
    </div>
  );
}

function BackLink() {
  const t = useT().ownDns;
  return (
    <Link href="/dns" className="mb-2 inline-flex min-h-11 items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="size-4" aria-hidden /> {t.back}
    </Link>
  );
}

function VerifyCard({ z, onDone }: { z: DnsZoneDetail; onDone: (z: DnsZoneDetail) => void }) {
  const t = useT().ownDns;
  const dv = useT().domainVerify;
  const ta = useT().activation;
  const me = trpc.auth.me.useQuery();
  const verify = trpc.dns.zones.verify.useMutation({ onSuccess: onDone });
  const v = z.verification!;
  return (
    <Card data-testid="dns-verify">
      <CardHeader>
        <CardTitle className="text-base">{t.verify.title}</CardTitle>
        <CardDescription>{t.verify.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-2 text-sm">
          <div>
            <span className="text-xs text-muted-foreground">TXT · {t.records.name}</span>
            <CopyValue value={v.name} label={dv.copyName} />
          </div>
          <div>
            <span className="text-xs text-muted-foreground">{t.records.value}</span>
            <CopyValue value={v.value} label={dv.copyValue} />
          </div>
        </div>
        <p className="text-sm" role="status">
          <Badge variant={v.status === "ok" ? "success" : v.status === "wrong" ? "destructive" : "warning"}>{dv.status[v.status]}</Badge>{" "}
          {v.checkedAt && <span className="text-xs text-muted-foreground">{dv.checked(v.checkedAt.toLocaleString())}</span>}
        </p>
        <ActivationInfo item={{ ...z, verifiedAt: null }} className="text-muted-foreground" />
        <p className="text-xs text-muted-foreground" data-testid="dns-verify-old-provider">
          {ta.zoneOldProvider}
        </p>
        {verify.error && <p className="text-sm text-destructive">{errorText(verify.error)}</p>}
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => verify.mutate({ id: z.id, force: false })} disabled={verify.isPending} data-testid="dns-verify-check">
            {verify.isPending && <Spinner />} {t.verify.checkNow}
          </Button>
          {me.data?.isAdmin && (
            <Button variant="outline" onClick={() => verify.mutate({ id: z.id, force: true })} disabled={verify.isPending}>
              {t.verify.force}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

// Records die alleen het panel zet (NS, glue, CAA, verificatie, sites, mail) en SOA: niet te wijzigen of te
// verwijderen, dus standaard verborgen. Een RRset met een eigen waarde blijft altijd zichtbaar.
const isPanelOnly = (r: DnsRrset) => r.type === "SOA" || (r.values.length > 0 && r.values.every((v) => v.managed));

function RecordsTab({ z, onChange }: { z: DnsZoneDetail; onChange: (z: DnsZoneDetail) => void }) {
  const t = useT().ownDns;
  const [filter, setFilter] = useState("");
  const [edit, setEdit] = useState<{ rr: DnsRrset | null } | null>(null);
  const [showManaged, setShowManaged] = useState(false);
  const del = trpc.dns.records.delete.useMutation({ onSuccess: onChange });
  const sync = trpc.dns.zones.sync.useMutation({ onSuccess: onChange });
  const panelOnly = useMemo(() => z.rrsets.filter(isPanelOnly).length, [z.rrsets]);
  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const base = showManaged || f ? z.rrsets : z.rrsets.filter((r) => !isPanelOnly(r));
    return f ? base.filter((r) => r.fqdn.includes(f) || r.type.toLowerCase() === f || r.values.some((v) => v.value.toLowerCase().includes(f))) : base;
  }, [z.rrsets, filter, showManaged]);
  const canAdd = z.permissions.records || z.permissions.mailRecords;
  return (
    <div className="space-y-4">
      <Alert variant="info" data-testid="dns-propagation-hint">
        <RefreshCw aria-hidden />
        <div>
          <AlertTitle>{t.records.propagation}</AlertTitle>
          <AlertDescription className="text-foreground/80">{t.records.negativeHint(z.negativeTtl)}</AlertDescription>
        </div>
      </Alert>
      {z.conflictList.length > 0 && (
        <Alert variant="warning" data-testid="dns-conflicts">
          <TriangleAlert aria-hidden />
          <div className="min-w-0">
            <AlertTitle>{t.conflicts.title}</AlertTitle>
            <AlertDescription>
              <p>{t.conflicts.text}</p>
              <ul className="mt-2 space-y-1">
                {z.conflictList.map((c) => (
                  <li key={`${c.name}|${c.type}`} className="break-all font-mono text-xs">
                    {c.name} {c.type}: {t.conflicts.wanted} {c.wanted.join(", ")}
                    {c.found.length ? ` · ${t.conflicts.found} ${c.found.join(", ")}` : ""} ({t.records.managedBy[c.source]})
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </div>
        </Alert>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 space-y-1.5 sm:max-w-xs">
          <Label htmlFor="dns-filter" className="sr-only">
            {t.records.filter}
          </Label>
          <Input id="dns-filter" type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t.records.filter} />
        </div>
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {t.records.count(shown.length)}
        </span>
        {panelOnly > 0 && !filter.trim() && (
          <Button variant="ghost" size="sm" aria-pressed={showManaged} onClick={() => setShowManaged((v) => !v)} data-testid="dns-toggle-managed">
            {showManaged ? t.records.hideManaged : t.records.showManaged(panelOnly)}
          </Button>
        )}
        <div className="ml-auto flex flex-wrap gap-2">
          {(z.permissions.records || (z.readOnly && z.role !== "mail")) && (
            <Button variant="outline" onClick={() => sync.mutate({ id: z.id })} disabled={sync.isPending}>
              {sync.isPending ? <Spinner /> : <RefreshCw aria-hidden />} {t.records.sync}
            </Button>
          )}
          {canAdd && (
            <Button onClick={() => setEdit({ rr: null })} data-testid="dns-add-record">
              <Plus aria-hidden /> {t.records.add}
            </Button>
          )}
        </div>
      </div>
      {(del.error ?? sync.error) && <p className="text-sm text-destructive">{errorText(del.error ?? sync.error)}</p>}
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t.records.none}</p>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border bg-card" data-testid="dns-records">
          <li className="hidden grid-cols-[minmax(7rem,1.2fr)_4.5rem_4.5rem_minmax(0,3fr)_5.5rem] gap-3 px-4 py-2 text-xs font-medium text-muted-foreground md:grid" aria-hidden>
            <span>{t.records.name}</span>
            <span>{t.records.type}</span>
            <span>{t.records.ttl}</span>
            <span>{t.records.value}</span>
            <span className="text-right">{t.records.actions}</span>
          </li>
          {shown.map((r) => {
            const hasOwn = r.values.some((v) => !v.managed);
            return (
              <li key={`${r.fqdn}|${r.type}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-4 py-3 md:grid-cols-[minmax(7rem,1.2fr)_4.5rem_4.5rem_minmax(0,3fr)_5.5rem] md:items-start" data-testid={`dns-rr-${r.name}-${r.type}`}>
                <span className="min-w-0 break-all font-mono text-sm font-medium" title={r.fqdn}>
                  {r.name}
                </span>
                <span className="md:order-none">
                  <Badge variant="outline" className="font-mono">
                    {r.type}
                  </Badge>
                </span>
                <span className="col-span-2 text-xs text-muted-foreground md:col-span-1 md:text-sm">{r.ttl} s</span>
                <ul className="col-span-2 min-w-0 space-y-1 md:col-span-1">
                  {r.values.map((v) => (
                    <li key={v.value} className="flex min-w-0 flex-wrap items-center gap-2">
                      <code className="min-w-0 break-all font-mono text-xs">{v.value}</code>
                      {v.managed && (
                        <Badge variant="info" title={t.records.managed}>
                          {t.records.managedBy[v.managed.source]}
                          <span className="sr-only"> ({t.records.managed})</span>
                        </Badge>
                      )}
                    </li>
                  ))}
                </ul>
                <span className="col-span-2 flex justify-end gap-1 md:col-span-1">
                  {r.editable ? (
                    <>
                      <Button variant="ghost" size="icon-sm" className="size-10 md:size-8" aria-label={t.records.edit(r.name, r.type)} title={t.records.edit(r.name, r.type)} onClick={() => setEdit({ rr: r })}>
                        <Pencil />
                      </Button>
                      {hasOwn && (
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="size-10 text-destructive md:size-8"
                          aria-label={t.records.remove(r.name, r.type)}
                          title={t.records.remove(r.name, r.type)}
                          disabled={del.isPending}
                          onClick={() => {
                            if (window.confirm(t.records.confirmRemove(r.name, r.type))) del.mutate({ zoneId: z.id, name: r.name, type: r.type });
                          }}
                        >
                          <Trash2 />
                        </Button>
                      )}
                    </>
                  ) : (
                    <span className="text-xs text-muted-foreground">{r.values.every((v) => v.managed) ? t.records.managed : t.records.readOnly}</span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {edit && <RecordDialog key={edit.rr ? `${edit.rr.fqdn}|${edit.rr.type}` : "new"} zone={z} rrset={edit.rr} open onOpenChange={(o) => !o && setEdit(null)} onSaved={onChange} />}
    </div>
  );
}

function SetupTab({ z, onChange }: { z: DnsZoneDetail; onChange: (z: DnsZoneDetail) => void }) {
  const t = useT().ownDns;
  const router = useRouter();
  const utils = trpc.useUtils();
  const update = trpc.dns.zones.update.useMutation({ onSuccess: onChange });
  const del = trpc.dns.zones.delete.useMutation({ onSuccess: () => (void utils.dns.zones.list.invalidate(), router.push("/dns")) });
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t.setup.registrarTitle}</CardTitle>
          <CardDescription>{t.setup.registrarText}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <NameserverList nameservers={z.nameservers} testId="dns-registrar-ns" />
          {z.glue.length > 0 && (
            <div className="space-y-2 text-sm">
              <p className="font-medium">{t.setup.glueTitle}</p>
              <p className="text-muted-foreground">{t.setup.glueText}</p>
              <ul className="space-y-1 font-mono text-xs">
                {z.glue.map((g) => (
                  <li key={g.hostname} className="break-all">
                    {g.hostname} → {[g.ipv4, g.ipv6].filter(Boolean).join(", ")}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </CardContent>
      </Card>
      <Card data-testid="dns-dnssec">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <KeyRound className="size-4 text-muted-foreground" aria-hidden /> {t.setup.dnssecTitle}
          </CardTitle>
          <CardDescription>{z.dnssec ? t.setup.dnssecOn : t.setup.dnssecOff}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {z.ds.map((d) => (
            <CopyValue key={d.text} value={d.text} label="DS" clampAt={200} />
          ))}
          {z.dnskey && (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">{t.setup.dnskey}</summary>
              <div className="mt-2">
                <CopyValue value={z.dnskey} label="DNSKEY" />
              </div>
            </details>
          )}
          {z.permissions.manage && (
            <Button
              variant={z.dnssec ? "outline" : "default"}
              disabled={update.isPending}
              onClick={() => {
                if (z.dnssec && !window.confirm(t.setup.dnssecOffConfirm)) return;
                update.mutate({ id: z.id, dnssec: !z.dnssec });
              }}
              data-testid="dns-dnssec-toggle"
            >
              {update.isPending && <Spinner />} {z.dnssec ? t.setup.dnssecToggleOff : t.setup.dnssecToggleOn}
            </Button>
          )}
          {z.permissions.manage && (
            <div className="space-y-1.5 border-t border-border pt-3">
              <Label htmlFor="dns-default-ttl">{t.setup.defaultTtl}</Label>
              <Select id="dns-default-ttl" className="w-44" value={String(z.defaultTtl)} onChange={(e) => update.mutate({ id: z.id, defaultTtl: Number(e.target.value) })}>
                {[...new Set([...DNS_TTL_CHOICES, z.defaultTtl])].map((x) => (
                  <option key={x} value={x}>
                    {t.editor.ttlOptions[x] ?? `${x} s`}
                  </option>
                ))}
              </Select>
            </div>
          )}
          {update.error && <p className="text-sm text-destructive">{errorText(update.error)}</p>}
        </CardContent>
      </Card>
      <CheckCard id={z.id} canRun={z.role !== "viewer"} />
      {(z.permissions.delete || z.permissions.manage) && (
        <Card className="border-destructive/40">
          <CardHeader>
            <CardTitle className="text-base">{t.setup.deleteZone}</CardTitle>
          </CardHeader>
          <CardContent>
            {del.error && <p className="mb-2 text-sm text-destructive">{errorText(del.error)}</p>}
            <Button variant="destructive" disabled={del.isPending} onClick={() => window.confirm(t.setup.deleteConfirm(z.name)) && del.mutate({ id: z.id })} data-testid="dns-delete-zone">
              {del.isPending ? <Spinner /> : <Trash2 aria-hidden />} {t.setup.deleteZone}
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function CheckCard({ id, canRun }: { id: number; canRun: boolean }) {
  const t = useT().ownDns;
  const utils = trpc.useUtils();
  const last = trpc.dns.zones.lastCheck.useQuery({ id });
  const run = trpc.dns.zones.check.useMutation({ onSuccess: (c) => utils.dns.zones.lastCheck.setData({ id }, c) });
  const c: DnsZoneCheck | null | undefined = last.data;
  const row = (label: string, status: string, tone: "success" | "warning" | "destructive" | "secondary", detail?: string) => (
    <li className="flex flex-wrap items-center gap-2 py-2">
      <span className="min-w-0 flex-1 text-sm">{label}</span>
      <Badge variant={tone}>{status}</Badge>
      {detail && <span className="w-full break-all font-mono text-xs text-muted-foreground">{detail}</span>}
    </li>
  );
  const tone = (s: string) => (s === "ok" ? "success" : s === "wrong" || s === "unreachable" ? "destructive" : s === "off" ? "secondary" : "warning") as "success" | "warning" | "destructive" | "secondary";
  return (
    <Card className="lg:col-span-2" data-testid="dns-check">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base">{t.setup.checkTitle}</CardTitle>
          {c && <Badge variant={checkVariant(c.status)}>{t.checkStatus[c.status]}</Badge>}
          {c && <RelativeTime date={c.checkedAt} className="text-xs text-muted-foreground" />}
          {canRun && (
            <Button variant="outline" size="sm" className="ml-auto" onClick={() => run.mutate({ id })} disabled={run.isPending} data-testid="dns-check-run">
              {run.isPending ? <Spinner /> : <RefreshCw aria-hidden />} {t.setup.checkNow}
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {run.error && <p className="text-sm text-destructive">{errorText(run.error)}</p>}
        {!c ? (
          <p className="text-sm text-muted-foreground">{t.setup.never}</p>
        ) : (
          <ul className="divide-y divide-border" aria-live="polite">
            {row(t.setup.delegation, t.setup.delegationStatus[c.delegation.status], tone(c.delegation.status), c.delegation.status === "ok" ? undefined : `${t.setup.expected}: ${c.delegation.expected.join(", ")} · ${t.setup.actual}: ${c.delegation.actual.join(", ") || "-"}`)}
            {c.serials.map((s) => row(`${t.setup.serials}: ${s.hostname}`, `${t.setup.serialStatus[s.status]}${s.serial !== null ? ` (${s.serial})` : ""}`, tone(s.status)))}
            {row(t.setup.dsAtParent, t.setup.dnssecStatus[c.dnssec.status], tone(c.dnssec.status), c.dnssec.status === "wrong" || c.dnssec.status === "missing" ? `${t.setup.expected}: ${c.dnssec.expected.join(" | ")}${c.dnssec.actual.length ? ` · ${t.setup.actual}: ${c.dnssec.actual.join(" | ")}` : ""}` : undefined)}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function TransferTab({ z }: { z: DnsZoneDetail }) {
  const t = useT().ownDns;
  const utils = trpc.useUtils();
  const [kind, setKind] = useState<"zonefile" | "axfr">("zonefile");
  const [text, setText] = useState("");
  const [server, setServer] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const imp = trpc.dns.zones.import.useMutation({ onSuccess: (r) => !r.dryRun && void utils.dns.zones.get.invalidate({ id: z.id }) });
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<unknown>(null);
  const source = kind === "zonefile" ? { kind, text } : { kind, server };
  const ready = kind === "zonefile" ? text.trim().length > 0 : server.trim().length > 0;
  const r = imp.data;
  const download = async () => {
    setExporting(true);
    setExportError(null);
    try {
      const e = await utils.dns.zones.export.fetch({ id: z.id });
      const url = URL.createObjectURL(new Blob([e.text], { type: "text/dns" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = e.filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportError(err);
    } finally {
      setExporting(false);
    }
  };
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      {z.permissions.records && (<Card>
        <CardHeader>
          <CardTitle className="text-base">{t.transfer.importTitle}</CardTitle>
          <CardDescription>{t.transfer.importText}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <fieldset className="flex flex-wrap gap-4">
            <legend className="sr-only">{t.transfer.importTitle}</legend>
            {(["zonefile", "axfr"] as const).map((k) => (
              <label key={k} className="flex min-h-11 items-center gap-2 text-sm">
                <input type="radio" name="dns-import-kind" value={k} checked={kind === k} onChange={() => setKind(k)} className="size-4 accent-primary" />
                {t.transfer[k]}
              </label>
            ))}
          </fieldset>
          {kind === "zonefile" ? (
            <div className="space-y-1.5">
              <Label htmlFor="dns-import-text">{t.transfer.zonefile}</Label>
              <textarea id="dns-import-text" value={text} onChange={(e) => setText(e.target.value)} rows={10} spellCheck={false} className="block w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50" data-testid="dns-import-text" />
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="dns-import-server">{t.transfer.axfr}</Label>
              <Input id="dns-import-server" value={server} onChange={(e) => setServer(e.target.value)} placeholder={t.transfer.axfrPlaceholder} autoComplete="off" spellCheck={false} />
            </div>
          )}
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> {t.transfer.overwrite}
          </label>
          {imp.error && (
            <p className="text-sm text-destructive" role="alert">
              {errorText(imp.error)}
            </p>
          )}
          {r && (
            <div className="space-y-2 rounded-lg border border-border p-3 text-sm" role="status" data-testid="dns-import-result">
              <p className="font-medium">{(r.dryRun ? t.transfer.resultDry : t.transfer.result)(r.added, r.replaced, r.skipped.length)}</p>
              {r.skipped.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-muted-foreground">{t.transfer.skipped}</summary>
                  <ul className="mt-2 max-h-48 space-y-0.5 overflow-y-auto font-mono text-xs">
                    {r.skipped.map((s, i) => (
                      <li key={i} className="break-all">
                        {s.line ? `${s.line}: ` : ""}
                        {s.name} {s.type} — {t.transfer.reasons[s.reason] ?? s.reason}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={!ready || imp.isPending} onClick={() => imp.mutate({ id: z.id, source, overwrite, dryRun: true })} data-testid="dns-import-preview">
              {t.transfer.preview}
            </Button>
            <Button disabled={!ready || imp.isPending} onClick={() => imp.mutate({ id: z.id, source, overwrite, dryRun: false })} data-testid="dns-import-run">
              {imp.isPending && <Spinner />} {t.transfer.run}
            </Button>
          </div>
        </CardContent>
      </Card>)}
      {z.permissions.export && (<Card>
        <CardHeader>
          <CardTitle className="text-base">{t.transfer.exportTitle}</CardTitle>
          <CardDescription>{t.transfer.exportText}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <Button variant="outline" onClick={() => void download()} disabled={exporting} data-testid="dns-export">
            {exporting ? <Spinner /> : <Download aria-hidden />} {t.transfer.download}
          </Button>
          {exportError != null && <p className="text-sm text-destructive">{errorText(exportError)}</p>}
        </CardContent>
      </Card>)}
    </div>
  );
}

function ActivityTab({ id }: { id: number }) {
  const t = useT().ownDns;
  const q = trpc.dns.zones.activity.useInfiniteQuery({ id, limit: 50 }, { getNextPageParam: (p) => p.nextCursor ?? undefined });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  if (q.isLoading) return <Skeleton className="h-32 rounded-xl" />;
  if (q.error) return <p className="text-sm text-destructive">{errorText(q.error)}</p>;
  if (!items.length) return <p className="text-sm text-muted-foreground">{t.activity.empty}</p>;
  return (
    <div className="space-y-3">
      <ul className="divide-y divide-border rounded-xl border border-border bg-card" data-testid="dns-activity">
        {items.map((a) => (
          <li key={a.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5 text-sm">
            <code className="font-mono text-xs">{a.action}</code>
            <span className="min-w-0 flex-1 break-all text-xs text-muted-foreground">
              {[a.metadata.name, a.metadata.type].filter((x) => typeof x === "string").join(" ")}
            </span>
            <span className="text-xs text-muted-foreground">{a.user?.name ?? "—"}</span>
            <RelativeTime date={a.at} className="text-xs text-muted-foreground" />
          </li>
        ))}
      </ul>
      {q.hasNextPage && (
        <Button variant="outline" onClick={() => void q.fetchNextPage()} disabled={q.isFetchingNextPage}>
          {q.isFetchingNextPage && <Spinner />} {t.activity.more}
        </Button>
      )}
    </div>
  );
}
