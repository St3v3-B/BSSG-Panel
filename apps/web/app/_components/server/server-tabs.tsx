"use client";
import { Activity, Archive, CalendarClock, Map as MapIcon, History, ChartLine, Contact, Database, FolderOpen, GitBranch, GitCompareArrows, Globe, Network, Smartphone, PackagePlus, Puzzle, ScrollText, Settings, SquareTerminal, Terminal as TerminalIcon, Users } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import type { ContentKind, Permission, ServerDetail } from "@panel/api";
import { ALL_PERMISSIONS } from "@panel/api/schemas";
import { bedrockPlatform } from "@panel/api/network";
import { playersPlatform } from "@panel/api/players";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { getT, useT } from "@/app/_lib/i18n";
import { featureAllows, useFeatures } from "@/app/_components/setup/use-features";
import type { NavGroup } from "@/app/_components/nav-items";

/** Groepen van de serveronderdelen in de zijbalk (in deze volgorde). */
export const SERVER_TAB_GROUPS = ["manage", "data", "network", "config"] as const;
export type ServerTabGroup = (typeof SERVER_TAB_GROUPS)[number];

export interface ServerTab {
  key: string;
  href: string;
  label: string;
  icon: typeof Globe;
  group: ServerTabGroup;
}

/** Indeling van de onderdelen in groepen; een onbekende sleutel valt onder Beheer. */
const TAB_GROUP: Record<string, ServerTabGroup> = {
  console: "manage",
  stats: "manage",
  terminal: "manage",
  players: "manage",
  activity: "manage",
  map: "manage",
  uptime: "manage",
  files: "data",
  content: "data",
  apps: "data",
  deploy: "data",
  staging: "data",
  databases: "data",
  backups: "data",
  domains: "network",
  network: "network",
  bedrock: "network",
  schedules: "config",
  users: "config",
  settings: "config",
};

type ServerTabInput = Pick<ServerDetail, "uuid" | "type" | "isOwner" | "permissions"> & { terminal?: Pick<ServerDetail["terminal"], "enabled">; domainsAllowed?: boolean; network?: Pick<ServerDetail["network"], "role">; content?: ContentKind | null; bedrock?: boolean; players?: boolean; bluemap?: boolean };

/** Welke onderdelen deze gebruiker op deze server ziet (op basis van type en rechten). Enige bron voor tabbalk en zijbalk. */
export function serverTabs(server: ServerTabInput): ServerTab[] {
  const base = `/servers/${server.uuid}`;
  const has = (p: Permission) => server.permissions.includes(p);
  const l = getT().server.tabs;
  const tabs: Omit<ServerTab, "group">[] = [server.type === "web" ? { key: "console", href: base, label: l.logs, icon: ScrollText } : { key: "console", href: base, label: l.console, icon: SquareTerminal }];
  if (has("console.read")) tabs.push({ key: "stats", href: `${base}/stats`, label: l.stats, icon: ChartLine });
  if (has("files.read")) tabs.push({ key: "files", href: `${base}/files`, label: l.files, icon: FolderOpen });
  if (server.players && has("players.read")) tabs.push({ key: "players", href: `${base}/players`, label: l.players, icon: Contact });
  if (server.players && has("players.read")) tabs.push({ key: "activity", href: `${base}/activity`, label: getT().playerActivity.tab, icon: History });
  if (has("terminal") && has("files.write") && server.terminal?.enabled) tabs.push({ key: "terminal", href: `${base}/terminal`, label: getT().devaccess.terminal.tab, icon: TerminalIcon });
  if (server.content && has("files.read")) tabs.push({ key: "content", href: `${base}/content`, label: server.content === "plugin" ? l.plugins : l.mods, icon: Puzzle });
  if ((server.type === "web" || server.domainsAllowed) && has("domain.manage")) tabs.push({ key: "domains", href: `${base}/domains`, label: l.domains, icon: Globe });
  if (server.network?.role === "proxy" && (server.isOwner || ALL_PERMISSIONS.every(has))) tabs.push({ key: "network", href: `${base}/network`, label: l.network, icon: Network });
  if (server.bluemap) tabs.push({ key: "map", href: `${base}/map`, label: getT().mcx.bluemap.tab, icon: MapIcon });
  if (server.bedrock && (server.isOwner || has("files.write"))) tabs.push({ key: "bedrock", href: `${base}/bedrock`, label: l.bedrock, icon: Smartphone });
  if (server.type === "web" && has("files.write")) tabs.push({ key: "apps", href: `${base}/apps`, label: l.apps, icon: PackagePlus });
  if (server.type === "web" && has("deploy.read")) tabs.push({ key: "deploy", href: `${base}/deploy`, label: l.deploy, icon: GitBranch });
  if (server.type === "web" && has("files.read")) tabs.push({ key: "staging", href: `${base}/staging`, label: getT().publish.tab, icon: GitCompareArrows });
  if (has("database.manage")) tabs.push({ key: "databases", href: `${base}/databases`, label: l.databases, icon: Database });
  if (has("backup.create") || has("backup.restore")) tabs.push({ key: "backups", href: `${base}/backups`, label: l.backups, icon: Archive });
  if (has("schedule.manage")) tabs.push({ key: "schedules", href: `${base}/schedules`, label: l.schedules, icon: CalendarClock });
  if (server.isOwner) tabs.push({ key: "users", href: `${base}/users`, label: l.users, icon: Users });
  // Uptime van buitenaf: zien met elke toegang, beheren als eigenaar (de server controleert dat).
  tabs.push({ key: "uptime", href: `${base}/uptime`, label: getT().obs.uptime.tab, icon: Activity });
  tabs.push({ key: "settings", href: `${base}/settings`, label: l.settings, icon: Settings });
  return tabs.map((t) => ({ ...t, group: TAB_GROUP[t.key] ?? "manage" }));
}

