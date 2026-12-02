"use client";
import { ArrowLeft, Check, ChevronDown, ChevronRight, Gamepad2, Globe, Languages, LayoutGrid, LogOut, Menu, PanelLeftClose, PanelLeftOpen, ShieldCheck, User, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import type { Me } from "@panel/api";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { BrandMark, ProductVersion } from "@/app/_components/branding";
import { Dialog, DialogClose, DialogDescription, DialogTitle, DialogTrigger, SheetContent } from "@/app/_components/ui/dialog";
import { ThemeToggle } from "@/app/_components/theme";
import { Button } from "@/app/_components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/app/_components/ui/dropdown-menu";
import { displayName, UserAvatar } from "@/app/_components/user-avatar";
import { NotificationBell } from "@/app/_components/notifications/notification-center";
import { LOCALE_NAME, LocaleSwitcher } from "@/app/_components/locale-switcher";
import { useNav, type Crumb, type NavGroup, type NavItem, type Workspace } from "@/app/_components/nav-items";
import { LOCALES, useLocale, useT } from "@/app/_lib/i18n";
import { CommandPalette, PaletteAnnouncer } from "@/app/_components/command-palette";
import { RealtimeProvider, useLiveState } from "@/app/_lib/realtime/provider";
import { initPwa } from "@/app/_lib/pwa";
import { OnboardingTour } from "@/app/_components/onboarding/tour";
import { LoginPrompt } from "@/app/_components/account/login-prompt";
import { useServerNav, type ServerNav } from "@/app/_components/server/server-tabs";
import { STATUS_DOT, StatusBadge } from "@/app/_components/status-badge";
import { Skeleton } from "@/app/_components/ui/skeleton";
import { statusLabel } from "@/app/_lib/format";

const COLLAPSE_KEY = "panel.sidebar.collapsed";
const CLOSED_GROUPS_KEY = "panel.nav.closedGroups";
const LAST_PATH_KEY = (ws: Workspace) => `panel.workspace.last.${ws}`;
const HOME: Record<Workspace, string> = { panel: "/", admin: "/admin" };

/** Paginakader: persistente zijbalk (md en breder), smalle balk bovenaan en uitschuifbare lade op mobiel. */
export function AppShell({ me, children }: { me: Me; children: ReactNode }) {
  return (
    <RealtimeProvider>
      <Shell me={me}>{children}</Shell>
      <PaletteAnnouncer />
      <OnboardingTour me={me} />
    </RealtimeProvider>
  );
}

function Shell({ me, children }: { me: Me; children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(false);
  const { workspace } = useNav(me.isAdmin);
  const admin = workspace === "admin";
  // Pagina's die het hele vlak naast de zijbalk vullen (phpMyAdmin ingebed).
  const pathname = usePathname() ?? "/";
  const fullBleed = pathname === "/databases" || pathname.startsWith("/databases/");
  useEffect(() => initPwa(), []);
  useRememberWorkspacePath(me.isAdmin, workspace, pathname);
  useEffect(() => {
    // Tussen md en lg standaard ingeklapt; een bewuste keuze (opgeslagen) wint altijd.
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(COLLAPSE_KEY);
    } catch {}
    setCollapsed(saved !== null ? saved === "1" : !window.matchMedia("(min-width: 1024px)").matches);
  }, []);
  const toggle = () =>
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSE_KEY, c ? "0" : "1");
      } catch {}
      return !c;
    });
  return (
    <div className={cn("flex", fullBleed ? "h-dvh overflow-hidden" : "min-h-dvh")} data-testid="app-shell" data-workspace={workspace}>
      <aside
        className={cn(
          "sticky top-0 hidden h-dvh shrink-0 flex-col border-r transition-[width] duration-200 motion-reduce:transition-none md:flex",
          admin ? "border-admin/35 bg-admin/[0.05]" : "border-border bg-card/40",
          collapsed ? "w-16" : "w-64",
        )}
        data-testid="sidebar"
        data-collapsed={collapsed}
        data-workspace={workspace}
      >
        <SidebarBody me={me} collapsed={collapsed} />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar me={me} collapsed={collapsed} onToggle={toggle} />
        <main
          className={cn(
            "w-full flex-1",
            fullBleed ? "flex min-h-0 flex-col p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:p-3" : "mx-auto max-w-7xl px-4 py-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-8",
          )}
        >
          {/* Vraag na het inloggen: een balk boven de inhoud, niet over knoppen heen. */}
          {!fullBleed && <LoginPrompt me={me} />}
          {children}
        </main>
      </div>
    </div>
  );
}

