"use client";
import { ArrowRight, Route, ShieldAlert } from "lucide-react";
import Link from "next/link";
import { Card } from "@/app/_components/ui/card";
import { useT } from "@/app/_lib/i18n";
import { useMailQScope } from "./scope";

/** Twee kaarten naar de quarantaine en de message trace (mailoverzicht van admin en klant). */
export function QuarantineLinks() {
  const t = useT().mailq.overview;
  const { quarantineHref, traceHref } = useMailQScope();
  const items = [
    { href: quarantineHref, icon: ShieldAlert, title: t.quarantine, text: t.quarantineText, id: "mail-link-quarantine" },
    { href: traceHref, icon: Route, title: t.trace, text: t.traceText, id: "mail-link-trace" },
  ];
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {items.map((i) => (
        <Link key={i.href} href={i.href} className="group block rounded-2xl outline-none transition-transform hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-ring/50" data-testid={i.id}>
          <Card className="flex items-center gap-3 p-4">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/12 text-primary">
              <i.icon className="size-5" aria-hidden />
            </span>
            <span className="min-w-0">
              <span className="block font-medium">{i.title}</span>
              <span className="block text-xs text-muted-foreground">{i.text}</span>
            </span>
            <ArrowRight className="ml-auto size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5" aria-hidden />
          </Card>
        </Link>
      ))}
    </div>
  );
}
