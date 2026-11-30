"use client";
/**
 * Vervolgstappen van de wizard "Nieuwe Minecraft-server" op de serverpagina: wacht op de installatie, importeert het
 * modpack (bestaande route `content.importModpack`, met de mods die niet te downloaden zijn), zet de whitelist aan
 * (`players.manage`) en start de server als dat nog moet. De voortgang staat in localStorage, zodat een refresh of
 * een tweede tabblad gewoon verdergaat; de server is leidend voor wat er echt gebeurd is.
 * Ook voor de wizard "Nieuwe server": de installatie volgen, daarna de one-click app installeren (`apps.install`)
 * en de verificatie tonen van het domein dat de wizard toevoegde.
 */
import type { PlayerOp, ServerDetail, ServerStatus } from "@panel/api";
import { CheckCircle2, Circle, CircleAlert, Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { DomainVerificationPanel } from "@/app/_components/domains/domain-verification";
import { ActivationBadge, activationPoll } from "@/app/_components/domains/activation";
import { errorInfo, errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { loadFollowUp, saveFollowUp, type FollowUp } from "./wizard-state";

type Task = "install" | "modpack" | "whitelist" | "start" | "app" | "domain";
type State = "waiting" | "running" | "done" | "failed";

export function WizardFollowUp({ server, status }: { server: ServerDetail; status: ServerStatus }) {
  const t = useT().onb.followUp;
  const utils = trpc.useUtils();
  const [f, setF] = useState<FollowUp | null>(null);
  const [running, setRunning] = useState<Task | null>(null);
  const [errors, setErrors] = useState<Partial<Record<Task, string>>>({});
  const busy = useRef(false);
  useEffect(() => setF(loadFollowUp(server.uuid)), [server.uuid]);

  const importModpack = trpc.content.importModpack.useMutation();
  const manage = trpc.players.manage.useMutation();
  const power = trpc.servers.power.useMutation();
  const installApp = trpc.apps.install.useMutation();
  // Ververst zolang het domein op DNS wacht: de server verifieert het vanzelf (badge springt om naar Actief).
  const domains = trpc.domains.list.useQuery({ uuid: server.uuid }, { enabled: !!f?.domain && !f.domain.error, refetchInterval: (q) => activationPoll(q.state.data) });

  const update = useCallback(
    (patch: Partial<FollowUp>) =>
      setF((cur) => {
        if (!cur) return cur;
        const next = { ...cur, ...patch, done: { ...cur.done, ...patch.done } };
        saveFollowUp(server.uuid, next);
        return next;
      }),
    [server.uuid],
  );

  const done = f?.done ?? {};
  const needs = { modpack: !!f?.modpack && !done.modpack, whitelist: !!f?.whitelist?.length && !done.whitelist, start: !!f?.start && !done.start, app: !!f?.app && !done.app };
  const installing = status === "installing";
  const pending = needs.modpack || needs.whitelist || needs.start || needs.app || (!!f?.generic && installing);

  // Status bijhouden zolang er nog iets moet gebeuren.
  useEffect(() => {
    if (!f || !pending) return;
    const id = setInterval(() => void utils.servers.get.invalidate({ uuid: server.uuid }), 3000);
    return () => clearInterval(id);
  }, [f, pending, server.uuid, utils]);

  const run = useCallback(
    async (task: Task, fn: () => Promise<unknown>, onDone: Partial<FollowUp> = {}) => {
      if (busy.current) return;
      busy.current = true;
      setRunning(task);
      setErrors((e) => ({ ...e, [task]: undefined }));
      try {
        await fn();
        update({ ...onDone, done: { [task]: true } as FollowUp["done"] });
      } catch (e) {
        // Server even bezig (starten/stoppen): de volgende ronde opnieuw, geen fout tonen.
        if (errorInfo(e).message !== "SERVER_BUSY") setErrors((x) => ({ ...x, [task]: errorText(e) }));
      } finally {
        busy.current = false;
        setRunning(null);
        void utils.servers.get.invalidate({ uuid: server.uuid });
      }
    },
    [update, utils, server.uuid],
  );

  // De volgende stap zodra de server zover is; een stap met een fout wacht op "Opnieuw proberen".
  useEffect(() => {
    if (!f || !pending || busy.current || installing || status === "install_failed" || status === "unknown") return;
    if (needs.modpack) {
      if (errors.modpack) return;
      const m = f.modpack!;
      void run("modpack", async () => {
        const r = await importModpack.mutateAsync({ uuid: server.uuid, source: m.source, reinstall: true });
        update({ notDownloadable: r.notDownloadable.map((x) => ({ name: x.name, path: x.path, url: x.url })) });
      });
      return;
    }
    if (needs.whitelist && (status === "online" || status === "offline" || status === "sleeping")) {
      if (errors.whitelist) return;
      const names = f.whitelist!;
      void run("whitelist", async () => {
        const ops: PlayerOp[] = [{ action: "whitelistOn" }, ...names.map((name) => ({ action: "whitelistAdd" as const, name }))];
        for (const op of ops) await manage.mutateAsync({ uuid: server.uuid, op });
      });
      return;
    }
    if (needs.app && (status === "online" || status === "offline")) {
      if (errors.app) return;
      const a = f.app!;
      void run("app", async () => {
        const job = await installApp.mutateAsync({ uuid: server.uuid, appId: a.id, admin: a.admin });
        // Het e-mailadres hoeft niet bewaard te blijven; het wachtwoord staat straks één keer op het tabblad Apps.
        update({ app: { ...a, admin: null, jobId: job.id } });
      });
      return;
    }
    if (needs.start && !needs.whitelist && status === "offline") {
      if (errors.start) return;
      void run("start", () => power.mutateAsync({ uuid: server.uuid, action: "start" }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f, status, pending, installing, errors, running]);

  if (!f) return null;
  const dismiss = () => (saveFollowUp(server.uuid, null), setF(null));

  const stateOf = (task: Task): State => {
    if (task === "domain") return f.domain?.error ? "failed" : "done";
    if (task === "install") return status === "install_failed" ? "failed" : installing && !done.modpack ? "running" : "done";
    if (task === "modpack" && done.modpack && installing) return "running"; // opnieuw installeren met de versies van het pack
    if (done[task]) return "done";
    if (errors[task]) return "failed";
    return running === task ? "running" : "waiting";
  };
  const rows: Array<{ task: Task; label: string }> = [{ task: "install", label: t.install }];
  if (f.modpack) rows.push({ task: "modpack", label: t.modpack(f.modpack.name) });
  if (f.whitelist?.length) rows.push({ task: "whitelist", label: t.whitelist });
  if (f.start) rows.push({ task: "start", label: t.start });
  if (f.app) rows.push({ task: "app", label: t.app(f.app.name) });
  if (f.domain) rows.push({ task: "domain", label: t.domain(f.domain.hostname) });
  const added = f.domain && !f.domain.error ? domains.data?.find((x) => x.hostname === f.domain!.hostname) : undefined;
  const label: Record<State, string> = { waiting: t.waiting, running: t.running, done: t.done, failed: t.failed };

  return (
    <Card data-testid="wizard-follow-up" aria-live="polite">
      <CardHeader className="flex-row items-center justify-between gap-3">
        <CardTitle className="text-base">{f.generic && status === "install_failed" ? t.failedTitle : pending ? t.title : t.allDone}</CardTitle>
        {!pending && (
          <Button variant="outline" size="sm" onClick={dismiss} data-testid="follow-up-dismiss">
            {t.dismiss}
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <ol className="space-y-2">
          {rows.map(({ task, label: text }) => {
            const st = stateOf(task);
            const Icon = st === "done" ? CheckCircle2 : st === "failed" ? CircleAlert : st === "running" ? Loader2 : Circle;
            return (
              <li key={task} className="flex flex-wrap items-center gap-2 text-sm" data-testid={`follow-up-${task}`} data-state={st}>
                <Icon className={cn("size-4 shrink-0", st === "done" ? "text-success" : st === "failed" ? "text-destructive" : st === "running" ? "animate-spin text-primary motion-reduce:animate-none" : "text-muted-foreground")} aria-hidden />
                <span className="min-w-0 flex-1">{text}</span>
                <span className="text-xs text-muted-foreground">{label[st]}</span>
                {task === "app" && done.app && (
                  <Link href={`/servers/${server.uuid}/apps`} className="basis-full pl-6 text-xs text-primary underline-offset-4 hover:underline" data-testid="follow-up-app-link">
                    {t.appProgress}
                  </Link>
                )}
                {task === "domain" && (
                  <>
                    {added && <ActivationBadge item={added} sslStatus={added.sslStatus} short />}
                    {f.domain?.error && <span className="basis-full pl-6 text-xs text-destructive">{f.domain.error}</span>}
                    <Link href={`/servers/${server.uuid}/domains`} className="basis-full pl-6 text-xs text-primary underline-offset-4 hover:underline">
                      {t.domainOpen}
                    </Link>
                  </>
                )}
                {task !== "install" && task !== "domain" && errors[task] && (
                  <>
                    <span className="basis-full pl-6 text-xs text-destructive">{errors[task]}</span>
                    <Button variant="outline" size="sm" className="ml-6" onClick={() => setErrors((e) => ({ ...e, [task]: undefined }))}>
                      {t.retry}
                    </Button>
                  </>
                )}
              </li>
            );
          })}
        </ol>
        {status === "install_failed" && <p className="text-sm text-destructive">{t.installFailed}</p>}
        {added?.verification && <DomainVerificationPanel uuid={server.uuid} domain={added} />}
        {f.sleepError && <p className="text-sm text-destructive">{`${t.sleep}: ${f.sleepError}`}</p>}
        {!!f.notDownloadable?.length && (
          <div className="space-y-1.5 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm" data-testid="not-downloadable">
            <p>{t.notDownloadable}</p>
            <ul className="list-disc space-y-0.5 pl-5">
              {f.notDownloadable.map((m) => (
                <li key={m.path}>
                  {m.url ? (
                    <a href={m.url} target="_blank" rel="noreferrer noopener" className="text-primary underline-offset-4 hover:underline">
                      {m.name}
                    </a>
                  ) : (
                    m.name
                  )}{" "}
                  <code className="font-mono text-xs text-muted-foreground">{m.path}</code>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
