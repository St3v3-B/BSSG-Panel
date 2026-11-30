"use client";
import { hostNodes } from "@/app/_lib/nodes";
import type { Plan, PlanInput, PlanItemInput } from "@panel/api";
import { MAX_PLAN_SERVERS } from "@panel/api/schemas";
import { ArrowDown, ArrowUp, Gamepad2, Globe, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { AdminError, Field } from "@/app/_components/admin/nodes";
import { mb, partName, planSummary, PriceText } from "@/app/_components/billing/common";
import { QueryError } from "@/app/_components/query-error";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Badge } from "@/app/_components/ui/badge";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Checkbox } from "@/app/_components/ui/checkbox";
import { Input } from "@/app/_components/ui/input";
import { SizeInput } from "@/app/_components/ui/size-input";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { Spinner } from "@/app/_components/ui/spinner";
import { formatCpuLimit } from "@/app/_lib/format";
import { useT } from "@/app/_lib/i18n";

/** Onderdeel in het formulier; `key` is stabiel voor React en voor unieke ids. */
type ItemForm = Omit<PlanItemInput, "id"> & { id?: number; key: string };
type Form = Omit<PlanInput, "priceCents" | "items"> & { price: string; items: ItemForm[] };

let keySeq = 0;
const nextKey = () => `n${++keySeq}`;

/** Nieuw onderdeel met redelijke standaardwaarden per type. */
export const newItem = (type: "game" | "web"): ItemForm =>
  type === "game"
    ? { key: nextKey(), type, label: "", templateIds: [], nodeIds: null, ramMb: 2048, cpuPct: 100, diskMb: 10_240, maxDatabases: 1, maxBackups: 3, allocations: 1, quantity: 1 }
    : { key: nextKey(), type, label: "", templateIds: [], nodeIds: null, ramMb: 512, cpuPct: 50, diskMb: 2048, maxDatabases: 1, maxBackups: 2, allocations: 0, quantity: 1 };

const empty = (): Form => ({
  name: "",
  description: "",
  items: [],
  mailDomains: 0,
  mailMailboxes: 0,
  mailAliases: 0,
  mailStorageMb: 0,
  maxDnsZones: 0,
  mailSendLimitHour: null,
  mailSendLimitDay: null,
  price: "0.00",
  currency: "EUR",
  visible: true,
  sortOrder: 0,
});

const fromPlan = (p: Plan): Form => {
  const { id: _i, activeSubscriptions: _a, priceCents, items, ...rest } = p;
  return { ...rest, price: (priceCents / 100).toFixed(2), items: items.map(({ templates: _t, ...i }) => ({ ...i, key: `i${i.id}` })) };
};

/** "12,50" of "12.50" → 1250; ongeldig → null. */
export function parsePrice(s: string): number | null {
  const m = /^\s*(\d{1,7})(?:[.,](\d{1,2}))?\s*$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "0").padEnd(2, "0"));
}

type NumKey = "ramMb" | "cpuPct" | "diskMb" | "maxDatabases" | "maxBackups" | "allocations" | "quantity";

