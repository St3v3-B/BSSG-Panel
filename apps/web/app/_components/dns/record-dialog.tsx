"use client";
/** Eén RRset bewerken of toevoegen (dns.records.set), met dezelfde validatie als de server (dns-util). */
import { useState } from "react";
import type { DnsRecordType, DnsRrset, DnsZoneDetail } from "@panel/api";
import { DNS_RECORD_TYPES, DNS_TTL_CHOICES, validateRrset } from "@panel/api/dns-util";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

export function RecordDialog({ zone, rrset, open, onOpenChange, onSaved }: { zone: DnsZoneDetail; rrset: DnsRrset | null; open: boolean; onOpenChange: (o: boolean) => void; onSaved: (z: DnsZoneDetail) => void }) {
  const t = useT().ownDns;
  const c = useT().common;
  const editing = !!rrset;
  const own = rrset?.values.filter((v) => !v.managed).map((v) => v.value) ?? [];
  const managed = rrset?.values.filter((v) => v.managed) ?? [];
  const [name, setName] = useState(rrset?.name ?? "");
  const [type, setType] = useState<DnsRecordType>((rrset?.type as DnsRecordType) ?? "A");
  const [ttl, setTtl] = useState(rrset?.ttl ?? zone.defaultTtl);
  const [values, setValues] = useState(own.join("\n"));
  const set = trpc.dns.records.set.useMutation({ onSuccess: (z) => (onSaved(z), onOpenChange(false)) });
  const list = values.split("\n").map((v) => (type === "TXT" ? v : v.trim())).filter((v) => v.trim() !== "");
  const v = validateRrset(zone.name, { name: name || "@", type, ttl, values: list });
  const err = !v.ok && list.length > 0 ? (v.index !== undefined ? t.lineError(v.index + 1, t.errorsRecord[v.error] ?? v.error) : (t.errorsRecord[v.error] ?? v.error)) : null;
  const ttls = [...new Set([...DNS_TTL_CHOICES, ttl])].sort((a, b) => a - b);
  const types = zone.permissions.records ? DNS_RECORD_TYPES : (["MX", "TXT", "CNAME", "SRV"] as const);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={c.close} data-testid="dns-record-dialog">
        <DialogTitle className="text-lg font-semibold">{editing ? t.editor.titleEdit : t.editor.titleNew}</DialogTitle>
        <DialogDescription className="mt-1 text-sm text-muted-foreground">{t.records.propagation}</DialogDescription>
        <form
          className="mt-4 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!v.ok) return;
            set.mutate({ zoneId: zone.id, name: name || "@", type, ttl, values: list, previous: editing && (rrset!.name !== (name || "@") || rrset!.type !== type) ? { name: rrset!.name, type: rrset!.type } : null });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
            <div className="space-y-1.5">
              <Label htmlFor="dns-rec-name">{t.records.name}</Label>
              <div className="flex items-center gap-1.5">
                <Input id="dns-rec-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="@" autoComplete="off" spellCheck={false} aria-describedby="dns-rec-name-hint" data-testid="dns-rec-name" />
                <span className="shrink-0 text-sm text-muted-foreground">.{zone.name}</span>
              </div>
              <p id="dns-rec-name-hint" className="text-xs text-muted-foreground">
                {t.editor.nameHint(zone.name)}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="dns-rec-type">{t.records.type}</Label>
              <Select id="dns-rec-type" value={type} onChange={(e) => setType(e.target.value as DnsRecordType)} data-testid="dns-rec-type">
                {types.map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{t.editor.typeHelp[type]}</p>
          <div className="space-y-1.5">
            <Label htmlFor="dns-rec-values">{t.editor.valuesLabel}</Label>
            <textarea
              id="dns-rec-values"
              value={values}
              onChange={(e) => setValues(e.target.value)}
              rows={Math.min(8, Math.max(2, list.length + 1))}
              placeholder={t.editor.examples[type]}
              spellCheck={false}
              aria-describedby="dns-rec-values-hint"
              aria-invalid={!!err || undefined}
              className="block w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 aria-invalid:border-destructive"
              data-testid="dns-rec-values"
            />
            <p id="dns-rec-values-hint" className="text-xs text-muted-foreground">
              {t.editor.valuesHint}
            </p>
            {err && (
              <p className="text-sm text-destructive" role="alert" data-testid="dns-rec-error">
                {err}
              </p>
            )}
          </div>
          {managed.length > 0 && (
            <div className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
              <p className="text-muted-foreground">{t.editor.managedNote}</p>
              <ul className="mt-2 space-y-1">
                {managed.map((m) => (
                  <li key={m.value} className="flex flex-wrap items-center gap-2">
                    <code className="break-all font-mono text-xs">{m.value}</code>
                    <Badge variant="info">{t.records.managedBy[m.managed!.source]}</Badge>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="dns-rec-ttl">{t.records.ttl}</Label>
            <Select id="dns-rec-ttl" value={String(ttl)} onChange={(e) => setTtl(Number(e.target.value))} className="w-44" aria-describedby="dns-rec-ttl-hint">
              {ttls.map((x) => (
                <option key={x} value={x}>
                  {t.editor.ttlOptions[x] ?? `${x} s`}
                </option>
              ))}
            </Select>
            <p id="dns-rec-ttl-hint" className="text-xs text-muted-foreground">
              {t.editor.ttlHint}
            </p>
          </div>
          {set.error && (
            <p className="text-sm text-destructive" role="alert">
              {errorText(set.error)}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t.editor.cancel}
            </Button>
            <Button type="submit" disabled={!v.ok || set.isPending} data-testid="dns-rec-save">
              {set.isPending && <Spinner />} {t.editor.save}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
