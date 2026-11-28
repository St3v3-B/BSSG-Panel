"use client";
/** Commandopalet (Ctrl+K): acties, mappen en zoeken, met pijltjestoetsen. */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { CornerDownLeft, Search, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";

export interface Command {
  id: string;
  label: string;
  group: string;
  icon: LucideIcon;
  hint?: string;
  run: () => void;
  keywords?: string;
}

export function CommandPalette({ open, onOpenChange, commands, onSearch }: { open: boolean; onOpenChange: (v: boolean) => void; commands: Command[]; onSearch: (q: string) => void }) {
  const t = useT().webmail.palette;
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const items = useMemo(() => {
    const s = q.trim().toLowerCase();
    const list = s ? commands.filter((c) => `${c.label} ${c.keywords ?? ""}`.toLowerCase().includes(s)) : commands;
    const out = [...list];
    if (s) out.push({ id: "search", label: t.searchFor(q.trim()), group: t.groupSearch, icon: Search, run: () => onSearch(q.trim()) });
    return out;
  }, [q, commands, onSearch, t]);
  const run = (c: Command) => {
    onOpenChange(false);
    setQ("");
    setHi(0);
    // Na het sluiten, zodat de focus terug is.
    setTimeout(c.run, 0);
  };
  let lastGroup = "";
  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          setQ("");
          setHi(0);
        }
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[60] animate-fade bg-black/50 backdrop-blur-sm" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed left-1/2 top-[12vh] z-[60] w-[min(36rem,calc(100vw-1.5rem))] -translate-x-1/2 animate-rise overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-pop outline-none"
          data-testid="webmail-palette"
        >
          <DialogPrimitive.Title className="sr-only">{t.label}</DialogPrimitive.Title>
          <div className="flex items-center gap-3 border-b border-border px-4">
            <Search aria-hidden className="size-5 shrink-0 text-muted-foreground" />
            <input
              autoFocus
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setHi(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setHi((h) => (h + (e.key === "ArrowDown" ? 1 : -1) + items.length) % Math.max(1, items.length));
                } else if (e.key === "Enter" && items[hi]) {
                  e.preventDefault();
                  run(items[hi]!);
                }
              }}
              placeholder={t.placeholder}
              aria-label={t.placeholder}
              role="combobox"
              aria-expanded
              aria-controls="wm-palette-list"
              aria-activedescendant={items[hi] ? `wm-cmd-${items[hi]!.id}` : undefined}
              className="h-14 min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-muted-foreground"
              data-testid="webmail-palette-input"
            />
            <kbd className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">Esc</kbd>
          </div>
          <ul id="wm-palette-list" role="listbox" aria-label={t.label} className="wm-scroll max-h-[min(24rem,60vh)] overflow-y-auto p-2">
            {items.length === 0 && <li className="px-3 py-6 text-center text-sm text-muted-foreground">{t.empty}</li>}
            {items.map((c, i) => {
              const head = c.group !== lastGroup ? c.group : null;
              lastGroup = c.group;
              const Icon = c.icon;
              return (
                <li key={c.id} role="presentation">
                  {head && <p className="px-3 pb-1 pt-2.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground first:pt-1">{head}</p>}
                  <div
                    id={`wm-cmd-${c.id}`}
                    role="option"
                    aria-selected={i === hi}
                    onMouseMove={() => setHi(i)}
                    onClick={() => run(c)}
                    className={cn("flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm", i === hi ? "bg-primary/12 text-foreground" : "text-foreground/85")}
                    data-testid="webmail-command"
                  >
                    <Icon aria-hidden className={cn("size-4 shrink-0", i === hi ? "text-primary" : "text-muted-foreground")} />
                    <span className="min-w-0 flex-1 truncate">{c.label}</span>
                    {c.hint && <kbd className="shrink-0 rounded-md border border-border bg-muted/60 px-1.5 py-0.5 font-sans text-[11px] text-muted-foreground">{c.hint}</kbd>}
                    {i === hi && <CornerDownLeft aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
                  </div>
                </li>
              );
            })}
          </ul>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
