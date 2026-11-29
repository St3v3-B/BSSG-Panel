"use client";
/** Beheer › Gebruikers › gebruiker: limiet voor zones op de eigen DNS (users.max_dns_zones), zie docs/dns.md. */
import { Radio } from "lucide-react";
import { useState } from "react";
import type { DnsUserAccessAdmin } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

export function UserDnsSection({ userId }: { userId: number }) {
  const q = trpc.admin.users.getDnsAccess.useQuery({ id: userId });
  if (q.error) return null;
  if (!q.data) return <Skeleton className="h-32 rounded-xl" />;
  return <UserDnsForm key={userId} userId={userId} a={q.data} />;
}

function UserDnsForm({ userId, a }: { userId: number; a: DnsUserAccessAdmin }) {
  const t = useT().ownDns.user;
  const modes = useT().ownDns.admin.access.mode;
  const c = useT().common;
  const utils = trpc.useUtils();
  const [own, setOwn] = useState(a.override !== null);
  const [n, setN] = useState(String(a.override ?? 0));
  const set = trpc.admin.users.setDnsZones.useMutation({
    onSuccess: () => Promise.all([utils.admin.users.getDnsAccess.invalidate({ id: userId }), utils.admin.users.list.invalidate(), utils.admin.users.get.invalidate({ id: userId })]),
  });
  const value = own ? (/^\d+$/.test(n.trim()) ? Number(n.trim()) : NaN) : null;
  const valid = value === null || (Number.isInteger(value) && value >= 0 && value <= 10_000);
  const e = a.effective;
  return (
    <Card data-testid="user-dns">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Radio className="size-4 text-muted-foreground" aria-hidden /> {t.title}
        </CardTitle>
        <CardDescription>{t.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="user-dns-effective">
          <Badge variant={e.allowed ? "success" : "secondary"}>{t.effective(e.allowed, e.limit, e.zones)}</Badge>
          <span className="text-muted-foreground">{t.source[e.source]}</span>
          {a.plan > 0 && <span className="text-muted-foreground">· {t.planZones(a.plan)}</span>}
          <span className="text-muted-foreground">· {t.mode(modes[a.settings.mode])}</span>
        </div>
        {!a.isAdmin && (
          <form
            className="flex flex-wrap items-end gap-4"
            onSubmit={(ev) => {
              ev.preventDefault();
              if (valid) set.mutate({ id: userId, maxZones: value });
            }}
          >
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <Checkbox checked={own} onChange={(ev) => setOwn(ev.target.checked)} aria-label={t.own} data-testid="user-dns-own" /> {t.own}
            </label>
            {own ? (
              <div className="space-y-1.5">
                <Label htmlFor={`dns-zones-${userId}`}>{t.zones}</Label>
                <Input id={`dns-zones-${userId}`} type="number" min={0} max={10000} className="w-28" value={n} onChange={(ev) => setN(ev.target.value)} data-testid="user-dns-zones" />
              </div>
            ) : (
              <p className="min-h-11 content-center text-sm text-muted-foreground">{t.useDefault}</p>
            )}
            <Button type="submit" disabled={!valid || set.isPending} data-testid="user-dns-save">
              {set.isPending && <Spinner />} {t.save}
            </Button>
          </form>
        )}
        {set.error && (
          <p className="text-sm text-destructive" role="alert">
            {errorText(set.error)}
          </p>
        )}
        {set.isSuccess && (
          <p className="text-sm text-success" role="status">
            {c.saved}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