/** Eén onderdeel: type (vast), naam, templates, nodes, limieten en aantal. */
function ItemEditor({
  item,
  index,
  count,
  templates,
  nodes,
  onChange,
  onRemove,
  onMove,
}: {
  item: ItemForm;
  index: number;
  count: number;
  templates: Array<{ id: number; name: string; type: "game" | "web" }>;
  nodes: Array<{ id: number; name: string }>;
  onChange: (patch: Partial<ItemForm>) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const all = useT();
  const t = all.billing.admin;
  const bt = all.bundles;
  const name = partName(bt, item);
  const tpls = templates.filter((x) => x.type === item.type);
  const id = (k: string) => `plan-item-${item.key}-${k}`;
  const num = (k: NumKey, label: string, min = 0) => (
    <Field id={id(k)} label={label}>
      {k === "ramMb" || k === "diskMb" ? (
        <SizeInput id={id(k)} label={label} min={min} value={Number.isNaN(item[k]) ? "" : item[k]} onChange={(mb) => onChange({ [k]: mb === "" ? NaN : Number(mb) })} />
      ) : (
        <Input id={id(k)} type="number" min={min} value={Number.isNaN(item[k]) ? "" : item[k]} onChange={(e) => onChange({ [k]: e.target.value === "" ? NaN : Number(e.target.value) })} />
      )}
    </Field>
  );
  return (
    <fieldset className="space-y-4 rounded-lg border border-border p-3 sm:p-4" data-testid="plan-item">
      <legend className="flex items-center gap-2 px-1 text-sm font-medium">
        {item.type === "game" ? <Gamepad2 className="size-4" aria-hidden /> : <Globe className="size-4" aria-hidden />}
        {bt.partTitle(item.type === "game" ? bt.game : bt.web, index + 1)}
      </legend>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 basis-48">
          <Field id={id("label")} label={bt.label}>
            <Input id={id("label")} value={item.label} maxLength={60} placeholder={bt.labelPlaceholder} onChange={(e) => onChange({ label: e.target.value })} />
          </Field>
        </div>
        <div className="w-28">{num("quantity", bt.quantity, 1)}</div>
        <div className="flex gap-1">
          <Button type="button" size="icon" variant="ghost" disabled={index === 0} onClick={() => onMove(-1)} aria-label={bt.moveUp(name)}>
            <ArrowUp />
          </Button>
          <Button type="button" size="icon" variant="ghost" disabled={index === count - 1} onClick={() => onMove(1)} aria-label={bt.moveDown(name)}>
            <ArrowDown />
          </Button>
          <Button type="button" size="icon" variant="ghost" onClick={onRemove} aria-label={bt.remove(name)}>
            <Trash2 />
          </Button>
        </div>
      </div>
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">{t.templates}</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {tpls.map((x) => (
            <label key={x.id} className="flex items-center gap-2 text-sm">
              <Checkbox checked={item.templateIds.includes(x.id)} onChange={(e) => onChange({ templateIds: e.target.checked ? [...item.templateIds, x.id] : item.templateIds.filter((y) => y !== x.id) })} /> {x.name}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="space-y-1.5">
        <legend className="text-sm font-medium">{t.nodes}</legend>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={item.nodeIds === null} onChange={(e) => onChange({ nodeIds: e.target.checked ? null : [] })} /> {t.nodesAuto}
        </label>
        {item.nodeIds !== null && (
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {nodes.map((n) => (
              <label key={n.id} className="flex items-center gap-2 text-sm">
                <Checkbox checked={item.nodeIds!.includes(n.id)} onChange={(e) => onChange({ nodeIds: e.target.checked ? [...item.nodeIds!, n.id] : item.nodeIds!.filter((y) => y !== n.id) })} /> {n.name}
              </label>
            ))}
          </div>
        )}
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-3">
        {num("ramMb", t.ramMb, 64)}
        {num("cpuPct", t.cpuPct, 1)}
        {num("diskMb", t.diskMb, 64)}
        {num("maxDatabases", t.maxDatabases)}
        {num("maxBackups", t.maxBackups)}
        {item.type === "game" && num("allocations", t.allocations, 1)}
      </div>
    </fieldset>
  );
}

function PlanForm({ initial, id, onDone }: { initial: Form; id: number | null; onDone: () => void }) {
  const all = useT();
  const dt = all.ownDns.plan;
  const t = all.billing.admin;
  const bt = all.bundles;
  const utils = trpc.useUtils();
  const templates = trpc.admin.templates.list.useQuery();
  const nodes = trpc.admin.nodes.list.useQuery(undefined, { select: hostNodes });
  const [f, setF] = useState<Form>(initial);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((x) => ({ ...x, [k]: v }));
  const setItem = (key: string, patch: Partial<ItemForm>) => setF((x) => ({ ...x, items: x.items.map((i) => (i.key === key ? { ...i, ...patch } : i)) }));
  const moveItem = (idx: number, dir: -1 | 1) =>
    setF((x) => {
      const items = [...x.items];
      const [it] = items.splice(idx, 1);
      items.splice(idx + dir, 0, it!);
      return { ...x, items };
    });
  const done = async () => {
    await utils.admin.plans.list.invalidate();
    await utils.billing.plans.invalidate();
    onDone();
  };
  const create = trpc.admin.plans.create.useMutation({ onSuccess: done });
  const update = trpc.admin.plans.update.useMutation({ onSuccess: done });
  const price = parsePrice(f.price);
  const total = f.items.reduce((n, i) => n + (Number.isFinite(i.quantity) ? i.quantity : 0), 0);
  const itemsValid = f.items.every((i) => i.templateIds.length > 0);
  const valid = !!f.name.trim() && price !== null && itemsValid && total <= MAX_PLAN_SERVERS;
  const num = (k: "mailDomains" | "mailMailboxes" | "mailAliases" | "mailStorageMb" | "maxDnsZones" | "sortOrder", label: string) => (
    <Field id={`plan-${k}`} label={label}>
      {k === "mailStorageMb" ? (
        <SizeInput id={`plan-${k}`} label={label} min={0} special={{ 0: all.size.none }} value={Number.isNaN(f[k]) ? "" : f[k]} onChange={(mb) => set(k, mb === "" ? NaN : Number(mb))} />
      ) : (
        <Input id={`plan-${k}`} type="number" value={Number.isNaN(f[k]) ? "" : f[k]} onChange={(e) => set(k, e.target.value === "" ? NaN : Number(e.target.value))} />
      )}
    </Field>
  );
  // Verzendlimiet: leeg = standaard (null), 0 = geen limiet.
  const limit = (k: "mailSendLimitHour" | "mailSendLimitDay", label: string) => (
    <Field id={`plan-${k}`} label={label}>
      <Input id={`plan-${k}`} type="number" min={0} placeholder={t.mailSendLimitDefault} value={f[k] === null || Number.isNaN(f[k]) ? "" : f[k]!} onChange={(e) => set(k, e.target.value === "" ? null : Number(e.target.value))} />
    </Field>
  );
  const limitsValid = [f.mailSendLimitHour, f.mailSendLimitDay].every((v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 1_000_000));
  const pending = create.isPending || update.isPending;
  return (
    <Card data-testid="plan-form">
      <CardHeader>
        <CardTitle className="text-base">{id ? t.editPlan : t.newPlan}</CardTitle>
        <p className="text-sm font-medium" data-testid="plan-summary" aria-live="polite">
          {planSummary(bt, f)}
        </p>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (!valid || !limitsValid) return;
            const { price: _p, items, ...rest } = f;
            const body: PlanInput = {
              ...rest,
              name: f.name.trim(),
              priceCents: price!,
              items: items.map(({ key: _k, ...i }) => ({ ...i, label: i.label.trim(), allocations: i.type === "web" ? 0 : i.allocations })),
            };
            if (id) update.mutate({ ...body, id });
            else create.mutate(body);
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="plan-name" label={t.name}>
              <Input id="plan-name" value={f.name} maxLength={100} onChange={(e) => set("name", e.target.value)} />
            </Field>
            {num("sortOrder", t.sortOrder)}
          </div>
          <Field id="plan-description" label={t.description}>
            <textarea id="plan-description" className="min-h-20 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm" maxLength={2000} value={f.description} onChange={(e) => set("description", e.target.value)} />
          </Field>

          <section className="space-y-3" aria-labelledby="plan-parts-title" data-testid="plan-items">
            <div>
              <h3 id="plan-parts-title" className="text-sm font-semibold">
                {bt.parts}
              </h3>
              <p className="text-xs text-muted-foreground">{bt.partsHelp}</p>
              {id !== null && <p className="text-xs text-muted-foreground">{bt.inUseHint}</p>}
            </div>
            {f.items.length === 0 && <p className="text-sm text-muted-foreground">{bt.noParts}</p>}
            {f.items.map((i, idx) => (
              <ItemEditor
                key={i.key}
                item={i}
                index={idx}
                count={f.items.length}
                templates={templates.data ?? []}
                nodes={nodes.data ?? []}
                onChange={(patch) => setItem(i.key, patch)}
                onRemove={() => set("items", f.items.filter((x) => x.key !== i.key))}
                onMove={(dir) => moveItem(idx, dir)}
              />
            ))}
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => set("items", [...f.items, newItem("game")])}>
                <Gamepad2 /> {bt.addGame}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => set("items", [...f.items, newItem("web")])}>
                <Globe /> {bt.addWeb}
              </Button>
            </div>
            {!itemsValid && <p className="text-xs text-destructive">{bt.partNeedsTemplate}</p>}
            {total > MAX_PLAN_SERVERS && <p className="text-xs text-destructive">{bt.tooMany(MAX_PLAN_SERVERS)}</p>}
          </section>

          <section className="space-y-3" aria-labelledby="plan-wide-title">
            <h3 id="plan-wide-title" className="text-sm font-semibold">
              {bt.planWide}
            </h3>
            <fieldset className="space-y-2" data-testid="plan-mail">
              <legend className="text-sm font-medium">{t.mailTitle}</legend>
              <div className="grid gap-4 sm:grid-cols-4">
                {num("mailDomains", t.mailDomains)}
                {num("mailMailboxes", t.mailMailboxes)}
                {num("mailAliases", t.mailAliases)}
                {num("mailStorageMb", t.mailStorageMb)}
              </div>
              <div className="grid gap-4 sm:grid-cols-4">
                {limit("mailSendLimitHour", t.mailSendLimitHour)}
                {limit("mailSendLimitDay", t.mailSendLimitDay)}
              </div>
              <p className="text-xs text-muted-foreground">{t.mailSendLimitHelp}</p>
            </fieldset>
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">{bt.dnsTitle}</legend>
              <div className="grid gap-4 sm:grid-cols-4">{num("maxDnsZones", dt.maxDnsZones)}</div>
            </fieldset>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field id="plan-price" label={t.price}>
                <Input id="plan-price" inputMode="decimal" value={f.price} onChange={(e) => set("price", e.target.value)} aria-invalid={price === null} />
              </Field>
              <Field id="plan-currency" label={t.currency}>
                <Input id="plan-currency" value={f.currency} maxLength={3} onChange={(e) => set("currency", e.target.value.toUpperCase())} />
              </Field>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={f.visible} onChange={(e) => set("visible", e.target.checked)} /> {t.visible}
            </label>
          </section>
          {(create.error ?? update.error) && <AdminError error={create.error ?? update.error} />}
          <div className="flex gap-2">
            <Button type="submit" disabled={!valid || !limitsValid || pending}>
              {pending && <Spinner />} {all.common.save}
            </Button>
            <Button type="button" variant="ghost" onClick={onDone}>
              {all.common.cancel}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

/** Admin → Pakketten. */
export function PlansAdmin() {
  const all = useT();
  const t = all.billing.admin;
  const utils = trpc.useUtils();
  const settings = trpc.admin.billing.get.useQuery();
  const list = trpc.admin.plans.list.useQuery();
  const [editing, setEditing] = useState<{ id: number | null; form: Form } | null>(null);
  const [confirmDel, setConfirmDel] = useState<number | null>(null);
  const del = trpc.admin.plans.delete.useMutation({ onSuccess: () => (setConfirmDel(null), void utils.admin.plans.list.invalidate()) });

  return (
    <div className="space-y-4" data-testid="plans-admin">
      {settings.data && !settings.data.plansEnabled && (
        <Alert variant="info">
          <AlertDescription>{t.plansOff}</AlertDescription>
        </Alert>
      )}
      {editing ? (
        <PlanForm key={editing.id ?? "new"} id={editing.id} initial={editing.form} onDone={() => setEditing(null)} />
      ) : (
        <Button onClick={() => setEditing({ id: null, form: empty() })}>
          <Plus /> {t.newPlan}
        </Button>
      )}
      {del.error && <AdminError error={del.error} />}
      {list.error ? (
        <QueryError error={list.error} />
      ) : !list.data ? (
        <Skeleton className="h-32 rounded-xl" />
      ) : list.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t.noPlans}</p>
      ) : (
        <div className="grid gap-3">
          {list.data.map((p) => (
            <Card key={p.id} className="p-4" data-testid="admin-plan">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 font-medium">
                    {p.name}
                    {!p.visible && <Badge variant="outline">{t.hidden}</Badge>}
                  </div>
                  <div className="text-sm" data-testid="admin-plan-summary">
                    {planSummary(all.bundles, p)} · <PriceText cents={p.priceCents} currency={p.currency} />
                  </div>
                  {p.items.length > 0 && (
                    <ul className="space-y-0.5 text-xs text-muted-foreground">
                      {p.items.map((i) => (
                        <li key={i.id} data-testid="admin-plan-part">
                          {i.quantity}× {partName(all.bundles, i)} · {mb(i.ramMb)} · {formatCpuLimit(i.cpuPct)} · {mb(i.diskMb)} · {i.templates.map((x) => x.name).join(", ")}
                        </li>
                      ))}
                    </ul>
                  )}
                  {p.mailDomains > 0 && (p.mailSendLimitHour !== null || p.mailSendLimitDay !== null) && (
                    <div className="text-xs text-muted-foreground" data-testid="plan-send-limits">
                      {t.mailSendLimits(...([p.mailSendLimitHour, p.mailSendLimitDay].map((v) => (v === null ? t.mailSendLimitDefault : v === 0 ? t.mailSendUnlimited : String(v))) as [string, string]))}
                    </div>
                  )}
                  <div className="text-xs text-muted-foreground">{t.subscriptions(p.activeSubscriptions)}</div>
                </div>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" onClick={() => setEditing({ id: p.id, form: fromPlan(p) })} aria-label={`${t.edit} ${p.name}`}>
                    <Pencil /> {t.edit}
                  </Button>
                  {confirmDel === p.id ? (
                    <Button size="sm" variant="destructive" onClick={() => del.mutate({ id: p.id })} disabled={del.isPending}>
                      {t.deleteConfirm}
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => setConfirmDel(p.id)} aria-label={`${all.common.delete} ${p.name}`}>
                      <Trash2 />
                    </Button>
                  )}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