/** Onthoudt per werkruimte de laatst bezochte pagina (deze sessie), zodat de wissel je terugbrengt waar je was. */
function useRememberWorkspacePath(isAdmin: boolean, workspace: Workspace, pathname: string) {
  useEffect(() => {
    if (!isAdmin) return;
    try {
      sessionStorage.setItem(LAST_PATH_KEY(workspace), pathname);
    } catch {}
  }, [isAdmin, workspace, pathname]);
}

function useWorkspaceTargets(pathname: string): Record<Workspace, string> {
  const [targets, setTargets] = useState<Record<Workspace, string>>(HOME);
  useEffect(() => {
    const read = (ws: Workspace) => {
      try {
        const p = sessionStorage.getItem(LAST_PATH_KEY(ws));
        if (p && p.startsWith("/") && !p.startsWith("//")) return p;
      } catch {}
      return HOME[ws];
    };
    setTargets({ panel: read("panel"), admin: read("admin") });
  }, [pathname]);
  return targets;
}

/**
 * Wissel tussen Panel en Beheer (alleen voor admins): twee links in een segmented control. De actieve werkruimte
 * heeft `aria-current`; een stip op Beheer als daar een update klaarstaat.
 */
export function WorkspaceSwitch({ me, className, size = "md" }: { me: Me; className?: string; size?: "md" | "lg" }) {
  const t = useT().shell.ws;
  const { workspace, pathname, adminDot } = useNav(me.isAdmin);
  const targets = useWorkspaceTargets(pathname);
  if (!me.isAdmin) return null;
  const seg = (ws: Workspace, label: string, Icon: typeof ShieldCheck) => {
    const on = workspace === ws;
    // Klik op de actieve werkruimte: naar de startpagina daarvan.
    const href = on ? HOME[ws] : targets[ws];
    return (
      <Link
        href={href}
        aria-current={on ? "true" : undefined}
        title={ws === "admin" ? t.adminHint : t.panelHint}
        data-testid={`workspace-${ws}`}
        className={cn(
          "relative flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          size === "lg" ? "min-h-10 text-sm" : "min-h-7 text-xs",
          on ? (ws === "admin" ? "bg-admin text-admin-foreground shadow-sm" : "bg-background text-foreground shadow-sm") : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        {label}
        {ws === "admin" && !on && adminDot && (
          <span className="absolute right-1 top-1 inline-flex size-1.5 rounded-full bg-warning" title={adminDot} data-testid="workspace-dot">
            <span className="sr-only">{adminDot}</span>
          </span>
        )}
      </Link>
    );
  };
  return (
    <nav aria-label={t.label} className={cn("flex rounded-lg border border-border bg-muted/60 p-0.5", className)} data-testid="workspace-switch" data-tour="workspace-switch">
      {seg("panel", t.panel, LayoutGrid)}
      {seg("admin", t.admin, ShieldCheck)}
    </nav>
  );
}

/** Onmiskenbare markering van de beheerwerkruimte bovenaan de zijbalk en de lade. */
function AdminBanner({ collapsed }: { collapsed: boolean }) {
  const t = useT().shell.ws;
  if (collapsed)
    return (
      <div className="mx-auto grid size-9 place-items-center rounded-lg bg-admin text-admin-foreground" title={`${t.banner}: ${t.bannerHint}`} data-testid="admin-banner">
        <ShieldCheck className="size-4.5" aria-hidden />
        <span className="sr-only">{t.banner}</span>
      </div>
    );
  return (
    <div className="flex items-center gap-2.5 rounded-xl bg-admin px-3 py-2 text-admin-foreground" data-testid="admin-banner">
      <ShieldCheck className="size-4.5 shrink-0" aria-hidden />
      <div className="min-w-0">
        <div className="text-sm font-semibold leading-tight">{t.banner}</div>
        <div className="truncate text-[11px] leading-tight opacity-85">{t.bannerHint}</div>
      </div>
    </div>
  );
}

function TopBar({ me, collapsed, onToggle }: { me: Me; collapsed: boolean; onToggle: () => void }) {
  const t = useT();
  const { crumbs, workspace } = useNav(me.isAdmin);
  const admin = workspace === "admin";
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  return (
    <header className={cn("pt-safe sticky top-0 z-40 border-b bg-background/75 backdrop-blur-xl", admin ? "border-admin/40" : "border-border")}>
      {admin && <div className="h-1 bg-admin" aria-hidden data-testid="admin-stripe" />}
      <div className="flex h-14 items-center gap-2 px-3 sm:px-6 md:h-12">
        <MobileNav me={me} />
        <Button variant="ghost" size="icon" className="hidden md:inline-flex" onClick={onToggle} aria-label={collapsed ? t.nav.expandSidebar : t.nav.collapseSidebar} aria-expanded={!collapsed} aria-controls="app-sidebar" data-testid="sidebar-toggle">
          <ToggleIcon className="size-4.5" />
        </Button>
        <Link href={admin ? "/admin" : "/"} className="flex min-w-0 items-center gap-2 md:hidden" aria-label={t.nav.toOverview}>
          <BrandMark showName={!admin} className="max-w-[10.5rem]" />
        </Link>
        {admin && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-admin px-1.5 py-0.5 text-[11px] font-semibold text-admin-foreground md:hidden" data-testid="admin-badge">
            <ShieldCheck className="size-3" aria-hidden /> {t.shell.ws.banner}
          </span>
        )}
        <Breadcrumbs crumbs={crumbs} admin={admin} className="hidden md:block" testId="breadcrumbs" />
        <div className="ml-auto flex items-center gap-1 md:hidden">
          <CommandPalette me={me} />
          <NotificationBell />
          <UserMenu me={me} />
        </div>
        <div id="topbar-slot" className="ml-auto hidden items-center gap-2 md:flex" />
        <div className="hidden items-center gap-1 md:flex">
          <WorkspaceSwitch me={me} className="mr-1 w-44" />
          <LiveDot />
          <CommandPalette me={me} />
          <NotificationBell />
        </div>
      </div>
    </header>
  );
}

/**
 * Broodkruimels (kopbalk op desktop; in Beheer ook boven de pagina op mobiel). Alles behalve de laatste is een link.
 * data-tour="breadcrumbs" voor de rondleiding.
 */
export function Breadcrumbs({ crumbs, admin, className, testId }: { crumbs: Crumb[]; admin: boolean; className?: string; testId: string }) {
  const t = useT();
  if (!crumbs.length) return null;
  return (
    <nav aria-label={t.nav.breadcrumb} className={cn("min-w-0", className)} data-tour={testId === "breadcrumbs" ? "breadcrumbs" : undefined}>
      <ol className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground" data-testid={testId}>
        {crumbs.map((c, i) => {
          const last = i === crumbs.length - 1;
          return (
            <Fragment key={i}>
              {i > 0 && <ChevronRight className="size-3.5 shrink-0" aria-hidden />}
              <li className={cn("min-w-0 truncate", last && "font-medium text-foreground", admin && i === 0 && "font-semibold text-admin")} aria-current={last ? "page" : undefined}>
                {last ? c.label : (
                  <Link href={c.href} className="rounded-sm outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring">
                    {c.label}
                  </Link>
                )}
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}

/** Ingeklapte groepen (per werkruimte), onthouden in deze browser; de groep van de open pagina gaat altijd open. */
function useClosedGroups(workspace: Workspace, groups: NavGroup[]) {
  const [closed, setClosed] = useState<Set<string>>(new Set());
  useEffect(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(CLOSED_GROUPS_KEY) ?? "[]") as unknown;
      if (Array.isArray(raw)) setClosed(new Set(raw.filter((x): x is string => typeof x === "string")));
    } catch {}
  }, []);
  const save = (next: Set<string>) => {
    try {
      localStorage.setItem(CLOSED_GROUPS_KEY, JSON.stringify([...next]));
    } catch {}
    return next;
  };
  const activeKey = groups.find((g) => g.items.some((i) => i.active))?.id;
  useEffect(() => {
    if (!activeKey) return;
    setClosed((c) => {
      const key = `${workspace}:${activeKey}`;
      if (!c.has(key)) return c;
      const next = new Set(c);
      next.delete(key);
      return save(next);
    });
  }, [workspace, activeKey]);
  const isOpen = (id: string) => !closed.has(`${workspace}:${id}`);
  const toggle = (id: string) =>
    setClosed((c) => {
      const key = `${workspace}:${id}`;
      const next = new Set(c);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return save(next);
    });
  return { isOpen, toggle };
}

/** Inhoud van de zijbalk: ook bij de lade hergebruikt via `inDrawer`. */
function SidebarBody({ me, collapsed, inDrawer = false }: { me: Me; collapsed: boolean; inDrawer?: boolean }) {
  const t = useT();
  const { groups: mainGroups, workspace, pathname } = useNav(me.isAdmin);
  const admin = workspace === "admin";
  // Op een serverpagina: de onderdelen van die server in plaats van de gewone groepen (met een link terug).
  const serverNav = useServerNav(admin ? "" : pathname);
  const groups = serverNav ? serverNav.groups : mainGroups;
  const { isOpen, toggle } = useClosedGroups(workspace, groups);
  const logout = trpc.auth.logout.useMutation({ onSettled: () => (window.location.assign("/login"), undefined) });
  return (
    <div id={inDrawer ? undefined : "app-sidebar"} className="flex min-h-0 flex-1 flex-col">
      {!inDrawer && (
        <div className={cn("pt-safe flex h-14 shrink-0 items-center border-b md:h-[calc(3rem+1px)]", admin ? "border-admin/35 md:h-[calc(3.25rem+1px)]" : "border-border", collapsed ? "justify-center px-2" : "px-4")}>
          <Link href={admin ? "/admin" : "/"} aria-label={t.nav.toOverview} className="flex min-w-0 items-center rounded-lg">
            <BrandMark showName={!collapsed} className="max-w-[10.5rem]" />
          </Link>
        </div>
      )}
      {(admin || (inDrawer && me.isAdmin)) && (
        <div className={cn("space-y-2 p-2.5 pb-0", collapsed && "px-2")}>
          {inDrawer && <WorkspaceSwitch me={me} size="lg" />}
          {admin && !inDrawer && <AdminBanner collapsed={collapsed} />}
        </div>
      )}
      <nav
        className="scrollbar-none flex-1 space-y-4 overflow-y-auto overflow-x-hidden p-2.5"
        aria-label={serverNav ? t.server.tabsLabel : admin ? `${t.nav.menu}: ${t.shell.ws.admin}` : t.nav.menu}
        data-testid="nav-groups"
        data-context={serverNav ? "server" : undefined}
      >
        {serverNav && <ServerNavHeader nav={serverNav} collapsed={collapsed} touch={inDrawer} />}
        {groups.map((g, i) => (
          <Group key={`${workspace}-${g.id}`} group={g} workspace={workspace} first={i === 0} collapsed={collapsed} touch={inDrawer} admin={admin} open={collapsed || !!g.flat || isOpen(g.id)} onToggle={() => toggle(g.id)} />
        ))}
      </nav>
      <div className={cn("space-y-2 border-t p-2.5", admin ? "border-admin/35" : "border-border")}>
        {inDrawer ? (
          <div className="space-y-3 p-1.5">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm text-muted-foreground">{t.theme.label}</span>
              <ThemeToggle className="md:grid" />
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2 text-sm text-muted-foreground">
                <Languages className="size-4" /> {t.common.language}
              </span>
              <LocaleSwitcher />
            </div>
            <Button variant="outline" className="w-full" onClick={() => logout.mutate()} disabled={logout.isPending}>
              <LogOut /> {t.nav.logout}
            </Button>
            <ProductVersion className="w-full justify-center" />
          </div>
        ) : (
          <>
            <div className={cn("flex items-center gap-2", collapsed ? "flex-col" : "justify-between px-1")}>
              <ThemeToggle />
              {!collapsed && <LocaleSwitcher />}
            </div>
            <UserMenu me={me} sidebar collapsed={collapsed} />
            {!collapsed && <ProductVersion className="px-1.5" />}
          </>
        )}
      </div>
    </div>
  );
}

function Group({ group, workspace, first, collapsed, touch, admin, open, onToggle }: { group: NavGroup; workspace: Workspace; first: boolean; collapsed: boolean; touch: boolean; admin: boolean; open: boolean; onToggle: () => void }) {
  const t = useT().shell.groups;
  const titleId = `nav-grp-${group.id}${touch ? "-m" : ""}`;
  const listId = `${titleId}-list`;
  if (!group.items.length) return null;
  const dot = !open ? group.items.find((i) => i.dot)?.dot : undefined;
  return (
    <div role="group" aria-labelledby={titleId} className="space-y-1" data-testid="nav-group" data-group={group.id} data-tour={`nav-group-${workspace}-${group.id}`}>
      {collapsed || group.flat ? (
        <>
          <div id={titleId} className="sr-only">
            {group.title}
          </div>
          {!first && <div className={cn("mx-3 border-t", admin ? "border-admin/30" : "border-border")} aria-hidden />}
        </>
      ) : (
        <button
          type="button"
          id={titleId}
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={listId}
          title={t.toggle(group.title)}
          className={cn(
            "flex w-full items-center gap-1 rounded-md px-3 pb-1 text-left text-xs font-semibold outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            touch && "min-h-9",
            admin ? "text-admin" : "text-muted-foreground",
          )}
          data-testid="nav-group-toggle"
        >
          <span className="min-w-0 flex-1 truncate">{group.title}</span>
          {dot && <NavDot label={dot} />}
          <ChevronDown className={cn("size-3.5 shrink-0 transition-transform motion-reduce:transition-none", !open && "-rotate-90")} aria-hidden />
        </button>
      )}
      {open && (
        <ul id={listId} className="space-y-0.5">
          {group.items.map((it) => (
            <NavRow key={it.href} item={it} workspace={workspace} collapsed={collapsed} touch={touch} admin={admin} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** Kop van de servernavigatie: terug naar alle servers, en de open server met zijn status. */
function ServerNavHeader({ nav, collapsed, touch }: { nav: ServerNav; collapsed: boolean; touch: boolean }) {
  const t = useT();
  const s = nav.server;
  const Icon = s?.type === "web" ? Globe : Gamepad2;
  return (
    <div className="space-y-2" data-testid="server-nav">
      <Link
        href="/"
        aria-label={collapsed ? t.server.allServers : undefined}
        title={collapsed ? t.server.allServers : undefined}
        className={cn(
          "flex items-center gap-2 rounded-lg px-3 text-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          touch ? "min-h-11" : "min-h-8",
          collapsed && "justify-center px-0",
        )}
        data-testid="server-nav-back"
      >
        <ArrowLeft className="size-4 shrink-0" aria-hidden />
        {!collapsed && <span className="truncate">{t.server.allServers}</span>}
      </Link>
      {collapsed ? (
        <div className="relative mx-auto grid size-9 place-items-center rounded-lg border border-border bg-card text-primary" title={s ? `${s.name} · ${statusLabel(s.status)}` : undefined} data-testid="server-nav-card">
          <Icon className="size-4.5" aria-hidden />
          {s && <span className={cn("absolute -right-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background", STATUS_DOT[s.status])} aria-hidden />}
          {s && <span className="sr-only">{`${s.name} · ${statusLabel(s.status)}`}</span>}
        </div>
      ) : (
        <div className="flex items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2 shadow-card" data-testid="server-nav-card">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
            <Icon className="size-4" aria-hidden />
          </span>
          {s ? (
            <div className="min-w-0 flex-1 space-y-1">
              <div className="truncate text-sm font-semibold leading-tight" title={s.name}>
                {s.name}
              </div>
              <StatusBadge status={s.status} lastSeenAt={s.lastSeenAt} className="px-1.5 text-[11px]" />
            </div>
          ) : (
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-4 w-16" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Kleine stip in de navigatie; de tekst is voor schermlezers en als tooltip. */
function NavDot({ label, className }: { label: string; className?: string }) {
  return (
    <span className={cn("inline-flex size-2 shrink-0 rounded-full bg-warning", className)} title={label} data-testid="nav-dot">
      <span className="sr-only">{label}</span>
    </span>
  );
}

function NavRow({ item, workspace, collapsed, touch, admin }: { item: NavItem; workspace: Workspace; collapsed: boolean; touch: boolean; admin: boolean }) {
  const Icon = item.icon;
  return (
    <li>
      <Link
        href={item.href}
        aria-current={item.current ? "page" : undefined}
        aria-label={collapsed ? item.label : undefined}
        title={collapsed ? item.label : undefined}
        data-active={item.active || undefined}
        data-tour={item.tour ?? `nav-${workspace}-${item.id}`}
        data-nav-id={item.id}
        className={cn(
          "flex items-center gap-3 rounded-xl px-3 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          touch ? "min-h-11" : "min-h-9",
          collapsed && "justify-center px-0",
          item.active ? (admin ? "bg-admin/15 text-admin" : "bg-primary/15 text-primary") : "text-foreground/80 hover:bg-accent",
        )}
      >
        <span className="relative shrink-0">
          <Icon className="size-4.5" aria-hidden />
          {item.dot && collapsed && <NavDot label={item.dot} className="absolute -right-1 -top-1" />}
        </span>
        {!collapsed && <span className="truncate">{item.label}</span>}
        {item.dot && !collapsed && <NavDot label={item.dot} className="ml-auto" />}
      </Link>
    </li>
  );
}

/** Uitschuifbare navigatielade voor schermen onder md; dezelfde navigatie als de zijbalk. */
function MobileNav({ me }: { me: Me }) {
  const t = useT();
  const { pathname, workspace } = useNav(me.isAdmin);
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [pathname]);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" className="-ml-1 md:hidden" aria-label={t.nav.menu} data-testid="nav-open" data-tour="nav-open">
          <Menu className="size-5" />
        </Button>
      </DialogTrigger>
      <SheetContent data-testid="nav-drawer" data-workspace={workspace} className={cn(workspace === "admin" && "border-admin/40")}>
        <DialogTitle className="sr-only">{t.nav.menu}</DialogTitle>
        <DialogDescription className="sr-only">{workspace === "admin" ? t.shell.ws.adminHint : t.nav.menu}</DialogDescription>
        {workspace === "admin" && <div className="h-1 shrink-0 bg-admin" aria-hidden />}
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-4">
          <BrandMark />
          <DialogClose asChild>
            <Button variant="ghost" size="icon" aria-label={t.nav.closeMenu}>
              <X className="size-5" />
            </Button>
          </DialogClose>
        </div>
        <SidebarBody me={me} collapsed={false} inDrawer />
      </SheetContent>
    </Dialog>
  );
}

function UserMenu({ me, sidebar = false, collapsed = false }: { me: Me; sidebar?: boolean; collapsed?: boolean }) {
  const { t, locale, setLocale } = useLocale();
  const { workspace } = useNav(me.isAdmin);
  const logout = trpc.auth.logout.useMutation({
    // volledige reload: wist alle gecachte queries
    onSettled: () => window.location.assign("/login"),
  });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          className={cn("gap-2", sidebar ? cn("h-11 w-full justify-start px-2", collapsed && "justify-center") : "h-10 px-1.5 sm:px-2")}
          aria-label={t.nav.userMenu}
          data-testid="user-menu"
        >
          <UserAvatar user={me.user} className="size-7 shrink-0" />
          {sidebar && !collapsed && <span className="min-w-0 flex-1 truncate text-left text-sm">{displayName(me.user)}</span>}
          {!sidebar && <span className="hidden max-w-40 truncate text-sm sm:inline">{displayName(me.user)}</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={sidebar ? "start" : "end"} side={sidebar ? "top" : "bottom"}>
        <DropdownMenuLabel>
          <div className="font-medium">{displayName(me.user)}</div>
          <div className="text-xs font-normal text-muted-foreground">
            {me.isOwner ? t.nav.roleOwner : me.isAdmin ? t.nav.roleAdmin : t.nav.roleUser}
            {" · "}
            {me.totpEnabled ? t.nav.totpOn : t.nav.totpOff}
          </div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/account">
            <User /> {t.nav.account}
          </Link>
        </DropdownMenuItem>
        {me.isAdmin && (
          <DropdownMenuItem asChild>
            <Link href={workspace === "admin" ? "/" : "/admin"} data-testid="menu-workspace">
              {workspace === "admin" ? <LayoutGrid /> : <ShieldCheck />} {workspace === "admin" ? t.shell.ws.toPanel : t.shell.ws.toAdmin}
            </Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
          <Languages className="size-3.5" /> {t.common.language}
        </DropdownMenuLabel>
        {LOCALES.map((l) => (
          <DropdownMenuItem key={l} lang={l} onSelect={() => locale !== l && setLocale(l)} data-testid={`locale-${l}`}>
            <Check className={locale === l ? "opacity-100" : "opacity-0"} /> {LOCALE_NAME[l]}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => logout.mutate()} disabled={logout.isPending} data-testid="logout">
          <LogOut /> {t.nav.logout}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Kleine stip: live verbonden (groen) of terugval op polling (oranje), met uitleg als tooltip en voor schermlezers. */
function LiveDot() {
  const t = useT().rt.live;
  const state = useLiveState();
  const label = state === "live" ? t.live : state === "connecting" ? t.connecting : t.offline;
  return (
    <span className="grid size-8 place-items-center" title={label} data-testid="live-dot" data-state={state}>
      <span className={cn("size-2 rounded-full", state === "live" ? "bg-success/70" : state === "connecting" ? "bg-muted-foreground/50" : "bg-warning")} aria-hidden />
      <span className="sr-only">{label}</span>
    </span>
  );
}
