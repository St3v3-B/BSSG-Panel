"use client";
/** Gedeelde onderdelen van de wizards "Nieuwe Minecraft-server" en "Nieuwe server": stappenbalk en samenvattingsregel. */
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/app/_components/ui/button";

/** Stappenbalk: eerder bereikte stappen zijn aanklikbaar (niet tijdens het aanmaken). */
export function WizardStepNav({ label, steps, current, maxStep, disabled, onGo }: { label: string; steps: Array<{ id: string; label: string }>; current: number; maxStep: number; disabled: boolean; onGo: (i: number) => void }) {
  return (
    <nav aria-label={label}>
      <ol className="scrollbar-none flex gap-1 overflow-x-auto pb-1" data-testid="wizard-steps">
        {steps.map(({ id, label: text }, i) => {
          const cur = i === current;
          const reachable = i <= maxStep && !disabled;
          return (
            <li key={id} className="shrink-0">
              <button
                type="button"
                onClick={() => reachable && onGo(i)}
                disabled={!reachable}
                aria-current={cur ? "step" : undefined}
                className={cn(
                  "flex min-h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  cur ? "bg-primary/15 text-primary" : reachable ? "text-foreground/80 hover:bg-accent" : "text-muted-foreground/60",
                )}
              >
                <span className={cn("grid size-5 place-items-center rounded-full text-[11px]", cur ? "bg-primary text-primary-foreground" : i < current ? "bg-success/20 text-success" : "bg-muted")}>{i < current ? <Check className="size-3" aria-hidden /> : i + 1}</span>
                {text}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function SumRow({ label, children, onEdit, editLabel }: { label: string; children: ReactNode; onEdit: () => void; editLabel: string }) {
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
