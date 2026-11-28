"use client";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/app/_components/ui/dialog";
import { useT } from "@/app/_lib/i18n";

/** Overzicht van de sneltoetsen (?). */
export function ShortcutsHelp({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const t = useT();
  const s = t.webmail.shortcuts;
  const groups: Array<[string, Array<[string[], string]>]> = [
    [
      s.navigation,
      [
        [["j"], s.next],
        [["k"], s.prev],
        [["Enter"], s.open],
        [["Esc"], s.back],
        [["x"], s.select],
        [["/"], s.search],
        [["Ctrl", "K"], s.palette],
        [["g", "i"], s.goInbox],
        [["g", "s"], s.goSent],
        [["g", "d"], s.goDrafts],
        [["?"], s.help],
      ],
    ],
    [
      s.actions,
      [
        [["e"], s.archive],
        [["#"], s.delete],
        [["s"], s.star],
        [["u"], s.unread],
        [["r"], s.reply],
        [["a"], s.replyAll],
        [["f"], s.forward],
      ],
    ],
    [
      s.compose,
      [
        [["c"], s.compose_],
        [["Ctrl", "Enter"], s.send],
      ],
    ],
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t.common.close} className="sm:max-w-2xl" data-testid="webmail-shortcuts">
        <DialogTitle className="text-lg font-semibold">{s.title}</DialogTitle>
        <DialogDescription className="sr-only">{s.title}</DialogDescription>
        <div className="mt-4 grid gap-6 sm:grid-cols-2">
          {groups.map(([title, rows]) => (
            <section key={title} className={title === s.navigation ? "sm:row-span-2" : ""}>
              <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{title}</h3>
              <dl className="space-y-1">
                {rows.map(([keys, label]) => (
                  <div key={label} className="flex items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-sm hover:bg-accent/50">
                    <dt className="text-foreground/85">{label}</dt>
                    <dd className="flex shrink-0 items-center gap-1">
                      {keys.map((k, i) => (
                        <span key={i} className="flex items-center gap-1">
                          {i > 0 && keys[0] === "g" && <span className="text-xs text-muted-foreground">{s.then}</span>}
                          <kbd className="min-w-6 rounded-md border border-b-2 border-border bg-muted/70 px-1.5 py-0.5 text-center font-sans text-xs font-medium">{k}</kbd>
                        </span>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
