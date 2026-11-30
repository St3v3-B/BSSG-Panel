"use client";
import type { Plan, ServerChoice } from "@panel/api";
import { partName } from "@/app/_components/billing/common";
import { Input } from "@/app/_components/ui/input";
import { Label } from "@/app/_components/ui/label";
import { Select } from "@/app/_components/ui/select";
import { useT } from "@/app/_lib/i18n";

/** Keuze per te leveren server (in de volgorde van de onderdelen). */
export interface SlotChoice {
  itemId: number;
  name: string;
  templateId: number | null;
}

/** Eén plek per onderdeel en per aantal. Eén server: naam leeg (zelf invullen); meerdere: namen voorgevuld. */
export function initialChoices(plan: Plan): SlotChoice[] {
  const total = plan.items.reduce((n, i) => n + i.quantity, 0);
  const out: SlotChoice[] = [];
  for (const item of plan.items) for (let n = 0; n < item.quantity; n++) out.push({ itemId: item.id, name: total === 1 ? "" : `${plan.name} ${out.length + 1}`, templateId: item.templates[0]?.id ?? null });
  return out;
}

export const choicesValid = (c: SlotChoice[]) => c.every((x) => x.name.trim().length > 0 && x.templateId !== null);

/** Naar de invoer van `billing.subscribe` / `admin.subscriptions.grant`. */
export const toServerChoices = (c: SlotChoice[]): ServerChoice[] => c.map((x) => ({ itemId: x.itemId, name: x.name.trim(), templateId: x.templateId ?? undefined, variables: {} }));

/** Naam en (bij keuze) template per server. `idPrefix` houdt de ids uniek als er twee formulieren op een pagina staan. */
export function OrderServers({ plan, value, onChange, idPrefix = "order" }: { plan: Plan; value: SlotChoice[]; onChange: (v: SlotChoice[]) => void; idPrefix?: string }) {
  const all = useT();
  const t = all.bundles;
  if (!plan.items.length) return <p className="text-sm text-muted-foreground">{t.noServersOrder}</p>;
  const set = (i: number, patch: Partial<SlotChoice>) => onChange(value.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const single = value.length === 1;
  // Volgnummer per onderdeel ("Website 1", "Website 2").
  const seen = new Map<number, number>();
  return (
    <div className="space-y-3" data-testid="order-servers">
      {!single && <p className="text-sm text-muted-foreground">{t.orderHelp}</p>}
      {value.map((c, i) => {
        const item = plan.items.find((x) => x.id === c.itemId);
        if (!item) return null;
        const n = (seen.get(item.id) ?? 0) + 1;
        seen.set(item.id, n);
        const title = item.quantity > 1 ? t.serverN(partName(t, item), n) : partName(t, item);
        const id = single ? (idPrefix === "order" ? "plan" : idPrefix) : `${idPrefix}-${i}`;
        const fields = (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-name`}>{all.billing.plans.name}</Label>
              <Input id={`${id}-name`} value={c.name} maxLength={100} onChange={(e) => set(i, { name: e.target.value })} />
            </div>
            {item.templates.length > 1 ? (
              <div className="space-y-1.5">
                <Label htmlFor={`${id}-template`}>{all.billing.plans.template}</Label>
                <Select id={`${id}-template`} value={c.templateId ?? ""} onChange={(e) => set(i, { templateId: Number(e.target.value) })}>
                  {item.templates.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}
                    </option>
                  ))}
                </Select>
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="text-sm font-medium">{all.billing.plans.template}</div>
                <p className="flex min-h-9 items-center text-sm" data-testid="order-template">
                  {item.templates[0]?.name ?? "–"}
                </p>
              </div>
            )}
          </div>
        );
        return single ? (
          <div key={i}>{fields}</div>
        ) : (
          <fieldset key={i} className="space-y-2 rounded-lg border border-border p-3" data-testid="order-slot">
            <legend className="px-1 text-sm font-medium">{title}</legend>
            {fields}
          </fieldset>
        );
      })}
    </div>
  );
}
