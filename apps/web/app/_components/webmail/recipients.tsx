"use client";
/** Adresveld met chips en suggesties (uit geladen berichten). */
import { X } from "lucide-react";
import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { SenderAvatar } from "./avatar";
import type { Recipient } from "./compose-utils";
import { displayName, isEmail, parseAddressList } from "./lib/mail-utils";

export function RecipientField({
  label,
  value,
  onChange,
  suggestions,
  autoFocus,
  trailing,
  testId,
}: {
  label: string;
  value: Recipient[];
  onChange: (v: Recipient[]) => void;
  suggestions: () => Recipient[];
  autoFocus?: boolean;
  trailing?: React.ReactNode;
  testId?: string;
}) {
  const t = useT().webmail.compose;
  const id = useId();
  const [text, setText] = useState("");
  const [focus, setFocus] = useState(false);
  const [hi, setHi] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  const matches = useMemo(() => {
    const q = text.trim().toLowerCase();
    if (!q || !focus) return [];
    const have = new Set(value.map((v) => v.address));
    return suggestions()
      .filter((s) => !have.has(s.address) && (s.address.includes(q) || (s.name ?? "").toLowerCase().includes(q)))
      .sort((a, b) => Number(b.address.startsWith(q)) - Number(a.address.startsWith(q)))
      .slice(0, 6);
  }, [text, focus, value, suggestions]);

  const commit = (raw = text) => {
    const parsed = parseAddressList(raw);
    if (!parsed.length) return false;
    const have = new Set(value.map((v) => v.address));
    const add = parsed.map((p) => ({ name: p.name ?? null, address: p.address.toLowerCase() })).filter((p) => !have.has(p.address));
    onChange([...value, ...add]);
    setText("");
    setHi(0);
    return true;
  };
  const pick = (r: Recipient) => {
    onChange([...value, r]);
    setText("");
    setHi(0);
    input.current?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (matches.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      setHi((h) => (h + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
      return;
    }
    if ((e.key === "Enter" || e.key === "Tab") && matches.length && text.trim()) {
      e.preventDefault();
      pick(matches[hi] ?? matches[0]!);
      return;
    }
    if ((e.key === "Enter" || e.key === "," || e.key === ";" || (e.key === "Tab" && text.trim())) && text.trim()) {
      e.preventDefault();
      commit();
      return;
    }
    if (e.key === "Backspace" && !text && value.length) {
      e.preventDefault();
      const last = value[value.length - 1]!;
      onChange(value.slice(0, -1));
      setText(last.address);
    }
  };

  return (
    <div className="relative flex min-h-11 items-start gap-2 border-b border-border px-4 py-1.5" onClick={() => input.current?.focus()} data-testid={testId}>
      <label htmlFor={id} className="mt-[7px] w-12 shrink-0 text-sm text-muted-foreground">
        {label}
      </label>
      <ul className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" aria-label={label}>
        {value.map((r) => {
          const bad = !isEmail(r.address);
          return (
            <li
              key={r.address}
              className={cn("group flex h-7 max-w-full animate-fade items-center gap-1.5 rounded-full border pl-0.5 pr-1 text-[13px]", bad ? "border-destructive/50 bg-destructive/10 text-destructive" : "border-border bg-muted/70")}
              title={r.name ? `${r.name} <${r.address}>` : r.address}
              data-testid="webmail-chip"
            >
              <SenderAvatar name={r.name} address={r.address} size={22} />
              <span className="truncate">{r.name || r.address}</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(value.filter((v) => v.address !== r.address));
                }}
                aria-label={t.recipientRemove(r.address)}
                className="grid size-5 place-items-center rounded-full text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </li>
          );
        })}
        <li className="min-w-24 flex-1">
          <input
            ref={input}
            id={id}
            type="text"
            inputMode="email"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus={autoFocus}
            value={text}
            role="combobox"
            aria-expanded={matches.length > 0}
            aria-controls={`${id}-list`}
            aria-activedescendant={matches.length ? `${id}-o${hi}` : undefined}
            onChange={(e) => {
              const v = e.target.value;
              if (/[,;]\s*$/.test(v) || (v.includes(",") && v.length > 3)) commit(v);
              else setText(v);
              setHi(0);
            }}
            onKeyDown={onKey}
            onFocus={() => setFocus(true)}
            onBlur={() => {
              setFocus(false);
              if (text.trim()) commit();
            }}
            onPaste={(e) => {
              const v = e.clipboardData.getData("text");
              if (/[,;\n]/.test(v)) {
                e.preventDefault();
                commit(v);
              }
            }}
            className="h-8 w-full bg-transparent text-sm outline-none"
            data-testid={testId ? `${testId}-input` : undefined}
          />
        </li>
      </ul>
      {trailing}
      {matches.length > 0 && (
        <ul id={`${id}-list`} role="listbox" aria-label={t.suggestions} className="absolute left-14 right-4 top-full z-20 mt-1 animate-fade overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-pop">
          {matches.map((m, i) => (
            <li
              key={m.address}
              id={`${id}-o${i}`}
              role="option"
              aria-selected={i === hi}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(m);
              }}
              onMouseEnter={() => setHi(i)}
              className={cn("flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5", i === hi && "bg-accent")}
              data-testid="webmail-suggestion"
            >
              <SenderAvatar name={m.name} address={m.address} size={28} />
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">{m.name ? displayName(m) : m.address}</span>
                {m.name && <span className="block truncate text-xs text-muted-foreground">{m.address}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
