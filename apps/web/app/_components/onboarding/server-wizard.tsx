"use client";
/**
 * Wizard "Nieuwe server" voor games en websites (niet Minecraft, die heeft een eigen wizard): naam, de
 * variabelen die de gebruiker mag invullen, middelen, node en poorten, bij websites optioneel een domein, bij
 * one-click apps het beheerdersaccount, en een samenvatting. Aanmaken via de bestaande procedures; daarna naar de
 * serverpagina, waar de vervolgstappen (installatie, app) live lopen. De staat blijft in dit tabblad bewaard.
 */
import type { Me } from "@panel/api";
import { Hostname } from "@panel/api/schemas";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import { hostNodes } from "@/app/_lib/nodes";
import { DomainVerifyHint } from "@/app/_components/domains/domain-verification";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { SizeInput } from "@/app/_components/ui/size-input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { wwwCounterpart } from "@/app/_lib/dns";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";
import { choiceText } from "./server-chooser";
import {
  autoAllocations,
  buildSrvVariables,
  clearSrvState,
  defaultLimits,
  findChoice,
  firstInvalidSrvStep,
  initialSrvState,
  loadSrvState,
  normalizeHost,
  patternOptions,
  portRange,
  portSlots,
  portsWanted,
  saveSrvState,
  srvStepForError,
  stepsFor,
  validateSrvStep,
  variableValue,
  type FreeAlloc,
  type SrvStepContext,
  type SrvWizardState,
  type StepId,
  type WizardTemplate,
} from "./server-wizard-state";
import { useServerCatalog } from "./use-server-catalog";
import { SumRow, WizardStepNav } from "./wizard-parts";
import { boundsFor, saveFollowUp, type Errors, type FollowUp } from "./wizard-state";

