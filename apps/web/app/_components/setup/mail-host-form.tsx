"use client";
/**
 * MAIL_HOSTNAME en de publieke IP's in panel.env (via de daemon). Na opslaan herstart het panel even: we wachten
 * tot het weer antwoordt en melden dan dat de systeemcheck kan.
 */
import type { PanelEnvResult } from "@panel/api";
import { Info } from "lucide-react";
import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc";
import { Alert, AlertDescription, AlertTitle } from "@/app/_components/ui/alert";
import { Button } from "@/app/_components/ui/button";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

const HOST_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Wacht tot het panel na de herstart weer antwoordt (eerst even geduld: de daemon wacht ~2 s). */
async function waitForPanel(ping: () => Promise<unknown>, startDelayMs = 4000, timeoutMs = 90_000): Promise<void> {
  await new Promise((r) => setTimeout(r, startDelayMs));
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      await ping();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

export function MailHostForm({ onApplied, restartDelayMs = 4000 }: { onApplied?: (r: PanelEnvResult) => void; restartDelayMs?: number }) {
  const t = useT().setup.mail;
  const utils = trpc.useUtils();
  const q = trpc.admin.settings.panelEnv.useQuery();
  const [host, setHost] = useState("");
  const [v4, setV4] = useState("");
  const [v6, setV6] = useState("");
  const [phase, setPhase] = useState<"idle" | "restarting" | "applied" | "unchanged">("idle");
  useEffect(() => {
    if (!q.data) return;
    setHost(q.data.mailHostname ?? "");
    setV4(q.data.mailPublicIpv4 ?? "");
    setV6(q.data.mailPublicIpv6 ?? "");
  }, [q.data]);
  const save = trpc.admin.settings.setPanelEnv.useMutation({
    onSuccess: async (r) => {
      utils.admin.settings.panelEnv.setData(undefined, r.values);
      if (!r.changed.length) {
        setPhase("unchanged");
        onApplied?.(r);
        return;
      }
      if (r.restarting) {
        setPhase("restarting");
        await waitForPanel(() => utils.client.setup.status.query(), restartDelayMs);
      }
      setPhase("applied");
      await utils.invalidate();
      onApplied?.(r);
    },
  });
  if (!q.data) return <Skeleton className="h-48 rounded-xl" />;
  const h = host.trim().toLowerCase();
  const valid = HOST_RE.test(h);
  return (
    <form
      className="space-y-4"
      data-testid="mail-host-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) save.mutate({ mailHostname: h, mailPublicIpv4: v4.trim() || null, mailPublicIpv6: v6.trim() || null });
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="mail-hostname">{t.hostname}</Label>
        <Input id="mail-hostname" autoCapitalize="none" spellCheck={false} placeholder="mail.example.com" value={host} onChange={(e) => setHost(e.target.value)} aria-invalid={(!!h && !valid) || undefined} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="mail-ipv4">{t.ipv4}</Label>
          <Input id="mail-ipv4" inputMode="decimal" spellCheck={false} value={v4} onChange={(e) => setV4(e.target.value)} placeholder="203.0.113.10" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="mail-ipv6">{t.ipv6}</Label>
          <Input id="mail-ipv6" spellCheck={false} value={v6} onChange={(e) => setV6(e.target.value)} placeholder="2001:db8::10" />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t.ipHint}</p>
      <Alert variant="info">
        <Info />
        <div>
          <AlertTitle>{t.dnsTitle}</AlertTitle>
          <AlertDescription>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              {t.dns.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </AlertDescription>
        </div>
      </Alert>
      {save.error && <p className="text-sm text-destructive">{errorText(save.error)}</p>}
      {phase === "restarting" && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="mail-restarting" aria-live="polite">
          <Spinner /> {t.restarting}
        </p>
      )}
      {phase === "applied" && <p className="text-sm text-success" data-testid="mail-applied">{t.applied}</p>}
      {phase === "unchanged" && <p className="text-sm text-muted-foreground">{t.unchanged}</p>}
      <Button type="submit" disabled={!valid || save.isPending || phase === "restarting"} data-testid="mail-host-save">
        {(save.isPending || phase === "restarting") && <Spinner />} {t.save}
      </Button>
    </form>
  );
}
