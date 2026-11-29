"use client";
import { BellRing, Download, Smartphone, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { formatDate } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";
import { currentSubscription, pushSupported, subscribePush, useInstallPrompt } from "@/app/_lib/pwa";
import { cn } from "@/lib/utils";

/** Accountpagina: Web Push op dit apparaat aan/uit, aangemelde apparaten, testmelding en (als de browser het aanbiedt) installeren. */
export function PushCard() {
  const t = useT().rt.push;
  const utils = trpc.useUtils();
  const cfg = trpc.account.push.config.useQuery(undefined, { retry: false });
  const subscribe = trpc.account.push.subscribe.useMutation({ onSuccess: () => void utils.account.push.config.invalidate() });
  const unsubscribe = trpc.account.push.unsubscribe.useMutation({ onSuccess: () => void utils.account.push.config.invalidate() });
  const test = trpc.account.push.test.useMutation({ onSuccess: () => void utils.account.push.config.invalidate() });
  const install = useInstallPrompt();
  const [supported, setSupported] = useState<boolean | null>(null);
  const [thisId, setThisId] = useState<number | null>(null);
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Bestaat er al een abonnement in deze browser, dan houdt het panel het bij (ook na een sleutel- of accountwissel).
  useEffect(() => {
    const ok = pushSupported();
    setSupported(ok);
    if (!ok) return;
    void currentSubscription().then((s) => {
      if (!s) return;
      setEndpoint(s.endpoint);
      const j = s.toJSON() as { keys?: { p256dh?: string; auth?: string } };
      if (Notification.permission === "granted" && j.keys?.p256dh && j.keys.auth)
        subscribe.mutate({ endpoint: s.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth } }, { onSuccess: (d) => setThisId(d.id) });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const enable = async () => {
    if (!cfg.data) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await subscribePush(cfg.data.publicKey);
      if (!r.ok) return setMsg({ ok: false, text: r.reason === "denied" ? t.denied : r.reason === "insecure" ? t.insecure : t.unsupported });
      const d = await subscribe.mutateAsync({ ...r.json, name: undefined });
      setThisId(d.id);
      setEndpoint(r.json.endpoint);
      setMsg({ ok: true, text: t.enabled });
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const s = await currentSubscription();
      const ep = s?.endpoint ?? endpoint;
      await s?.unsubscribe().catch(() => {});
      if (ep) await unsubscribe.mutateAsync({ endpoint: ep });
      setEndpoint(null);
      setThisId(null);
      setMsg({ ok: true, text: t.disabled });
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const runTest = () =>
    test.mutate(undefined, {
      onSuccess: (r) => setMsg({ ok: r.failed === 0, text: [r.sent ? t.tested(r.sent) : null, r.failed ? t.testFailed(r.failed) : null].filter(Boolean).join(" ") }),
      onError: (e) => setMsg({ ok: false, text: errorText(e) }),
    });

  const devices = cfg.data?.devices ?? [];
  const on = !!endpoint && thisId !== null;
  return (
    <Card data-testid="push-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <BellRing className="size-4 text-muted-foreground" /> {t.title}
        </CardTitle>
        <CardDescription>{t.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {supported === false && <p className="text-sm text-muted-foreground" data-testid="push-unsupported">{t.unsupported}</p>}
        <div className="flex flex-wrap gap-2">
          {supported && (on ? (
            <Button variant="outline" onClick={() => void disable()} disabled={busy}>
              {busy && <Spinner />} {t.disable}
            </Button>
          ) : (
            <Button onClick={() => void enable()} disabled={busy || !cfg.data} data-testid="push-enable">
              {busy && <Spinner />} {t.enable}
            </Button>
          ))}
          {devices.length > 0 && (
            <Button variant="outline" onClick={runTest} disabled={test.isPending} data-testid="push-test">
              {test.isPending && <Spinner />} {t.test}
            </Button>
          )}
          {install && (
            <Button variant="ghost" onClick={() => void install()} title={t.installHint}>
              <Download /> {t.install}
            </Button>
          )}
        </div>
        {msg && (
          <p role="status" className={cn("text-sm", msg.ok ? "text-success" : "text-destructive")}>
            {msg.text}
          </p>
        )}
        <div>
          <div className="mb-2 text-sm font-medium">{t.devices}</div>
          {!devices.length ? (
            <p className="text-sm text-muted-foreground">{t.none}</p>
          ) : (
            <ul className="divide-y divide-border rounded-xl border border-border" data-testid="push-devices">
              {devices.map((d) => (
                <li key={d.id} className="flex items-center gap-3 px-3 py-2.5">
                  <Smartphone className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm">
                      {d.name}
                      {d.id === thisId && <span className="ml-1.5 text-xs text-muted-foreground">({t.thisDevice})</span>}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {d.service} · {d.lastUsedAt ? t.lastUsed(formatDate(d.lastUsedAt)) : t.neverUsed}
                      {d.lastError && <span className="text-destructive"> · {t.error(d.lastError)}</span>}
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t.remove(d.name)}
                    disabled={unsubscribe.isPending}
                    onClick={() =>
                      unsubscribe.mutate({ id: d.id }, { onSuccess: () => d.id === thisId && (setThisId(null), void currentSubscription().then((s) => s?.unsubscribe()), setEndpoint(null)) })
                    }
                  >
                    <Trash2 />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
