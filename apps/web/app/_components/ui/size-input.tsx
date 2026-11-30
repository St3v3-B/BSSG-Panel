"use client";
import { useEffect, useId, useRef, useState, type ComponentProps, type KeyboardEvent } from "react";
import { INTL_LOCALE, useLocale } from "@/app/_lib/i18n";
import { defaultUnit, emitValue, mbOf, onUnitChange, parseSize, readStoredUnit, sizeLabel, sizeText, stepSize, storeUnit, type SizeUnit } from "@/app/_lib/size";
import { cn } from "@/lib/utils";
import { Input } from "./input";

type NativeProps = Omit<ComponentProps<"input">, "value" | "onChange" | "type" | "min" | "max" | "step" | "defaultValue">;

export interface SizeInputProps extends NativeProps {
  /** Waarde in MB: een getal, of de tekst die het formulier al bewaart ("" = leeg). */
  value: number | string;
  /** Nieuwe waarde in MB als tekst: "" (leeg), een heel getal, of "NaN" (geen geldig getal). */
  onChange: (mb: string) => void;
  /** Naam van het veld, voor het label van de eenheidsschakelaar (schermlezers). */
  label: string;
  /** Grenzen en stap in MB, zoals bij het oude getalveld. */
  min?: number;
  max?: number;
  step?: number;
  /** Speciale waarden die niet omgerekend worden en als tekst getoond, bv. { 0: "onbeperkt" } of { "-1": "onbeperkt" }. */
  special?: Record<number, string>;
  /** Toon de grenzen onder het veld in de gekozen eenheid ("max 8 GB"). */
  showBounds?: boolean;
  /** Extra tekst achter de hint (bv. een aanbeveling). */
  hint?: string | null;
}

/**
 * Invoer voor RAM, swap, schijf en andere groottes die in MB in de API staan, met een schakelaar GB | MB.
 * In GB mogen decimalen (komma of punt); de waarde naar buiten is altijd hele MB (1 GB = 1024 MB).
 * De gekozen eenheid geldt voor alle velden samen en wordt onthouden (localStorage `panel.sizeUnit`).
 */
export function SizeInput({ value, onChange, label, min, max, step, special, showBounds, hint, id, className, onBlur, onKeyDown, disabled, "aria-describedby": describedBy, ...rest }: SizeInputProps) {
  const { locale: lang, t: dict } = useLocale();
  const locale = INTL_LOCALE[lang];
  const t = dict.size;
  const specials = special ? Object.keys(special).map(Number) : [];
  const autoId = useId();
  const inputId = id ?? `size-${autoId}`;
  const hintId = `${inputId}-size-hint`;

  const textFor = (v: number | string, u: SizeUnit): string => {
    const mb = mbOf(v);
    if (mb == null) return typeof v === "string" && v !== "NaN" ? v : "";
    return sizeText(mb, u, locale, specials);
  };

  const [unit, setUnit] = useState<SizeUnit>(() => defaultUnit(mbOf(value)));
  const [text, setText] = useState(() => textFor(value, unit));
  // gekozen eenheid (opgeslagen of aangeklikt): dan niet meer automatisch kiezen op basis van de waarde
  const chosen = useRef(false);
  // laatst doorgegeven waarde: een wijziging van `value` die daarop volgt komt van onszelf (geen nieuwe tekst)
  const emitted = useRef<string | null>(null);
  const latest = useRef({ value, unit, textFor });
  latest.current = { value, unit, textFor };

  // opgeslagen keuze pas na het mounten lezen (geen verschil tussen server- en browserrender) en wissels van andere velden volgen
  useEffect(() => {
    const apply = (u: SizeUnit) => {
      chosen.current = true;
      const cur = latest.current;
      if (u === cur.unit) return;
      cur.unit = u;
      setUnit(u);
      setText(cur.textFor(cur.value, u));
    };
    const stored = readStoredUnit();
    if (stored) apply(stored);
    return onUnitChange(apply);
  }, []);

  // waarde van buiten (laden, standaardlimieten, "aanbevolen" gebruiken): tekst opnieuw opbouwen
  useEffect(() => {
    if (emitted.current !== null && Object.is(Number(String(value)), Number(emitted.current))) return;
    emitted.current = null;
    let u = latest.current.unit;
    if (!chosen.current) {
      u = defaultUnit(mbOf(value));
      latest.current.unit = u;
      setUnit(u);
    }
    setText(latest.current.textFor(value, u));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const emit = (out: string) => {
    emitted.current = out;
    onChange(out);
  };

  const choose = (u: SizeUnit) => {
    if (u === unit) return;
    // de wissel behoudt de waarde in MB; alleen de tekst verandert
    storeUnit(u);
  };

  const mb = mbOf(value);
  const isSpecial = mb != null && specials.includes(mb);
  // grenzen onder 1 GB blijven in MB ("64 MB tot 8 GB")
  const fmt = (n: number) => (special && n in special ? special[n]! : sizeLabel(n, unit === "GB" && Math.abs(n) >= 1024 ? "GB" : "MB", locale));
  const parts: string[] = [];
  if (isSpecial) parts.push(special![mb!]!);
  else if (unit === "GB" && mb != null) parts.push(t.exact(new Intl.NumberFormat(locale).format(mb)));
  if (showBounds) {
    if (min != null && max != null && min > 0) parts.push(t.range(fmt(min), fmt(max)));
    else if (max != null) parts.push(t.max(fmt(max)));
    else if (min != null) parts.push(t.min(fmt(min)));
  }
  if (hint) parts.push(hint);

  const keyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    const p = parseSize(text, unit, specials);
    const base = p.kind === "ok" ? p.mb : (min ?? 0);
    const next = stepSize(base, e.key === "ArrowUp" ? 1 : -1, unit, { step, min, max });
    setText(sizeText(next, unit, locale, specials));
    emit(String(next));
  };

  return (
    <div className={cn("min-w-0 space-y-1", className)}>
      <div className="flex items-stretch gap-1.5">
        <Input
          {...rest}
          id={inputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          role="spinbutton"
          aria-valuenow={mb ?? undefined}
          aria-valuetext={mb == null ? undefined : isSpecial ? special![mb]! : sizeLabel(mb, unit, locale)}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-describedby={[describedBy, parts.length ? hintId : null].filter(Boolean).join(" ") || undefined}
          disabled={disabled}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            emit(emitValue(parseSize(e.target.value, unit, specials)));
          }}
          onBlur={(e) => {
            const p = parseSize(text, unit, specials);
            if (p.kind === "ok") setText(sizeText(p.mb, unit, locale, specials));
            onBlur?.(e);
          }}
          onKeyDown={keyDown}
        />
        <div role="group" aria-label={t.unitGroup(label)} className="inline-flex shrink-0 rounded-lg border border-input bg-background/40 p-0.5" data-testid={`${inputId}-unit`}>
          {(["GB", "MB"] as const).map((u) => (
            <button
              key={u}
              type="button"
              aria-pressed={unit === u}
              disabled={disabled}
              title={u === "GB" ? t.gbLong : t.mbLong}
              onClick={() => choose(u)}
              className={cn(
                "min-w-10 rounded-md px-2 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50",
                unit === u ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {u}
              <span className="sr-only"> ({u === "GB" ? t.gbLong : t.mbLong})</span>
            </button>
          ))}
        </div>
      </div>
      {parts.length > 0 && (
        <p id={hintId} className="text-xs text-muted-foreground">
          {parts.join(" · ")}
        </p>
      )}
    </div>
  );
}