/** De onderdelen per groep (lege groepen weggelaten), in de volgorde van `SERVER_TAB_GROUPS`. */
export function groupServerTabs(tabs: ServerTab[]): { group: ServerTabGroup; tabs: ServerTab[] }[] {
  return SERVER_TAB_GROUPS.map((group) => ({ group, tabs: tabs.filter((t) => t.group === group) })).filter((g) => g.tabs.length > 0);
}

const trimSlash = (p: string) => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);

/** Het onderdeel is open: de console alleen op precies de serverpagina, de rest ook op subpagina's. */
export function serverTabActive(tab: Pick<ServerTab, "key" | "href">, pathname: string): boolean {
  const p = trimSlash(pathname);
  return tab.key === "console" ? p === tab.href : p === tab.href || p.startsWith(`${tab.href}/`);
}

/** De server-uuid als het pad een serverpagina is (/servers/<uuid>/…), anders null (ook bij /servers/new). */
export function serverUuidFromPath(pathname: string): string | null {
  const m = /^\/servers\/([^/]+)(?:\/|$)/.exec(pathname);
  if (!m?.[1] || m[1] === "new") return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

/** Zichtbare onderdelen van deze server voor deze gebruiker (type, rechten, features, plugins/mods). */
export function useServerTabs(server: ServerDetail | undefined): ServerTab[] {
  const hasFiles = server?.type === "game" && server.permissions.includes("files.read");
  const info = trpc.content.info.useQuery({ uuid: server?.uuid ?? "" }, { enabled: !!server && hasFiles, staleTime: 5 * 60_000, retry: false });
  const features = useFeatures();
  if (!server) return [];
  const game = server.type === "game";
  return serverTabs({
    ...server,
    content: info.data?.supported ? info.data.kind : null,
    bedrock: game && !!bedrockPlatform(server.templateSlug),
    players: game && !!playersPlatform(server.templateSlug),
    bluemap: game && ["paper", "folia", "fabric"].includes(server.templateSlug),
  }).filter((x) => featureAllows(features, x.key));
}

export interface ServerNav {
  uuid: string;
  server: ServerDetail | undefined;
  groups: NavGroup[];
}

/**
 * Navigatie binnen een server voor de zijbalk en de lade: dezelfde onderdelen als de tabbalk, ingedeeld in groepen.
 * null buiten een serverpagina of als de server niet te laden is (dan blijft de gewone navigatie staan).
 */
export function useServerNav(pathname: string): ServerNav | null {
  const uuid = serverUuidFromPath(pathname);
  // Zelfde sleutel en opties als useServer(): gedeelde cache met de serverpagina.
  const query = trpc.servers.get.useQuery({ uuid: uuid ?? "" }, { enabled: !!uuid, retry: false, staleTime: 10_000 });
  const tabs = useServerTabs(uuid ? query.data : undefined);
  const g = useT().server.navGroups;
  if (!uuid || query.error) return null;
  const p = trimSlash(pathname);
  const groups: NavGroup[] = groupServerTabs(tabs).map(({ group, tabs }) => ({
    id: `server-${group}`,
    title: g[group],
    items: tabs.map((x) => ({ id: `server-${x.key}`, tour: `server-tab-${x.key}`, href: x.href, label: x.label, icon: x.icon, active: serverTabActive(x, pathname), current: p === x.href })),
  }));
  return { uuid, server: query.data, groups };
}

/** Horizontale tabbalk: alleen op smalle schermen; vanaf md staan de onderdelen in de zijbalk. */
export function ServerTabs({ server }: { server: ServerDetail }) {
  const pathname = usePathname() ?? "";
  const t = useT();
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    // houd het actieve tabblad zichtbaar op smalle schermen
    nav.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({ inline: "center", block: "nearest" });
  }, [pathname]);
  const tabs = groupServerTabs(useServerTabs(server)).flatMap((g) => g.tabs);
  return (
    <nav ref={nav} className="scrollbar-none -mx-4 flex snap-x gap-1 overflow-x-auto border-b border-border px-4 sm:mx-0 sm:px-0 md:hidden" aria-label={t.server.tabsLabel} data-testid="server-tabs">
      {tabs.map((t) => {
        const active = serverTabActive(t, pathname);
        return (
          <Link
            key={t.key}
            href={t.href}
            aria-current={active ? "page" : undefined}
            data-tour={`server-tab-${t.key}`}
            className={cn(
              "-mb-px inline-flex min-h-11 snap-start items-center gap-2 whitespace-nowrap border-b-2 px-3.5 text-sm font-medium transition-colors [&_svg]:size-4",
              active ? "border-primary text-foreground [&_svg]:text-primary" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            <t.icon /> {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
