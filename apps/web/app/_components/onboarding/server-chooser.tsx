"use client";
/**
 * Keuzescherm "Nieuwe server": kaarten per categorie (Minecraft, andere games, website, one-click apps). Alleen wat
 * deze gebruiker mag maken (quotum: toegestane templates) en wat aan staat (functies games/websites/databases).
 */
import type { Me } from "@panel/api";
import { ChevronRight, Code, Database, Gamepad2, Globe, Hexagon, PackagePlus, Pickaxe, type LucideIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Alert, AlertDescription } from "@/app/_components/ui/alert";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { errorText } from "@/app/_lib/errors";
import { useT, type Dict } from "@/app/_lib/i18n";
import { catalogEmpty, type Choice } from "./server-wizard-state";
import { useServerCatalog } from "./use-server-catalog";

const WEB_ICON: Record<string, LucideIcon> = { static: Globe, php: Code, node: Hexagon, adminer: Database };

/** Naam en tekst van een keuze: eigen vertaling als die er is, anders uit de template. */
export function choiceText(c: Choice, x: Dict["swz"]): { name: string; text: string } {
  if (c.app) return x.apps[c.app.id] ?? { name: c.app.name, text: "" };
  return x.templates[c.key] ?? { name: c.name, text: c.description ?? "" };
}

export function ServerChooser({ me }: { me: Me }) {
  const t = useT();
  const x = t.swz;
  const d = useServerCatalog(me);
  if (d.loading) return <Skeleton className="h-96 rounded-2xl" data-testid="chooser-loading" />;
  if (d.error)
    return (
      <Alert variant="destructive">
        <AlertDescription>
          {x.loadFailed} {errorText(d.error)}
        </AlertDescription>
      </Alert>
    );
  if (!d.allowed)
    return (
      <Alert data-testid="chooser-not-allowed">
        <AlertDescription>{x.notAllowed}</AlertDescription>
      </Alert>
    );
  const c = d.catalog;
  return (
    <div className="space-y-8" data-testid="server-chooser">
      {d.quotaFull && (
        <Alert variant="destructive" data-testid="chooser-quota-full">
          <AlertDescription>{x.quotaFull}</AlertDescription>
        </Alert>
      )}
      {catalogEmpty(c) && (
        <Alert data-testid="chooser-empty">
          <AlertDescription>{x.nothing}</AlertDescription>
        </Alert>
      )}
      {c.minecraft && (
        <Section id="minecraft" title={x.categories.minecraft.title} text={x.categories.minecraft.text}>
          <ChoiceCard href="/servers/new/minecraft" icon={Pickaxe} name={x.minecraftCard} text={x.minecraftText} testId="new-minecraft" />
        </Section>
      )}
      {c.games.length > 0 && (
        <Section id="games" title={x.categories.games.title} text={x.categories.games.text}>
          {c.games.map((g) => (
            <ChoiceCard key={g.key} href={`/servers/new/${g.key}`} icon={Gamepad2} {...choiceText(g, x)} testId={`choice-${g.key}`} />
          ))}
        </Section>
      )}
      {c.web.length > 0 && (
        <Section id="web" title={x.categories.web.title} text={x.categories.web.text}>
          {c.web.map((g) => (
            <ChoiceCard key={g.key} href={`/servers/new/${g.key}`} icon={WEB_ICON[g.key] ?? Globe} {...choiceText(g, x)} testId={`choice-${g.key}`} />
          ))}
        </Section>
      )}
      {c.apps.length > 0 && (
        <Section id="apps" title={x.categories.apps.title} text={x.categories.apps.text}>
          {c.apps.map((g) => {
            const { name, text } = choiceText(g, x);
            return <ChoiceCard key={g.key} href={`/servers/new/${g.key}`} icon={PackagePlus} name={name} text={g.app?.database && !d.admin ? `${text} ${x.withDatabase}.` : text} testId={`choice-${g.key}`} />;
          })}
        </Section>
      )}
    </div>
  );
}

function Section({ id, title, text, children }: { id: string; title: string; text: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`cat-${id}`} className="space-y-3" data-testid={`category-${id}`}>
      <div>
        <h2 id={`cat-${id}`} className="text-base font-semibold">
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">{text}</p>
      </div>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{children}</ul>
    </section>
  );
}

function ChoiceCard({ href, icon: Icon, name, text, testId }: { href: string; icon: LucideIcon; name: string; text: string; testId: string }) {
  return (
    <li>
      <Link
        href={href}
        data-testid={testId}
        className="group flex h-full min-h-16 items-start gap-3 rounded-xl border border-border bg-card p-4 outline-none transition-colors hover:border-primary/50 hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
      >
        <Icon className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium">{name}</span>
          {text && <span className="block text-xs text-muted-foreground">{text}</span>}
        </span>
        <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden />
      </Link>
    </li>
  );
}