export function ServerWizard({ me, choiceKey }: { me: Me; choiceKey: string }) {
  const t = useT();
  const x = t.swz;
  const w = t.onb.wizard;
  const router = useRouter();
  const utils = trpc.useUtils();
  const d = useServerCatalog(me);
  const admin = d.admin;
  const choice = findChoice(d.catalog, choiceKey);
  const web = !!choice && choice.category !== "games";

  const [s, setS] = useState<SrvWizardState | null>(null);
  const [shown, setShown] = useState<Set<StepId>>(new Set());
  const [serverError, setServerError] = useState<{ step: StepId | null; message: string } | null>(null);
  const [maxStep, setMaxStep] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const baseId = useId();

  // Staat uit dit tabblad (pas als de keuze bekend is: de standaardtemplate hangt ervan af).
  useEffect(() => {
    if (!choice || s) return;
    const saved = loadSrvState(me.user.id, choice.key);
    const ok = saved && choice.slugs.includes(saved.slug) ? saved : null;
    setS(ok ?? initialSrvState(choice.slugs[0]!));
    setMaxStep(ok?.step ?? 0);
  }, [choice, s, me.user.id]);
  useEffect(() => {
    if (s && choice) saveSrvState(me.user.id, choice.key, s);
  }, [s, choice, me.user.id]);
  const set = (patch: Partial<SrvWizardState>) => setS((cur) => (cur ? { ...cur, ...patch } : cur));

  // ---------- template en keuzelijsten ----------
  const adminList = trpc.admin.templates.list.useQuery(undefined, { enabled: admin });
  const summaryOf = (slug: string | undefined) => (admin ? adminList.data?.find((y) => y.slug === slug) : d.quota?.templates.find((y) => y.slug === slug));
  const cur = summaryOf(s?.slug);
  const detail = trpc.admin.templates.get.useQuery({ id: cur?.id ?? 0 }, { enabled: admin && !!cur, staleTime: 60_000, placeholderData: (prev) => prev });
  const tpl: WizardTemplate | undefined = useMemo(() => {
    if (!cur) return undefined;
    if (admin) {
      // Bij een andere PHP-versie de vorige template tonen tot de nieuwe er is (zelfde variabelen), niet het hele scherm.
      const dt = detail.data?.id === cur.id || detail.isPlaceholderData ? detail.data : undefined;
      if (!dt) return undefined;
      return { ...dt, variables: dt.variables.filter((v) => v.userEditable), ports: dt.ports, recommended: dt.recommended };
    }
    const q = d.quota?.templates.find((y) => y.id === cur.id);
    if (!q) return undefined;
    return { id: q.id, slug: q.slug, name: q.name, type: q.type, description: q.description ?? null, variables: (q.variables ?? []).filter((v) => v.userEditable), ports: q.ports ?? [], recommended: q.recommended ?? null };
  }, [admin, cur, detail.data, d.quota]);

  const adminNodes = trpc.admin.nodes.list.useQuery(undefined, { enabled: admin, select: hostNodes });
  const settings = trpc.admin.settings.get.useQuery(undefined, { enabled: admin });
  const nodes = useMemo(
    () =>
      (admin
        ? (adminNodes.data ?? []).map((n) => ({ id: n.id, name: n.name, maxRamMb: n.maxRamMb, maxDiskMb: n.maxDiskMb, isLocal: n.isLocal, supportsDomains: n.supportsDomains }))
        : (d.quota?.nodes ?? []).map((n) => ({ id: n.id, name: n.name, maxRamMb: 0, maxDiskMb: 0, isLocal: false, supportsDomains: n.supportsDomains }))
      ).filter((n) => !web || n.supportsDomains),
    [admin, adminNodes.data, d.quota, web],
  );
  const nodeId = s?.nodeId != null && nodes.some((n) => n.id === s.nodeId) ? s.nodeId : ((nodes.find((n) => n.isLocal) ?? nodes[0])?.id ?? null);
  const node = nodes.find((n) => n.id === nodeId);
  const allocQ = trpc.admin.allocations.list.useQuery({ nodeId: nodeId ?? 0 }, { enabled: admin && !web && nodeId != null });
  const free: FreeAlloc[] = useMemo(() => (allocQ.data ?? []).filter((a) => a.serverUuid === null).map((a) => ({ id: a.id, ip: a.ip, port: a.port })), [allocQ.data]);
  const slots = portSlots(tpl);
  const explicit = s?.allocationIds && s.allocationIds.length === slots.length && s.allocationIds.every((id) => id == null || free.some((a) => a.id === id)) ? s.allocationIds : null;
  const allocIds = explicit ?? autoAllocations(slots, free);
  const allocations = allocIds.map((id) => free.find((a) => a.id === id) ?? null);
  const pr = portRange(tpl, d.quota);
  const bounds = boundsFor(admin, d.quota, node);

  // Eigen server voor de TXT-waarde van de domeinverificatie (die hoort bij de eigenaar, niet bij de server).
  const own = trpc.servers.list.useQuery(undefined, { enabled: web, staleTime: 60_000 });
  const ownUuid = own.data?.find((y) => y.isOwner)?.uuid ?? null;

  const steps = choice ? stepsFor(choice, tpl) : [];
  const step = s ? Math.min(s.step, Math.max(0, steps.length - 1)) : 0;
  const stepId = steps[step] ?? "name";

  // Standaardlimieten zodra je bij de middelen komt.
  useEffect(() => {
    if (!s || !choice || stepId !== "resources" || s.ramMb !== "") return;
    const want = defaultLimits(tpl, choice, admin, settings.data?.defaultLimitsByType, { ramMb: bounds.ram.max, diskMb: bounds.disk.max });
    const cap = (n: number, b: { min: number; max: number }) => String(Math.max(b.min, Math.min(n, b.max)));
    set({ ramMb: cap(want.ramMb, bounds.ram), cpuPct: cap(want.cpuPct, { min: Math.max(1, bounds.cpu.min), max: bounds.cpu.max }), diskMb: cap(want.diskMb, bounds.disk) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stepId, s?.ramMb, tpl, settings.data, admin]);

  const ctx: SrvStepContext = { admin, web, tpl, bounds, quotaFull: d.quotaFull, nodeAvailable: nodeId != null, allocations, portRange: pr };
  const full = s ? { ...s, nodeId } : null;
  const errors: Errors = full && shown.has(stepId) ? validateSrvStep(stepId, full, ctx, t) : {};
  if (serverError && serverError.step === stepId) errors.server = serverError.message;
  if (serverError && serverError.step === null && stepId === "summary") errors.server = serverError.message;

  const go = (i: number) => {
    set({ step: i });
    setMaxStep((m) => Math.max(m, i));
    requestAnimationFrame(() => heading.current?.focus());
  };
  const next = () => {
    if (!full) return;
    const e = validateSrvStep(stepId, full, ctx, t);
    setShown((c) => new Set(c).add(stepId));
    if (Object.keys(e).length) return;
    if (serverError?.step === stepId) setServerError(null);
    go(step + 1);
  };

  const createOwn = trpc.servers.create.useMutation();
  const createAdmin = trpc.admin.servers.create.useMutation();
  const addDomain = trpc.domains.add.useMutation();
  const pending = createOwn.isPending || createAdmin.isPending || addDomain.isPending;
  const tplLoading = admin && detail.isPlaceholderData;

  async function submit() {
    if (!s || !full || !choice || !tpl || tplLoading || nodeId == null) return;
    const bad = firstInvalidSrvStep(steps, full, ctx, t);
    if (bad >= 0) {
      setShown(new Set(steps));
      go(bad);
      return;
    }
    setServerError(null);
    const variables = buildSrvVariables(s, tpl);
    const limits = { ramMb: Number(s.ramMb), cpuPct: Number(s.cpuPct), diskMb: Number(s.diskMb) };
    let created;
    try {
      created = admin
        ? await createAdmin.mutateAsync({ name: s.name.trim(), ownerId: me.user.id, nodeId, templateId: tpl.id, limits: { ...limits, swapMb: 0 }, allocationIds: web ? [] : allocIds.filter((id): id is number => id != null), variables, startOnInstall: true })
        : await createOwn.mutateAsync({ name: s.name.trim(), templateId: tpl.id, nodeId, limits, ports: web ? 1 : portsWanted(s, pr), variables });
    } catch (e) {
      const target = srvStepForError(e, steps);
      setServerError({ step: target, message: errorText(e) });
      go(target ? steps.indexOf(target) : steps.length - 1);
      return;
    }
    const f: FollowUp = { createdAt: Date.now(), generic: true };
    if (web && s.domain) {
      const host = normalizeHost(s.hostname);
      f.domain = { hostname: host };
      try {
        await addDomain.mutateAsync({ uuid: created.uuid, hostname: host });
        const counterpart = wwwCounterpart(host);
        if (s.www && !host.startsWith("*.") && Hostname.safeParse(counterpart).success) await addDomain.mutateAsync({ uuid: created.uuid, hostname: counterpart, redirectTo: host });
      } catch (e) {
        f.domain.error = errorText(e);
      }
    }
    if (choice.app) f.app = { id: choice.app.id, name: choice.app.name, admin: choice.app.admin && s.appAdmin ? { username: s.appUser, email: s.appEmail.trim() } : null };
    saveFollowUp(created.uuid, f);
    clearSrvState(me.user.id, choice.key);
    void utils.servers.list.invalidate();
    void utils.account.quota.invalidate();
    if (admin) void utils.admin.servers.list.invalidate(), void utils.admin.allocations.list.invalidate();
    router.push(`/servers/${created.uuid}`);
  }

  // ---------- laden en toegang ----------
  if (d.loading) return <Skeleton className="h-96 rounded-2xl" data-testid="wizard-loading" />;
  const loadError = d.error ?? (admin ? (adminNodes.error ?? detail.error) : null);
  if (loadError)
    return (
      <Alert variant="destructive">
        <AlertDescription>
          {x.loadFailed} {errorText(loadError)}
        </AlertDescription>
      </Alert>
    );
  if (!d.allowed)
    return (
      <Alert data-testid="wizard-not-allowed">
        <AlertDescription>{x.notAllowed}</AlertDescription>
      </Alert>
    );
  if (!choice)
    return (
      <Alert data-testid="wizard-unknown-choice">
        <AlertDescription className="space-y-2">
          <p>{x.unknownChoice}</p>
          <Link href="/servers/new" className="text-primary underline-offset-4 hover:underline">
            {x.backToChoice}
          </Link>
        </AlertDescription>
      </Alert>
    );
  if (!s || !tpl || (admin && (adminNodes.isPending || settings.isPending))) return <Skeleton className="h-96 rounded-2xl" data-testid="wizard-loading" />;

  const label = choiceText(choice, x).name;
  const field = (k: string) => ({ id: `${baseId}-${k}`, "aria-invalid": errors[k] ? true : undefined, "aria-describedby": errors[k] ? `${baseId}-${k}-err` : `${baseId}-${k}-hint` });
  const err = (k: string) =>
    errors[k] ? (
      <p id={`${baseId}-${k}-err`} className="text-xs text-destructive" role="alert">
        {errors[k]}
      </p>
    ) : null;
  const reset = () => (clearSrvState(me.user.id, choice.key), setS(initialSrvState(choice.slugs[0]!)), setShown(new Set()), setMaxStep(0), setServerError(null));
  const goTo = (id: StepId) => go(steps.indexOf(id));
  const phpChoices = choice.slugs.length > 1 ? choice.slugs.map((slug) => summaryOf(slug)).filter((y): y is NonNullable<typeof y> => !!y) : [];
  const host = normalizeHost(s.hostname);
  const counterpart = host ? wwwCounterpart(host) : "";

  return (
    <div className="mx-auto max-w-3xl space-y-5" data-testid="server-wizard" data-choice={choice.key}>
      <WizardStepNav label={x.wizardTitle(label)} steps={steps.map((id) => ({ id, label: x.steps[id] }))} current={step} maxStep={maxStep} disabled={pending} onGo={go} />

      <Card>
        <CardContent className="space-y-5 p-5 sm:p-6">
          <div className="space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{w.stepOf(step + 1, steps.length, x.steps[stepId])}</p>
            <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold outline-none" data-testid="wizard-heading">
              {x.steps[stepId]}
            </h2>
          </div>

          {errors.server && (
            <Alert variant="destructive" data-testid="wizard-server-error">
              <AlertDescription className="space-y-1">
                <p>{errors.server}</p>
                {stepId === "name" && (
                  <Link href="/servers/new" className="text-xs underline underline-offset-4">
                    {x.backToChoice}
                  </Link>
                )}
              </AlertDescription>
            </Alert>
          )}
          {errors.quota && (
            <Alert variant="destructive" data-testid="wizard-quota-full">
              <AlertDescription>{errors.quota}</AlertDescription>
            </Alert>
          )}

          {stepId === "name" && (
            <div className="space-y-1.5">
              <Label htmlFor={field("name").id}>{w.nameLabel}</Label>
              <Input {...field("name")} value={s.name} maxLength={100} placeholder={choiceText(choice, x).name} onChange={(e) => set({ name: e.target.value })} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), next())} autoComplete="off" />
              <p id={`${baseId}-name-hint`} className="text-xs text-muted-foreground">
                {w.nameHint}
              </p>
              {err("name")}
            </div>
          )}

          {stepId === "settings" && (
            <div className="space-y-4" data-testid="wizard-settings">
              {phpChoices.length > 1 && (
                <div className="space-y-1.5">
                  <Label htmlFor={field("php").id}>{x.phpVersion}</Label>
                  <Select {...field("php")} value={s.slug} onChange={(e) => set({ slug: e.target.value })} data-testid="php-version">
                    {phpChoices.map((p) => (
                      <option key={p.slug} value={p.slug}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                  <p id={`${baseId}-php-hint`} className="text-xs text-muted-foreground">
                    {x.phpVersionHint}
                  </p>
                </div>
              )}
              {tpl.variables.length === 0 && phpChoices.length <= 1 && <p className="text-sm text-muted-foreground">{x.settingsNone}</p>}
              <div className="grid gap-4 sm:grid-cols-2">
                {tpl.variables.map((v) => {
                  const k = `var-${v.key}`;
                  const opts = patternOptions(v.pattern);
                  const value = variableValue(s, v);
                  const onChange = (val: string) => set({ vars: { ...s.vars, [v.key]: val } });
                  return (
                    <div key={v.key} className="space-y-1.5">
                      <Label htmlFor={field(k).id}>{v.name}</Label>
                      {opts ? (
                        <Select {...field(k)} value={value} onChange={(e) => onChange(e.target.value)}>
                          {!opts.includes(value) && <option value={value}>{value || "—"}</option>}
                          {opts.map((o) => (
                            <option key={o} value={o}>
                              {o}
                            </option>
                          ))}
                        </Select>
                      ) : (
                        <Input {...field(k)} value={value} placeholder={v.default} onChange={(e) => onChange(e.target.value)} autoComplete="off" spellCheck={false} />
                      )}
                      <p id={`${baseId}-${k}-hint`} className="text-xs text-muted-foreground">
                        {v.description ? `${v.description} · ` : ""}
                        <code className="font-mono">{v.key}</code>
                      </p>
                      {err(k)}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {stepId === "resources" && (
            <div className="space-y-3">
              <div className="grid gap-4 sm:grid-cols-3">
                {(
                  [
                    ["ramMb", w.ram, bounds.ram, tpl.recommended?.ramMb ? w.recommended(tpl.recommended.ramMb) : null],
                    ["cpuPct", w.cpu, bounds.cpu, w.cpuHint],
                    ["diskMb", w.disk, bounds.disk, tpl.recommended?.diskMb ? w.recommended(tpl.recommended.diskMb) : null],
                  ] as const
                ).map(([k, lbl, b, hint]) => (
                  <div key={k} className="space-y-1.5">
                    <Label htmlFor={field(k).id}>{lbl}</Label>
                    {k === "cpuPct" ? (
                      <>
                        <Input {...field(k)} type="number" inputMode="numeric" min={b.min} max={b.max} value={s[k]} onChange={(e) => set({ [k]: e.target.value } as Partial<SrvWizardState>)} />
                        <p id={`${baseId}-${k}-hint`} className="text-xs text-muted-foreground">
                          {!admin ? w.left(b.max) : null}
                          {!admin && hint ? " · " : null}
                          {hint}
                        </p>
                      </>
                    ) : (
                      <SizeInput
                        id={field(k).id}
                        label={lbl}
                        aria-invalid={field(k)["aria-invalid"]}
                        aria-describedby={errors[k] ? `${baseId}-${k}-err` : undefined}
                        min={b.min}
                        max={b.max}
                        showBounds={!admin}
                        hint={hint}
                        value={s[k]}
                        onChange={(mb) => set({ [k]: mb } as Partial<SrvWizardState>)}
                      />
                    )}
                    {err(k)}
                  </div>
                ))}
              </div>
            </div>
          )}

          {stepId === "placement" && (
            <div className="space-y-4">
              <div className="space-y-1.5 sm:max-w-sm">
                <Label htmlFor={field("nodeId").id}>{w.node}</Label>
                <Select {...field("nodeId")} value={nodeId ?? ""} onChange={(e) => set({ nodeId: Number(e.target.value), allocationIds: null })} disabled={!nodes.length}>
                  {!nodes.length && <option value="">{web ? x.noWebNode : w.noNodes}</option>}
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name}
                    </option>
                  ))}
                </Select>
                {err("nodeId")}
              </div>
              {web ? (
                <p className="text-sm text-muted-foreground">{x.webNoPorts}</p>
              ) : admin ? (
                <fieldset className="space-y-3" data-testid="port-slots">
                  <legend className="mb-1 text-sm font-medium">{x.ports}</legend>
                  {allocQ.isPending ? (
                    <Skeleton className="h-16 rounded-lg" />
                  ) : (
                    slots.map((p, i) => {
                      const k = `port-${i}`;
                      return (
                        <div key={p.env} className="grid gap-1.5 sm:grid-cols-[minmax(0,1fr)_14rem] sm:items-center">
                          <Label htmlFor={field(k).id} className="flex flex-wrap items-center gap-2">
                            <span>{p.name ?? (i === 0 ? w.port : p.env)}</span>
                            <Badge variant={i === 0 ? "default" : "secondary"}>{t.ports[p.protocol]}</Badge>
                            {p.offset != null && <span className="text-xs font-normal text-muted-foreground">{p.exact ? t.ports.exact(p.offset) : t.ports.usual(p.offset)}</span>}
                            {i > 0 && <span className="text-xs font-normal text-muted-foreground">{p.required ? t.ports.required : t.ports.optional}</span>}
                          </Label>
                          <Select
                            {...field(k)}
                            value={allocIds[i] ?? ""}
                            onChange={(e) => {
                              const ids = [...allocIds];
                              ids[i] = e.target.value === "" ? null : Number(e.target.value);
                              set({ allocationIds: ids });
                            }}
                            data-testid={`port-slot-${i}`}
                          >
                            {(i > 0 || !free.length) && <option value="">{free.length ? x.portNone : w.noFreePort}</option>}
                            {free.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.ip}:{a.port}
                              </option>
                            ))}
                          </Select>
                          <div className="sm:col-span-2">{err(k)}</div>
                        </div>
                      );
                    })
                  )}
                  {tpl.ports.length > 0 && <p className="text-xs text-muted-foreground">{x.firewall}</p>}
                  <p className="text-xs text-muted-foreground">{w.ownerSelf}</p>
                </fieldset>
              ) : (
                <div className="space-y-3" data-testid="ports-auto">
                  <p className="text-sm text-muted-foreground">{x.portsAuto}</p>
                  {pr.max > pr.min && (
                    <div className="space-y-1.5 sm:max-w-48">
                      <Label htmlFor={field("ports").id}>{x.portsCount}</Label>
                      <Input {...field("ports")} type="number" inputMode="numeric" min={pr.min} max={pr.max} value={s.ports === "" ? String(pr.def) : s.ports} onChange={(e) => set({ ports: e.target.value })} />
                    </div>
                  )}
                  <p id={`${baseId}-ports-hint`} className="text-xs text-muted-foreground">
                    {x.portsCountHint(pr.min, Math.max(pr.min, pr.max))}
                  </p>
                  {err("ports")}
                  {tpl.ports.length > 0 && (
                    <ol className="space-y-1 rounded-lg border border-border p-3 text-sm" data-testid="template-ports">
                      {tpl.ports.map((p, i) => {
                        const gets = i < portsWanted(s, pr);
                        return (
                          <li key={p.env} className="flex flex-wrap items-center gap-2">
                            <Badge variant={i === 0 ? "default" : "secondary"}>{t.ports[p.protocol]}</Badge>
                            <span>{p.name ?? p.env}</span>
                            {i > 0 && <span className="text-xs text-muted-foreground">{p.required ? t.ports.required : t.ports.optional}</span>}
                            <span className="ml-auto text-xs text-muted-foreground">{gets ? x.portGets : x.portSkipped}</span>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                  {tpl.ports.length > 0 && <p className="text-xs text-muted-foreground">{x.firewall}</p>}
                </div>
              )}
            </div>
          )}

          {stepId === "domain" && (
            <div className="space-y-4">
              <label className="flex items-start gap-3">
                <Checkbox className="mt-0.5" checked={s.domain} onChange={(e) => set({ domain: e.target.checked })} data-testid="opt-domain" />
                <span>
                  <span className="block text-sm font-medium">{x.domainOn}</span>
                  <span className="block text-xs text-muted-foreground">{x.domainOnHint}</span>
                </span>
              </label>
              {s.domain && (
                <div className="ml-7 space-y-3">
                  <div className="space-y-1.5 sm:max-w-sm">
                    <Label htmlFor={field("hostname").id}>{x.domainLabel}</Label>
                    <Input {...field("hostname")} value={s.hostname} placeholder={x.domainPlaceholder} onChange={(e) => set({ hostname: e.target.value })} autoComplete="off" spellCheck={false} inputMode="url" />
                    {err("hostname")}
                  </div>
                  {host && counterpart && !host.startsWith("*.") && (
                    <label className="flex items-center gap-2 text-sm">
                      <Checkbox checked={s.www} onChange={(e) => set({ www: e.target.checked })} /> {x.domainWww(counterpart)}
                    </label>
                  )}
                  <p id={`${baseId}-hostname-hint`} className="text-xs text-muted-foreground">
                    {x.domainExplain}
                  </p>
                  {ownUuid && (
                    <div className="space-y-1">
                      <p className="text-xs text-muted-foreground">{x.domainVerifyAhead}</p>
                      <DomainVerifyHint uuid={ownUuid} />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {stepId === "app" && choice.app && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">{x.appIntro(choice.app.name)}</p>
              <label className="flex items-start gap-3">
                <Checkbox className="mt-0.5" checked={s.appAdmin} onChange={(e) => set({ appAdmin: e.target.checked })} data-testid="opt-app-admin" />
                <span>
                  <span className="block text-sm font-medium">{x.appAdmin}</span>
                  <span className="block text-xs text-muted-foreground">{s.appAdmin ? x.appAdminHint : x.appAdminOff}</span>
                </span>
              </label>
              {s.appAdmin && (
                <div className="ml-7 grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={field("appUser").id}>{x.appUser}</Label>
                    <Input {...field("appUser")} value={s.appUser} onChange={(e) => set({ appUser: e.target.value })} autoComplete="off" />
                    {err("appUser")}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={field("appEmail").id}>{x.appEmail}</Label>
                    <Input {...field("appEmail")} type="email" value={s.appEmail} onChange={(e) => set({ appEmail: e.target.value })} autoComplete="email" />
                    {err("appEmail")}
                  </div>
                </div>
              )}
            </div>
          )}

          {stepId === "summary" && (
            <dl className="divide-y divide-border rounded-xl border border-border text-sm" data-testid="wizard-summary">
              <SumRow label={x.sumTemplate} onEdit={() => (steps.includes("settings") ? goTo("settings") : router.push("/servers/new"))} editLabel={w.edit}>
                {choice.app ? `${choice.app.name} · ` : ""}
                {tpl.name}
              </SumRow>
              <SumRow label={w.sumName} onEdit={() => goTo("name")} editLabel={w.edit}>
                {s.name.trim()}
              </SumRow>
              {tpl.variables.length > 0 && (
                <SumRow label={x.sumSettings} onEdit={() => goTo("settings")} editLabel={w.edit}>
                  {tpl.variables.map((v) => `${v.name}: ${/PASSWORD|SECRET|TOKEN|GSLT/.test(v.key) && variableValue(s, v) ? "••••" : variableValue(s, v) || "—"}`).join(" · ")}
                </SumRow>
              )}
              <SumRow label={w.sumResources} onEdit={() => goTo("resources")} editLabel={w.edit}>
                {s.ramMb} MB · {s.cpuPct}% CPU · {s.diskMb} MB
              </SumRow>
              <SumRow label={x.steps.placement} onEdit={() => goTo("placement")} editLabel={w.edit}>
                {node?.name ?? "—"}
                {!web && ` · ${admin ? allocations.filter(Boolean).map((a) => `${a!.ip}:${a!.port}`).join(", ") || "—" : x.sumPorts(portsWanted(s, pr))}`}
              </SumRow>
              {web && (
                <SumRow label={x.sumDomain} onEdit={() => goTo("domain")} editLabel={w.edit}>
                  {s.domain ? [host, s.www && counterpart && !host.startsWith("*.") ? `→ ${counterpart}` : null].filter(Boolean).join(" ") : x.sumNoDomain}
                </SumRow>
              )}
              {choice.app && (
                <SumRow label={x.sumApp} onEdit={() => (steps.includes("app") ? goTo("app") : router.push("/servers/new"))} editLabel={w.edit}>
                  {choice.app.name}
                  {choice.app.admin && s.appAdmin ? ` · ${x.sumAppAdmin(s.appUser)}` : ""}
                </SumRow>
              )}
            </dl>
          )}
          {stepId === "summary" && <p className="text-xs text-muted-foreground">{web ? x.afterCreateWeb : x.afterCreateGame}</p>}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
            <div className="flex flex-wrap gap-1">
              <Button variant="ghost" size="sm" onClick={reset} disabled={pending} data-testid="wizard-reset">
                {w.reset}
              </Button>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/servers/new">{x.backToChoice}</Link>
              </Button>
            </div>
            <div className="flex gap-2">
              {step > 0 && (
                <Button variant="outline" onClick={() => go(step - 1)} disabled={pending} data-testid="wizard-back">
                  {w.back}
                </Button>
              )}
              {stepId === "summary" ? (
                <Button onClick={() => void submit()} disabled={pending || tplLoading} data-testid="wizard-create">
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
