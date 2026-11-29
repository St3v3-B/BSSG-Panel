"use client";
/**
 * Kader van elke beheerpagina: broodkruimels op mobiel en het tweede niveau van de open hub (zie `useNav` in nav-items.ts):
 *  - layout "tabs": een tabbalk boven de pagina (Servers, Gebruikers, Mail, Backups, Facturatie);
 *  - layout "column": een linkerkolom met secties en een zoekveld (Instellingen); op mobiel een keuzelijst.
 * De actieve tab is gewoon de URL, dus terugknoppen en links werken.
 *
 * Haken voor de rondleiding: data-tour="hub-tabs", "hub-<hub>-<tab>", "settings-nav", "settings-search".
 */
import { Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Breadcrumbs } from "@/app/_components/app-shell";
import { useNav, type Hub, type HubTab } from "@/app/_components/nav-items";
import { Input } from "@/app/_components/ui/input";
import { Select } from "@/app/_components/ui/select";
import { useT } from "@/app/_lib/i18n";

export function AdminHubFrame({ children }: { children: ReactNode }) {
  const { hub, crumbs } = useNav(true);
  const mobileCrumbs = <Breadcrumbs crumbs={crumbs} admin className="-mt-2 mb-4 md:hidden" testId="breadcrumbs-mobile" />;
  if (hub?.layout === "column")
    return (
      <>
        {mobileCrumbs}
        <div className="gap-8 lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]" data-testid="hub-column" data-hub={hub.id}>
          <SettingsNav hub={hub} />
          <div className="min-w-0">{children}</div>
        </div>
      </>
    );
  return (
    <>
      {mobileCrumbs}
      {hub && hub.tabs.length > 1 && <HubTabs hub={hub} />}
      {children}
    </>
  );
}

function HubTabs({ hub }: { hub: Hub }) {
  const t = useT().shell.admin;
  const nav = useRef<HTMLElement>(null);
  const active = hub.tabs.find((x) => x.active)?.id;
  useEffect(() => {
    // houd de actieve tab zichtbaar op smalle schermen
    nav.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({ inline: "center", block: "nearest" });
  }, [active]);
  return (
    <nav
      ref={nav}
      aria-label={t.tabsLabel(hub.label)}
      className="scrollbar-none -mx-4 mb-5 flex snap-x gap-1 overflow-x-auto border-b border-admin/30 px-4 sm:mx-0 sm:mb-6 sm:px-0"
      data-testid="hub-tabs"
      data-hub={hub.id}
      data-tour="hub-tabs"
    >
      {hub.tabs.map((tab) => (
        <Link
          key={tab.id}
          href={tab.href}
          aria-current={tab.active ? "page" : undefined}
          data-testid={`hub-tab-${tab.id}`}
          data-tour={`hub-${hub.id}-${tab.id}`}
          className={cn(
            "-mb-px inline-flex min-h-11 snap-start items-center gap-2 whitespace-nowrap rounded-t-md border-b-2 px-3.5 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none [&_svg]:size-4",
            tab.active ? "border-admin text-foreground [&_svg]:text-admin" : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          <tab.icon aria-hidden /> {tab.label}
          {tab.dot && <Dot label={tab.dot} />}
        </Link>
      ))}
    </nav>
  );
}

function Dot({ label }: { label: string }) {
  return (
    <span className="inline-flex size-2 shrink-0 rounded-full bg-warning" title={label} data-testid="hub-dot">
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** Zoekt in label, sectie en trefwoorden; alle woorden van de zoekterm moeten voorkomen. */
export function matchSettings(tabs: HubTab[], q: string): HubTab[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return tabs;
  return tabs.filter((x) => {
    const hay = `${x.label} ${x.section?.title ?? ""} ${x.keywords ?? ""} ${x.href}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

function sectionsOf(tabs: HubTab[]) {
  const out: { id: string; title: string; tabs: HubTab[] }[] = [];
  for (const x of tabs) {
    const id = x.section?.id ?? "";
    let sec = out.find((s) => s.id === id);
    if (!sec) out.push((sec = { id, title: x.section?.title ?? "", tabs: [] }));
    sec.tabs.push(x);
  }
  return out;
}

function SettingsNav({ hub }: { hub: Hub }) {
  const t = useT().shell.settings;
  const router = useRouter();
  const [q, setQ] = useState("");
  const searchId = useId();
  const listId = useId();
  const searching = q.trim().length > 0;
  const hits = useMemo(() => matchSettings(hub.tabs, q.trim()), [hub.tabs, q]);
  const sections = useMemo(() => sectionsOf(searching ? hits : hub.tabs), [searching, hits, hub.tabs]);
  const current = hub.tabs.find((x) => x.active);
  return (
    <aside className="mb-6 space-y-3 lg:sticky lg:top-20 lg:mb-0 lg:self-start" data-testid="settings-nav" data-tour="settings-nav">
      <div className="relative" role="search">
        <label htmlFor={searchId} className="sr-only">
          {t.search}
        </label>
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          id={searchId}
          type="search"
          value={q}
          placeholder={t.searchPlaceholder}
          className="pl-9"
          aria-controls={listId}
          aria-describedby={`${listId}-status`}
          autoComplete="off"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && hits[0]) {
              e.preventDefault();
              router.push(hits[0].href);
              setQ("");
            } else if (e.key === "Escape" && q) {
              e.preventDefault();
              setQ("");
            }
          }}
          data-testid="settings-search"
          data-tour="settings-search"
        />
      </div>
      <p id={`${listId}-status`} className="sr-only" aria-live="polite">
        {searching ? (hits.length ? t.results(hits.length) : t.noResults) : ""}
      </p>
      {/* Mobiel zonder zoekterm: een keuzelijst in plaats van de hele kolom. */}
      {!searching && (
        <div className="lg:hidden">
          <label htmlFor={`${listId}-select`} className="mb-1 block text-xs font-medium text-muted-foreground">
            {t.jump}
          </label>
          <Select id={`${listId}-select`} value={current?.href ?? ""} onChange={(e) => router.push(e.target.value)} data-testid="settings-select">
            {sectionsOf(hub.tabs).map((s) => (
              <optgroup key={s.id} label={s.title}>
                {s.tabs.map((x) => (
                  <option key={x.id} value={x.href}>
                    {x.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        </div>
      )}
      <nav id={listId} aria-label={t.nav} className={cn("space-y-4", !searching && "hidden lg:block")} data-testid="settings-sections">
        {searching && hits.length === 0 && <p className="px-3 text-sm text-muted-foreground">{t.noResults}</p>}
        {sections.map((s) => (
          <div key={s.id} role="group" aria-labelledby={`${listId}-${s.id}`} data-testid="settings-section" data-section={s.id}>
            <div id={`${listId}-${s.id}`} className="px-3 pb-1 text-xs font-semibold text-admin">
              {s.title}
            </div>
            <ul className="space-y-0.5">
              {s.tabs.map((x) => (
                <li key={x.id}>
                  <Link
                    href={x.href}
                    onClick={() => setQ("")}
                    aria-current={x.active ? "page" : undefined}
                    data-testid={`hub-tab-${x.id}`}
                    data-tour={`hub-${hub.id}-${x.id}`}
                    className={cn(
                      "flex min-h-11 items-center gap-2.5 rounded-lg px-3 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none lg:min-h-9",
                      x.active ? "bg-admin/15 font-medium text-admin" : "text-foreground/80 hover:bg-accent",
                    )}
                  >
                    <x.icon className="size-4 shrink-0" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{x.label}</span>
                    {x.dot && <Dot label={x.dot} />}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
    </aside>
  );
}
