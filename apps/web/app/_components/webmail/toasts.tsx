"use client";
/** Toasts onderaan (midden): korte meldingen met optionele actie (Ongedaan maken) en aftelbalk. */
import { CircleAlert, CircleCheck, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useT } from "@/app/_lib/i18n";

export interface ToastSpec {
  id?: string;
  text: string | ((secondsLeft: number) => string);
  tone?: "default" | "success" | "error";
  /** ms; 0 = blijft staan tot dismiss. */
  duration?: number;
  action?: { label: string; onClick: () => void; testId?: string };
  /** Aftelbalk tonen (bv. versturen ongedaan maken). */
  countdown?: boolean;
  /** Wordt aangeroepen als de toast vanzelf verloopt (niet bij actie of sluiten). */
  onExpire?: () => void;
  /** Sluitknop (X) gebruikt; niet bij de actie. */
  onDismiss?: () => void;
  testId?: string;
}

interface Live extends ToastSpec {
  id: string;
  start: number;
}

interface Ctx {
  show: (t: ToastSpec) => string;
  dismiss: (id: string) => void;
}
const ToastCtx = createContext<Ctx>({ show: () => "", dismiss: () => {} });
export const useToast = () => useContext(ToastCtx);

let seq = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Live[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const dismiss = useCallback((id: string) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setItems((l) => l.filter((x) => x.id !== id));
  }, []);
  const show = useCallback(
    (spec: ToastSpec) => {
      const id = spec.id ?? `t${++seq}`;
      const item: Live = { ...spec, id, start: Date.now() };
      clearTimeout(timers.current.get(id));
      setItems((l) => [...l.filter((x) => x.id !== id), item].slice(-4));
      const d = spec.duration ?? 4500;
      if (d > 0)
        timers.current.set(
          id,
          setTimeout(() => {
            timers.current.delete(id);
            setItems((l) => l.filter((x) => x.id !== id));
            spec.onExpire?.();
          }, d),
        );
      return id;
    },
    [],
  );
  useEffect(() => {
    const m = timers.current;
    return () => m.forEach((t) => clearTimeout(t));
  }, []);
  const value = useMemo(() => ({ show, dismiss }), [show, dismiss]);
  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-[70] flex flex-col items-center gap-2 px-4">
        {items.map((it) => (
          <ToastItem key={it.id} item={it} onClose={() => dismiss(it.id)} />
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

function ToastItem({ item, onClose }: { item: Live; onClose: () => void }) {
  const t = useT();
  const d = item.duration ?? 4500;
  const [left, setLeft] = useState(() => Math.ceil((d - (Date.now() - item.start)) / 1000));
  useEffect(() => {
    if (typeof item.text !== "function" || d <= 0) return;
    const iv = setInterval(() => setLeft(Math.max(0, Math.ceil((d - (Date.now() - item.start)) / 1000))), 250);
    return () => clearInterval(iv);
  }, [item.text, item.start, d]);
  const Icon = item.tone === "error" ? CircleAlert : item.tone === "success" ? CircleCheck : null;
  return (
    <div
      role={item.tone === "error" ? "alert" : "status"}
      data-testid={item.testId ?? "webmail-toast"}
      className="wm-pop-in pointer-events-auto relative flex min-h-12 w-full max-w-md items-center gap-3 overflow-hidden rounded-xl border border-white/10 bg-[oklch(0.22_0.02_275)] py-2 pl-4 pr-2 text-sm text-white shadow-pop dark:bg-[oklch(0.3_0.025_275)]"
    >
      {Icon && <Icon aria-hidden className={cn("size-4 shrink-0", item.tone === "error" ? "text-[oklch(0.75_0.17_25)]" : "text-[oklch(0.8_0.15_155)]")} />}
      <span className="min-w-0 flex-1 truncate tabular-nums">{typeof item.text === "function" ? item.text(left) : item.text}</span>
      {item.action && (
        <button
          type="button"
          data-testid={item.action.testId}
          onClick={() => {
            item.action!.onClick();
            onClose();
          }}
          className="shrink-0 rounded-lg px-3 py-1.5 text-sm font-semibold text-[oklch(0.82_0.12_285)] transition-colors hover:bg-white/10"
        >
          {item.action.label}
        </button>
      )}
      <button
        type="button"
        onClick={() => {
          item.onDismiss?.();
          onClose();
        }}
        aria-label={t.common.close} className="grid size-8 shrink-0 place-items-center rounded-lg text-white/60 hover:bg-white/10 hover:text-white">
        <X className="size-4" />
      </button>
      {item.countdown && d > 0 && (
        <span aria-hidden className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-[oklch(0.75_0.17_285)]" style={{ animation: `wm-countdown ${d}ms linear forwards`, animationDelay: `-${Date.now() - item.start}ms` }} />
      )}
    </div>
  );
}
