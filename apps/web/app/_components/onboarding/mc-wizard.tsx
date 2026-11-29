"use client";
/**
 * Wizard "Nieuwe Minecraft-server": soort (Paper, Fabric, Folia, Velocity-netwerk of modpack), versie, naam,
 * middelen, node en poort, opties (slaapstand, whitelist, EULA) en een samenvatting. Aanmaken gaat via de bestaande
 * procedures; daarna naar de console van de nieuwe server, waar de vervolgstappen (modpack, whitelist) live lopen.
 * De staat blijft in dit tabblad bewaard (sessionStorage), ook na een refresh.
 */
import { hostNodes } from "@/app/_lib/nodes";
import type { ContentHit, Me, ModpackSearchSource } from "@panel/api";
import { Boxes, Check, Feather, Layers, Network, Package, Zap, type LucideIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { useDebounced } from "@/app/_hooks/use-debounced";
import { errorInfo, errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import {
  STEPS,
  KINDS,
  buildVariables,
  canCreateMinecraft,
  clearState,
  firstInvalidStep,
  initialState,
  limitsOf,
  loadState,
  modpackSourceOf,
  parseNames,
  saveFollowUp,
  saveState,
  sleepSupported,
  slugOf,
  stepForError,
  validateStep,
  whitelistSupported,
  type Bounds,
  type Errors,
  type FollowUp,
  type StepContext,
  type StepId,
  type WizardKind,
  type WizardState,
} from "./wizard-state";

const KIND_ICON: Record<WizardKind, LucideIcon> = { paper: Zap, fabric: Feather, folia: Layers, velocity: Network, modpack: Package };
const EULA_URL = "https://aka.ms/MinecraftEULA";

interface Tpl {
  id: number;
  slug: string;
  name: string;
}

export function MinecraftWizard({ me }: { me: Me }) {
  const t = useT();
  const w = t.onb.wizard;
  const router = useRouter();
  const utils = trpc.useUtils();
  const admin = me.isAdmin && me.totpEnabled && me.totpVerified;
  const quota = trpc.account.quota.useQuery(undefined, { retry: false });
  const adminTemplates = trpc.admin.templates.list.useQuery(undefined, { enabled: admin });
  const adminNodes = trpc.admin.nodes.list.useQuery(undefined, { enabled: admin, select: hostNodes });
  const settings = trpc.admin.settings.get.useQuery(undefined, { enabled: admin });

  const [s, setS] = useState<WizardState>(initialState);
  const [hydrated, setHydrated] = useState(false);
  const [shown, setShown] = useState<Set<StepId>>(new Set());
  const [serverError, setServerError] = useState<{ step: StepId | null; message: string } | null>(null);
  const [maxStep, setMaxStep] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const baseId = useId();

  useEffect(() => {
    const saved = loadState(me.user.id);
    if (saved) {
      setS(saved);
      setMaxStep(saved.step);
    }
    setHydrated(true);
  }, [me.user.id]);
  useEffect(() => {
    if (hydrated) saveState(me.user.id, s);
  }, [s, hydrated, me.user.id]);

  const set = (patch: Partial<WizardState>) => setS((cur) => ({ ...cur, ...patch }));

  // ---------- keuzelijsten ----------
  const templates: Tpl[] = useMemo(
    () => (admin ? (adminTemplates.data ?? []).filter((x) => x.type === "game") : (quota.data?.templates ?? []).filter((x) => x.type === "game")).map((x) => ({ id: x.id, slug: x.slug, name: x.name })),
    [admin, adminTemplates.data, quota.data],
  );
  const tplFor = (k: WizardKind | null) => (k ? templates.find((x) => x.slug === slugOf(k)) : undefined);
  const tpl = tplFor(s.kind);
  const nodes = useMemo(
    () => (admin ? (adminNodes.data ?? []).map((n) => ({ id: n.id, name: n.name, maxRamMb: n.maxRamMb, maxDiskMb: n.maxDiskMb, isLocal: n.isLocal })) : (quota.data?.nodes ?? []).map((n) => ({ id: n.id, name: n.name, maxRamMb: 0, maxDiskMb: 0, isLocal: false }))),
    [admin, adminNodes.data, quota.data],
  );
  const nodeId = s.nodeId != null && nodes.some((n) => n.id === s.nodeId) ? s.nodeId : ((nodes.find((n) => n.isLocal) ?? nodes[0])?.id ?? null);
  const node = nodes.find((n) => n.id === nodeId);
  const allocations = trpc.admin.allocations.list.useQuery({ nodeId: nodeId ?? 0 }, { enabled: admin && nodeId != null });
  const free = (allocations.data ?? []).filter((a) => a.serverUuid === null);
  const allocationId = s.allocationId != null && free.some((a) => a.id === s.allocationId) ? s.allocationId : (free[0]?.id ?? null);

  const o = quota.data;
  const left = o ? { ram: Math.max(0, o.quota.maxRamMb - o.usage.ramMb), cpu: Math.max(0, o.quota.maxCpuPct - o.usage.cpuPct), disk: Math.max(0, o.quota.maxDiskMb - o.usage.diskMb) } : null;
  const bounds: Bounds = admin
    ? { ram: { min: 64, max: node?.maxRamMb || 1_048_576 }, cpu: { min: 0, max: 6400 }, disk: { min: 64, max: node?.maxDiskMb || 10_485_760 } }
    : { ram: { min: 64, max: left?.ram ?? 0 }, cpu: { min: 1, max: Math.min(6400, left?.cpu ?? 0) }, disk: { min: 64, max: left?.disk ?? 0 } };
  const quotaFull = !admin && !!o && o.usage.servers >= o.quota.maxServers;

  // Standaardlimieten zodra je bij de middelen komt (velocity heeft weinig nodig).
  useEffect(() => {
    if (!hydrated || STEPS[s.step] !== "resources" || s.ramMb !== "") return;
    const proxy = s.kind === "velocity";
    const d = settings.data?.defaultLimits;
    const want = { ram: proxy ? 512 : admin ? (d?.ramMb ?? 2048) : 2048, cpu: proxy ? 100 : admin ? (d?.cpuPct ?? 200) : 100, disk: proxy ? 1024 : admin ? (d?.diskMb ?? 4096) : 4096 };
    const cap = (n: number, b: { min: number; max: number }) => String(Math.max(b.min, Math.min(n, b.max)));
    set({ ramMb: cap(want.ram, bounds.ram), cpuPct: cap(want.cpu, { min: Math.max(1, bounds.cpu.min), max: bounds.cpu.max }), diskMb: cap(want.disk, bounds.disk) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, s.step, s.ramMb, s.kind, settings.data, admin]);

  const versionsQ = trpc.content.templateVersions.useQuery(
    { templateId: tpl?.id ?? 0, minecraftVersion: s.version !== "latest" ? s.version : undefined },
    { enabled: !!tpl && s.kind !== "modpack", staleTime: 10 * 60_000, retry: false, placeholderData: (prev) => prev },
  );

  const ctx: StepContext = { templateAvailable: !!tpl, bounds, quotaFull, nodeAvailable: nodeId != null, portAvailable: allocationId != null, admin };
  const stepId = STEPS[s.step]!;
  const errors: Errors = shown.has(stepId) ? validateStep(stepId, { ...s, nodeId, allocationId }, ctx, w) : {};
  if (serverError && serverError.step === stepId) errors.server = serverError.message;

  const go = (i: number) => {
    set({ step: i });
    setMaxStep((m) => Math.max(m, i));
    requestAnimationFrame(() => heading.current?.focus());
  };
  const next = () => {
    const e = validateStep(stepId, { ...s, nodeId, allocationId }, ctx, w);
    setShown((cur) => new Set(cur).add(stepId));
    if (Object.keys(e).length) return;
    if (serverError?.step === stepId) setServerError(null);
    go(s.step + 1);
  };

  const sleepM = trpc.servers.updateSleep.useMutation();
  const createOwn = trpc.servers.create.useMutation();
  const createAdmin = trpc.admin.servers.create.useMutation();
  const pending = createOwn.isPending || createAdmin.isPending || sleepM.isPending;

  async function submit() {
    const full = { ...s, nodeId, allocationId };
    const bad = firstInvalidStep(full, ctx, w);
    if (bad >= 0) {
      setShown(new Set(STEPS));
      go(bad);
      return;
    }
    if (!tpl || nodeId == null) return;
    setServerError(null);
    const variables = buildVariables(s, versionsQ.data?.variables);
    const modpack = s.kind === "modpack" && s.modpack ? s.modpack : null;
    const limits = limitsOf(s);
    try {
      const created = admin
        ? await createAdmin.mutateAsync({ name: s.name.trim(), ownerId: me.user.id, nodeId, templateId: tpl.id, limits: { ...limits, swapMb: 0 }, allocationIds: allocationId != null ? [allocationId] : [], variables, startOnInstall: !modpack })
        : await createOwn.mutateAsync({ name: s.name.trim(), templateId: tpl.id, nodeId, limits, ports: 1, variables });
      const f: FollowUp = { createdAt: Date.now() };
      if (modpack) f.modpack = { source: modpackSourceOf(modpack), name: modpack.name };
      if (modpack && admin) f.start = true;
      if (s.whitelist && whitelistSupported(s.kind)) f.whitelist = parseNames(s.whitelistNames);
      if (s.sleep && sleepSupported(s.kind)) {
        await sleepM.mutateAsync({ uuid: created.uuid, enabled: true, idleMinutes: Number(s.sleepMinutes) }).catch((e: unknown) => (f.sleepError = errorText(e)));
      }
      if (f.modpack || f.whitelist || f.sleepError) saveFollowUp(created.uuid, f);
      clearState(me.user.id);
      void utils.servers.list.invalidate();
      void utils.account.quota.invalidate();
      if (admin) void utils.admin.servers.list.invalidate(), void utils.admin.allocations.list.invalidate();
      router.push(`/servers/${created.uuid}`);
    } catch (e) {
      const step = stepForError(e);
      setServerError({ step, message: errorText(e) });
      if (step) go(STEPS.indexOf(step));
    }
  }

  // ---------- laden en toegang ----------
  const loading = !hydrated || quota.isPending || (admin && (adminTemplates.isPending || adminNodes.isPending));
  if (loading) return <Skeleton className="h-96 rounded-2xl" data-testid="wizard-loading" />;
  const loadError = (admin ? (adminTemplates.error ?? adminNodes.error) : null) ?? (quota.error && !admin ? quota.error : null);
  if (loadError)
    return (
      <Alert variant="destructive">
        <AlertDescription>
          {w.loadFailed} {errorText(loadError)}
        </AlertDescription>
      </Alert>
    );
  if (!canCreateMinecraft(me, quota.data))
    return (
      <Alert data-testid="wizard-not-allowed">
        <AlertDescription>{w.notAllowed}</AlertDescription>
      </Alert>
    );

  const field = (k: string) => ({ id: `${baseId}-${k}`, "aria-invalid": errors[k] ? true : undefined, "aria-describedby": errors[k] ? `${baseId}-${k}-err` : `${baseId}-${k}-hint` });
  const err = (k: string) =>
    errors[k] ? (
      <p id={`${baseId}-${k}-err`} className="text-xs text-destructive" role="alert">
        {errors[k]}
      </p>
    ) : null;

  return (
    <div className="mx-auto max-w-3xl space-y-5" data-testid="mc-wizard">
      <nav aria-label={w.title}>
        <ol className="scrollbar-none flex gap-1 overflow-x-auto pb-1" data-testid="wizard-steps">
          {STEPS.map((id, i) => {
            const cur = i === s.step;
            const reachable = i <= maxStep && !pending;
            return (
              <li key={id} className="shrink-0">
                <button
                  type="button"
                  onClick={() => reachable && go(i)}
                  disabled={!reachable}
                  aria-current={cur ? "step" : undefined}
                  className={cn(
                    "flex min-h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    cur ? "bg-primary/15 text-primary" : reachable ? "text-foreground/80 hover:bg-accent" : "text-muted-foreground/60",
                  )}
                >
                  <span className={cn("grid size-5 place-items-center rounded-full text-[11px]", cur ? "bg-primary text-primary-foreground" : i < s.step ? "bg-success/20 text-success" : "bg-muted")}>{i < s.step ? <Check className="size-3" aria-hidden /> : i + 1}</span>
                  {w.steps[id]}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <Card>
        <CardContent className="space-y-5 p-5 sm:p-6">
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{w.stepOf(s.step + 1, STEPS.length, w.steps[stepId])}</p>
            <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold outline-none" data-testid="wizard-heading">
              {w.steps[stepId]}
            </h2>
          </div>

          {errors.server && (
            <Alert variant="destructive" data-testid="wizard-server-error">
              <AlertDescription>{errors.server}</AlertDescription>
            </Alert>
          )}
          {errors.quota && (
            <Alert variant="destructive" data-testid="wizard-quota-full">
              <AlertDescription>{errors.quota}</AlertDescription>
            </Alert>
          )}

          {stepId === "type" && (
            <TypeStep s={s} set={set} tplFor={tplFor} errors={errors} />
          )}

          {stepId === "version" && (
            <VersionStep s={s} set={set} q={versionsQ} />
          )}

          {stepId === "name" && (
            <div className="space-y-1.5">
              <Label htmlFor={field("name").id}>{w.nameLabel}</Label>
              <Input {...field("name")} value={s.name} maxLength={100} placeholder={w.namePlaceholder} onChange={(e) => set({ name: e.target.value })} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), next())} autoComplete="off" />
              <p id={`${baseId}-name-hint`} className="text-xs text-muted-foreground">
                {w.nameHint}
              </p>
              {err("name")}
            </div>
          )}

          {stepId === "resources" && (
            <div className="grid gap-4 sm:grid-cols-3">
              {(
                [
                  ["ramMb", w.ram, bounds.ram, s.kind === "velocity" ? null : w.recommended(2048)],
                  ["cpuPct", w.cpu, bounds.cpu, w.cpuHint],
                  ["diskMb", w.disk, bounds.disk, null],
                ] as const
              ).map(([k, label, b, hint]) => (
                <div key={k} className="space-y-1.5">
                  <Label htmlFor={field(k).id}>{label}</Label>
                  <Input {...field(k)} type="number" inputMode="numeric" min={b.min} max={b.max} value={s[k]} onChange={(e) => set({ [k]: e.target.value } as Partial<WizardState>)} />
                  <p id={`${baseId}-${k}-hint`} className="text-xs text-muted-foreground">
                    {!admin ? w.left(b.max) : null}
                    {!admin && hint ? " · " : null}
                    {hint}
                  </p>
                  {err(k)}
                </div>
              ))}
            </div>
          )}

          {stepId === "placement" && (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={field("nodeId").id}>{w.node}</Label>
                  <Select {...field("nodeId")} value={nodeId ?? ""} onChange={(e) => set({ nodeId: Number(e.target.value), allocationId: null })} disabled={!nodes.length}>
                    {!nodes.length && <option value="">{w.noNodes}</option>}
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                  </Select>
                  {err("nodeId")}
                </div>
                <div className="space-y-1.5">
                  {admin ? (
                    <>
                      <Label htmlFor={field("allocationId").id}>{w.port}</Label>
                      <Select {...field("allocationId")} value={allocationId ?? ""} onChange={(e) => set({ allocationId: Number(e.target.value) })} disabled={!free.length}>
                        {!free.length && <option value="">{allocations.isPending ? t.common.loading : w.noFreePort}</option>}
                        {free.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.ip}:{a.port}
                          </option>
                        ))}
                      </Select>
                      {err("allocationId")}
                    </>
                  ) : (
                    <>
                      <span className="text-sm font-medium">{w.port}</span>
                      <p className="text-sm text-muted-foreground" data-testid="port-auto">
                        {w.portAuto}
                      </p>
                    </>
                  )}
                </div>
              </div>
              {admin && <p className="text-xs text-muted-foreground">{w.ownerSelf}</p>}
            </div>
          )}

          {stepId === "options" && (
            <div className="space-y-5">
              <div className="space-y-2">
                <label className="flex items-start gap-3">
                  <Checkbox className="mt-0.5" checked={s.sleep && sleepSupported(s.kind)} disabled={!sleepSupported(s.kind)} onChange={(e) => set({ sleep: e.target.checked })} data-testid="opt-sleep" />
                  <span>
                    <span className="block text-sm font-medium">{w.sleep}</span>
                    <span className="block text-xs text-muted-foreground">{sleepSupported(s.kind) ? w.sleepHint : w.sleepUnsupported}</span>
                  </span>
                </label>
                {s.sleep && sleepSupported(s.kind) && (
                  <div className="ml-7 max-w-48 space-y-1.5">
                    <Label htmlFor={field("sleepMinutes").id}>{w.sleepMinutes}</Label>
                    <Input {...field("sleepMinutes")} type="number" min={1} max={1440} value={s.sleepMinutes} onChange={(e) => set({ sleepMinutes: e.target.value })} />
                    {err("sleepMinutes")}
                  </div>
                )}
              </div>
              {whitelistSupported(s.kind) && (
                <div className="space-y-2">
                  <label className="flex items-start gap-3">
                    <Checkbox className="mt-0.5" checked={s.whitelist} onChange={(e) => set({ whitelist: e.target.checked })} data-testid="opt-whitelist" />
                    <span>
                      <span className="block text-sm font-medium">{w.whitelist}</span>
                      <span className="block text-xs text-muted-foreground">{w.whitelistHint}</span>
                    </span>
                  </label>
                  {s.whitelist && (
                    <div className="ml-7 space-y-1.5">
                      <Label htmlFor={field("whitelistNames").id}>{w.whitelistNames}</Label>
                      <textarea
                        {...field("whitelistNames")}
                        rows={3}
                        value={s.whitelistNames}
                        onChange={(e) => set({ whitelistNames: e.target.value })}
                        className="w-full rounded-lg border border-input bg-background/40 px-3 py-2 font-mono text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25"
                        spellCheck={false}
                      />
                      {err("whitelistNames")}
                    </div>
                  )}
                </div>
              )}
              {s.kind !== "velocity" && (
                <div className="space-y-1.5 rounded-xl border border-border p-3">
                  <label className="flex items-start gap-3">
                    <Checkbox className="mt-0.5" checked={s.eula} onChange={(e) => set({ eula: e.target.checked })} aria-invalid={errors.eula ? true : undefined} aria-describedby={errors.eula ? `${baseId}-eula-err` : undefined} data-testid="opt-eula" />
                    <span className="text-sm font-medium">{w.eula}</span>
                  </label>
                  <a href={EULA_URL} target="_blank" rel="noreferrer noopener" className="ml-7 inline-block text-xs text-primary underline-offset-4 hover:underline">
                    {w.eulaLink}
                  </a>
                  {err("eula")}
                </div>
              )}
            </div>
          )}

          {stepId === "summary" && (
            <dl className="divide-y divide-border rounded-xl border border-border text-sm" data-testid="wizard-summary">
              <SumRow label={w.sumType} onEdit={() => go(0)} editLabel={w.edit}>
                {s.kind ? w.types[s.kind].name : "—"}
                {s.modpack && s.kind === "modpack" && ` · ${s.modpack.name}`}
              </SumRow>
              <SumRow label={w.sumVersion} onEdit={() => go(1)} editLabel={w.edit}>
                {s.kind === "modpack" ? w.versionFromPack : [s.version === "latest" ? w.latest : s.version, s.version !== "latest" && s.build !== "latest" ? `build ${s.build}` : null, s.kind === "fabric" ? `loader ${s.loader === "latest" ? w.loaderLatest : s.loader}` : null].filter(Boolean).join(" · ")}
              </SumRow>
              <SumRow label={w.sumName} onEdit={() => go(2)} editLabel={w.edit}>
                {s.name.trim()}
              </SumRow>
              <SumRow label={w.sumResources} onEdit={() => go(3)} editLabel={w.edit}>
                {s.ramMb} MB · {s.cpuPct}% CPU · {s.diskMb} MB
              </SumRow>
              <SumRow label={w.sumPlacement} onEdit={() => go(4)} editLabel={w.edit}>
                {node?.name ?? "—"} · {admin ? (free.find((a) => a.id === allocationId) ? `${free.find((a) => a.id === allocationId)!.ip}:${free.find((a) => a.id === allocationId)!.port}` : "—") : w.portAuto}
              </SumRow>
              <SumRow label={w.sumOptions} onEdit={() => go(5)} editLabel={w.edit}>
                {[s.sleep && sleepSupported(s.kind) ? w.sumSleep(Number(s.sleepMinutes)) : null, s.whitelist && whitelistSupported(s.kind) ? w.sumWhitelist(parseNames(s.whitelistNames).length) : null].filter(Boolean).join(" · ") || w.sumNone}
              </SumRow>
            </dl>
          )}
          {stepId === "summary" && <p className="text-xs text-muted-foreground">{w.afterCreate}</p>}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
            <Button variant="ghost" size="sm" onClick={() => (clearState(me.user.id), setS(initialState()), setShown(new Set()), setMaxStep(0), setServerError(null))} disabled={pending} data-testid="wizard-reset">
              {w.reset}
            </Button>
            <div className="flex gap-2">
              {s.step > 0 && (
                <Button variant="outline" onClick={() => go(s.step - 1)} disabled={pending} data-testid="wizard-back">
                  {w.back}
                </Button>
              )}
              {stepId === "summary" ? (
                <Button onClick={() => void submit()} disabled={pending} data-testid="wizard-create">
                  {pending && <Spinner />} {pending ? w.creating : w.create}
                </Button>
              ) : (
                <Button onClick={next} data-testid="wizard-next">
                  {w.next}
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
      <p className="text-center text-xs text-muted-foreground">{w.restoreNote}</p>
    </div>
  );
}

function SumRow({ label, children, onEdit, editLabel }: { label: string; children: ReactNode; onEdit: () => void; editLabel: string }) {
  return (
    <div className="flex items-start gap-3 px-4 py-3">
      <dt className="w-32 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1 break-words">{children}</dd>
      <Button variant="link" size="sm" className="h-auto p-0" onClick={onEdit} aria-label={`${editLabel}: ${label}`}>
        {editLabel}
      </Button>
    </div>
  );
}

function TypeStep({ s, set, tplFor, errors }: { s: WizardState; set: (p: Partial<WizardState>) => void; tplFor: (k: WizardKind) => Tpl | undefined; errors: Errors }) {
  const w = useT().onb.wizard;
  const name = useId();
  return (
    <div className="space-y-4">
      <fieldset className="space-y-2" aria-describedby={errors.kind ? `${name}-err` : undefined}>
        <legend className="mb-2 text-sm text-muted-foreground">{w.typeHint}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {KINDS.map((k) => {
            const ok = !!tplFor(k);
            const Icon = KIND_ICON[k];
            const on = s.kind === k;
            return (
              <label
                key={k}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring motion-reduce:transition-none",
                  on ? "border-primary bg-primary/10" : "border-border hover:bg-accent/50",
                  !ok && "cursor-not-allowed opacity-55",
                )}
                data-testid={`kind-${k}`}
              >
                <input type="radio" name={name} value={k} checked={on} disabled={!ok} onChange={() => set({ kind: k, version: "latest", build: "latest", loader: "latest", ...(k !== "modpack" ? { modpack: null } : {}), ramMb: "", cpuPct: "", diskMb: "" })} className="sr-only" />
                <Icon className={cn("mt-0.5 size-5 shrink-0", on ? "text-primary" : "text-muted-foreground")} aria-hidden />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{w.types[k].name}</span>
                  <span className="block text-xs text-muted-foreground">{ok ? w.types[k].text : w.typeUnavailable}</span>
                </span>
              </label>
            );
          })}
        </div>
        {errors.kind && (
          <p id={`${name}-err`} className="text-xs text-destructive" role="alert">
            {errors.kind}
          </p>
        )}
      </fieldset>
      {s.kind === "modpack" && <ModpackPicker s={s} set={set} error={errors.modpack} />}
    </div>
  );
}

function ModpackPicker({ s, set, error }: { s: WizardState; set: (p: Partial<WizardState>) => void; error?: string }) {
  const t = useT();
  const w = t.onb.wizard;
  const id = useId();
  const [source, setSource] = useState<ModpackSearchSource>(s.modpack?.source ?? "modrinth");
  const [query, setQuery] = useState("");
  const term = useDebounced(query.trim(), 250);
  const search = trpc.content.searchModpacks.useQuery({ source, query: term }, { retry: false, staleTime: 60_000, placeholderData: (prev) => prev });
  const cfOff = errorInfo(search.error).message === "CURSEFORGE_DISABLED";
  const hits: ContentHit[] = search.data?.hits ?? [];
  return (
    <div className="space-y-3 rounded-xl border border-border p-3 sm:p-4" data-testid="modpack-picker">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-src`}>{w.modpackSource}</Label>
          <Select id={`${id}-src`} value={source} onChange={(e) => setSource(e.target.value as ModpackSearchSource)} className="w-40">
            <option value="modrinth">Modrinth</option>
            <option value="curseforge">CurseForge</option>
          </Select>
        </div>
        <div className="min-w-48 flex-1 space-y-1.5">
          <Label htmlFor={`${id}-q`}>{w.modpackSearch}</Label>
          <Input id={`${id}-q`} type="search" value={query} placeholder={w.modpackSearchPlaceholder} onChange={(e) => setQuery(e.target.value)} autoComplete="off" />
        </div>
      </div>
      {cfOff ? (
        <p className="text-sm text-muted-foreground" data-testid="curseforge-off">
          {w.curseforgeOff}
        </p>
      ) : search.error ? (
        <p className="text-sm text-destructive">{errorText(search.error)}</p>
      ) : search.isPending ? (
        <Skeleton className="h-24 rounded-lg" />
      ) : hits.length === 0 ? (
        <p className="text-sm text-muted-foreground">{w.modpackNone}</p>
      ) : (
        <fieldset aria-label={w.modpackSearch} className="max-h-72 space-y-1 overflow-y-auto">
          {hits.map((h) => {
            const on = s.modpack?.projectId === h.projectId && s.modpack.source === h.source;
            return (
              <label key={`${h.source}:${h.projectId}`} className={cn("flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring", on ? "border-primary bg-primary/10" : "border-transparent hover:bg-accent/50")} data-testid="modpack-hit">
                <input type="radio" name={`${id}-pack`} checked={on} onChange={() => set({ modpack: { source: h.source as ModpackSearchSource, projectId: h.projectId, name: h.name } })} className="mt-1 accent-primary" />
                {h.iconUrl ? <img src={h.iconUrl} alt="" className="size-8 shrink-0 rounded" loading="lazy" /> : <Boxes className="size-8 shrink-0 text-muted-foreground" aria-hidden />}
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{h.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {w.modpackBy(h.author)} · {w.modpackDownloads(h.downloads.toLocaleString())}
                  </span>
                  <span className="line-clamp-2 text-xs text-muted-foreground">{h.description}</span>
                </span>
              </label>
            );
          })}
        </fieldset>
      )}
      {s.modpack && <p className="text-sm" data-testid="modpack-selected">{w.modpackSelected(s.modpack.name)}</p>}
      {error && (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function VersionStep({ s, set, q }: { s: WizardState; set: (p: Partial<WizardState>) => void; q: { data?: { variables: { version: string | null; build: string | null; loader: string | null }; versions: Array<{ id: string; stable: boolean }>; builds: string[]; loaderVersions: Array<{ id: string; stable: boolean }> }; isPending: boolean; error: unknown } }) {
  const w = useT().onb.wizard;
  const id = useId();
  if (s.kind === "modpack") return <p className="text-sm text-muted-foreground" data-testid="version-from-pack">{w.versionFromPack}</p>;
  if (q.isPending && !q.data) return <Skeleton className="h-20 rounded-lg" />;
  const d = q.data;
  const versions = (d?.versions ?? []).filter((v) => s.showPre || v.stable || v.id === s.version);
  const label = s.kind === "velocity" ? w.velocityVersionLabel : w.versionLabel;
  return (
    <div className="space-y-4">
      {q.error ? <p className="text-sm text-muted-foreground">{w.versionsFailed}</p> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-v`}>{label}</Label>
          <Select id={`${id}-v`} value={s.version} onChange={(e) => set({ version: e.target.value, build: "latest" })} data-testid="version-select">
            <option value="latest">{w.latest}</option>
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                {v.id}
              </option>
            ))}
          </Select>
          {d?.versions.some((v) => !v.stable) && (
            <label className="flex items-center gap-2 pt-1 text-xs text-muted-foreground">
              <Checkbox checked={s.showPre} onChange={(e) => set({ showPre: e.target.checked })} /> {w.prerelease}
            </label>
          )}
        </div>
        {d?.variables.build && s.version !== "latest" && (
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-b`}>{w.build}</Label>
            <Select id={`${id}-b`} value={s.build} onChange={(e) => set({ build: e.target.value })} data-testid="build-select">
              <option value="latest">{w.buildLatest}</option>
              {d.builds.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </Select>
          </div>
        )}
        {d?.variables.loader && (
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-l`}>{w.loader}</Label>
            <Select id={`${id}-l`} value={s.loader} onChange={(e) => set({ loader: e.target.value })} data-testid="loader-select">
              <option value="latest">{w.loaderLatest}</option>
              {d.loaderVersions.filter((v) => v.stable || s.showPre).map((v) => (
                <option key={v.id} value={v.id}>
                  {v.id}
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>
    </div>
  );
}
