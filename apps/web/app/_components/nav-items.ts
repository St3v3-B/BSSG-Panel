"use client";
import {
  Activity,
  Archive,
  BarChart3,
  BellRing,
  Blocks,
  BookOpen,
  ClipboardCheck,
  Container,
  CreditCard,
  Database,
  DatabaseZap,
  FileCode2,
  FlaskConical,
  Gauge,
  HeartPulse,
  Bug,
  Globe,
  HardDrive,
  Import,
  Inbox,
  KeyRound,
  LayoutDashboard,
  LifeBuoy,
  List,
  LogIn,
  Mail,
  MailCheck,
  Network,
  Package,
  Radio,
  Puzzle,
  Receipt,
  ReceiptText,
  RefreshCw,
  Route,
  Server,
  Settings,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  SquareTerminal,
  User,
  Users,
  Webhook,
  type LucideIcon,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { usePathname } from "next/navigation";
import { usePhpMyAdmin } from "@/app/_hooks/use-phpmyadmin";
import { useT } from "@/app/_lib/i18n";
import { useUpdatesSummary } from "@/app/_components/admin/version-notices";
import { useFeatures } from "@/app/_components/setup/use-features";

/** De twee werkruimtes: Panel (eigen dingen, voor iedereen) en Beheer (alles onder /admin, alleen admins). */
export type Workspace = "panel" | "admin";

export interface NavItem {
  /** Stabiele sleutel (data-tour="nav-<werkruimte>-<id>", ook voor de rondleiding). */
  id: string;
  href: string;
  label: string;
  /** De pagina (of een subpagina daarvan) is open. */
  active: boolean;
  /** Precies deze pagina is open (aria-current). */
  current: boolean;
  icon: LucideIcon;
  /** Stip met uitleg (bv. "Update beschikbaar"). */
  dot?: string;
  /** Eigen data-tour (bv. "server-tab-files" voor de onderdelen van een server); anders "nav-<werkruimte>-<id>". */
  tour?: string;
}

export interface NavGroup {
  id: string;
  title: string;
  /** Zonder kop en niet inklapbaar (Beheer: korte vaste lijst, gescheiden door een lijn). */
  flat?: boolean;
  items: NavItem[];
}

/** Tab van een hub in Beheer (bv. Mail › Wachtrij); de actieve tab staat in de URL. */
export interface HubTab {
  id: string;
  href: string;
  label: string;
  icon: LucideIcon;
  /** Extra paden die bij deze tab horen (bv. /admin/servers/<uuid> bij Servers). */
  also?: string[];
  /** Alleen bij de instellingen: de sectie in de linkerkolom (Algemeen, Toegang en inloggen, …). */
  section?: { id: string; title: string };
  /** Extra zoekwoorden voor het commandopalet en het zoekveld van de instellingen. */
  keywords?: string;
  dot?: string;
  active: boolean;
  current: boolean;
}

/** Hoofdonderdeel van Beheer: één item in de zijbalk, met tabs (of een linkerkolom bij Instellingen) op de pagina zelf. */
export interface Hub {
  id: string;
  href: string;
  label: string;
  icon: LucideIcon;
  /** "tabs": tabbalk boven de pagina; "column": linkerkolom met secties en zoekveld (Instellingen). */
  layout: "tabs" | "column";
  /** Zijbalkgroep: "main" (bovenaan) of "system" (onder de lijn). */
  group: "main" | "system";
  tabs: HubTab[];
  keywords?: string;
  dot?: string;
  active: boolean;
  current: boolean;
}

export interface Crumb {
  label: string;
  href: string;
}

export const isAdminPath = (pathname: string) => pathname === "/admin" || pathname.startsWith("/admin/");

/** De werkruimte volgt het pad; wie geen admin is zit altijd in Panel (ook op de weigerpagina van /admin). */
export function workspaceOf(pathname: string, isAdmin: boolean): Workspace {
  return isAdmin && isAdminPath(pathname) ? "admin" : "panel";
}

interface Spec {
  id: string;
  href: string;
  label: string;
  icon: LucideIcon;
  /** Extra paden die bij dit item horen (bv. /servers/... bij "Mijn servers"). */
  also?: string[];
  dot?: string;
}

type TabSpec = Omit<HubTab, "active" | "current">;
type HubSpec = Omit<Hub, "active" | "current" | "tabs"> & { tabs: TabSpec[] };

const is = (pathname: string, href: string) => pathname === href || pathname === `${href}/`;
const under = (pathname: string, href: string) => is(pathname, href) || (href !== "/" && pathname.startsWith(`${href}/`));

/** Langste passende prefix wint (zodat /admin niet alles opslokt). */
function best<T>(pathname: string, entries: { key: T; paths: string[] }[]): T | null {
  let hit: { key: T; len: number } | null = null;
  for (const e of entries) for (const p of e.paths) if (under(pathname, p) && (!hit || p.length > hit.len)) hit = { key: e.key, len: p.length };
  return hit?.key ?? null;
}

/** Markeert in een werkruimte het item met de langste passende prefix als actief. */
function resolve(pathname: string, groups: { id: string; title: string; flat?: boolean; items: Spec[] }[]): NavGroup[] {
  const hit = best(
    pathname,
    groups.flatMap((g) => g.items.map((it) => ({ key: it.href, paths: [it.href, ...(it.also ?? [])] }))),
  );
  return groups.map((g) => ({
    id: g.id,
    title: g.title,
    flat: g.flat,
    items: g.items.map((it) => ({ id: it.id, href: it.href, label: it.label, icon: it.icon, dot: it.dot, active: hit === it.href, current: is(pathname, it.href) })),
  }));
}

/** Hubs van Beheer: welke hub en welke tab actief is (langste prefix over alle tabs van alle hubs). */
export function resolveHubs(pathname: string, specs: HubSpec[]): Hub[] {
  const hit = best(
    pathname,
    specs.flatMap((h) => [{ key: `${h.id}|`, paths: [h.href] }, ...h.tabs.map((t) => ({ key: `${h.id}|${t.id}`, paths: [t.href, ...(t.also ?? [])] }))]),
  );
  const [hubId, tabId] = hit ? hit.split("|") : [null, null];
  return specs.map((h) => {
    const active = h.id === hubId;
    // De hub-URL zelf hoort bij de eerste tab met dezelfde URL.
    const tabHit = active ? tabId || h.tabs.find((t) => t.href === h.href)?.id || null : null;
    return {
      ...h,
      active,
      current: is(pathname, h.href),
      tabs: h.tabs.map((t) => ({ ...t, active: t.id === tabHit, current: is(pathname, t.href) })),
    };
  });
}

/**
 * Enige bron voor de navigatie: zijbalk (desktop), lade (mobiel), hub-tabs, broodkruimels en commandopalet.
 *
 * Beheer is een korte vaste lijst hubs (Dashboard, Servers, Nodes, Gebruikers, Mail, Backups, Facturatie | Activiteit,
 * Instellingen); de onderdelen van een hub zijn tabs op de pagina (`AdminHubFrame`). Een nieuwe beheerpagina krijgt
 * een plek door een hub of tab toe te voegen in `adminHubs` hieronder.
 */
export function useNav(isAdmin: boolean) {
  const pathname = usePathname() ?? "/";
  const t = useT();
  const s = t.shell;
  const workspace = workspaceOf(pathname, isAdmin);
  const features = useFeatures();
  const pma = usePhpMyAdmin();
  // Pakketten/facturatie: alleen tonen als ze aanstaan (of de gebruiker al abonnementen/facturen heeft).
  const billing = trpc.billing.status.useQuery(undefined, { staleTime: 60_000, retry: false });
  const b = billing.data;
  // Mail: als de gebruiker mailhosting heeft (eigen pakket) of minstens één maildomein beheert (domeinbeheerder).
  const myMail = trpc.myMail.access.useQuery(undefined, { staleTime: 60_000, retry: false });
  // Eigen DNS: alleen als de DNS-server aan staat en de gebruiker toegang of al zones heeft (docs/dns.md).
  const ownDns = trpc.dns.status.useQuery(undefined, { staleTime: 60_000, retry: false });
  const upd = useUpdatesSummary(isAdmin).data;
  // Mailproblemen (stip op Mail): daemon onbereikbaar of de laatste systeemcheck faalde.
  const mailStatus = trpc.mail.status.useQuery(undefined, { enabled: isAdmin && features.mail, staleTime: 60_000, retry: false });
  const dot = (on: boolean | undefined, label = t.nodeUpdates.navDot) => (isAdmin && on ? label : undefined);

  // ---------- Panel: wat elke gebruiker heeft (ook een admin, als gewone gebruiker) ----------
  const services: Spec[] = [{ id: "servers", href: "/", label: t.nav.myServers, icon: Server, also: ["/servers"] }];
  if (features.statusPages) services.push({ id: "status-pages", href: "/status-pages", label: t.statusPage.navTitle, icon: Globe });
  if (pma.info?.visible && features.databases) services.push({ id: "databases", href: "/databases", label: t.phpmyadmin.nav, icon: Database });
  if (myMail.data?.enabled) services.push({ id: "mail", href: "/mail", label: t.mail.my.nav, icon: Mail });
  const dnsAccess = ownDns.data?.access;
  if (ownDns.data?.enabled && (!dnsAccess || dnsAccess.allowed || dnsAccess.hasZones)) services.push({ id: "dns", href: "/dns", label: t.ownDns.nav, icon: Radio });
  const usage: Spec[] = [{ id: "usage", href: "/usage", label: t.rt.usage.nav, icon: Gauge }];
  if (b?.plansEnabled) usage.push({ id: "plans", href: "/plans", label: t.billing.nav.plans, icon: Package });
  if (b && (b.billingEnabled || b.hasSubscriptions)) usage.push({ id: "billing", href: "/billing", label: t.billing.nav.billing, icon: Receipt });
  const accountItems: Spec[] = [
    { id: "account", href: "/account", label: t.nav.account, icon: User },
    { id: "developers", href: "/developers", label: s.items.api, icon: BookOpen },
  ];
  const panel = resolve(pathname, [
    { id: "services", title: s.groups.services, items: services },
    { id: "usage", title: s.groups.usage, items: usage },
    { id: "account", title: s.groups.account, items: accountItems },
  ]);

  // ---------- Beheer: korte lijst hubs, de rest als tabs op de pagina ----------
  let hubs: Hub[] = [];
  let admin: NavGroup[] = [];
  if (isAdmin) {
    const a = s.admin;
    const tb = a.tabs;
    const kw = a.keywords;
    const st = s.settings;
    const sec = (id: keyof typeof st.sections) => ({ id, title: st.sections[id] });
    const m = mailStatus.data;
    const mailProblem = !!m && m.configured && (!m.reachable || m.lastCheck?.ok === false);
    const specs: HubSpec[] = [
      { id: "dashboard", group: "main", layout: "tabs", href: "/admin", label: a.items.dashboard, icon: LayoutDashboard, keywords: kw.dashboard, tabs: [] },
      {
        id: "servers",
        group: "main",
        layout: "tabs",
        href: "/admin/servers",
        label: a.items.servers,
        icon: Server,
        tabs: [
          { id: "list", href: "/admin/servers", label: tb.servers.list, icon: List, keywords: kw.servers },
          { id: "templates", href: "/admin/templates", label: tb.servers.templates, icon: FileCode2, keywords: kw.templates },
          { id: "import", href: "/admin/import", label: tb.servers.import, icon: Import, keywords: kw.import },
        ],
      },
      { id: "nodes", group: "main", layout: "tabs", href: "/admin/nodes", label: a.items.nodes, icon: Network, keywords: kw.nodes, dot: dot((upd?.outdatedNodes.length ?? 0) > 0), tabs: [] },
      {
        id: "users",
        group: "main",
        layout: "tabs",
        href: "/admin/users",
        label: a.items.users,
        icon: Users,
        tabs: [
          { id: "list", href: "/admin/users", label: tb.users.list, icon: Users, keywords: kw.users },
          { id: "usage", href: "/admin/usage", label: tb.users.usage, icon: Gauge, keywords: kw.usage },
        ],
      },
    ];
    if (features.mail)
      specs.push({
        id: "mail",
        group: "main",
        layout: "tabs",
        href: "/admin/mail",
        label: a.items.mail,
        icon: Mail,
        dot: dot(mailProblem, a.mailDot),
        tabs: [
          { id: "overview", href: "/admin/mail", label: tb.mail.overview, icon: MailCheck, keywords: kw.overview },
          { id: "domains", href: "/admin/mail/domains", label: tb.mail.domains, icon: Globe, keywords: kw.domains },
          { id: "queue", href: "/admin/mail/queue", label: tb.mail.queue, icon: Inbox, keywords: kw.queue },
          { id: "quarantine", href: "/admin/mail/quarantine", label: tb.mail.quarantine, icon: ShieldAlert, keywords: kw.quarantine },
          { id: "trace", href: "/admin/mail/trace", label: tb.mail.trace, icon: Route, keywords: kw.trace },
          { id: "security", href: "/admin/mail/security", label: tb.mail.security, icon: Shield, keywords: kw.security },
          { id: "dmarc", href: "/admin/mail/dmarc", label: tb.mail.dmarc, icon: BarChart3, keywords: kw.dmarc },
        ],
      });
    specs.push({
      id: "backups",
      group: "main",
      layout: "tabs",
      href: "/admin/backups",
      label: a.items.backups,
      icon: Archive,
      tabs: [
        { id: "locations", href: "/admin/backups", label: tb.backups.locations, icon: HardDrive, keywords: kw.locations },
        { id: "encryption", href: "/admin/backups/encryption", label: tb.backups.encryption, icon: KeyRound, keywords: kw.encryption },
        { id: "tests", href: "/admin/backups/restore-tests", label: tb.backups.tests, icon: FlaskConical, keywords: kw.tests },
        { id: "dr", href: "/admin/backups/disaster-recovery", label: tb.backups.dr, icon: LifeBuoy, keywords: kw.dr },
      ],
    });
    if (b?.plansEnabled || b?.billingEnabled)
      specs.push({
        id: "billing",
        group: "main",
        layout: "tabs",
        href: "/admin/billing",
        label: a.items.billing,
        icon: CreditCard,
        tabs: [
          { id: "billing", href: "/admin/billing", label: tb.billing.billing, icon: Receipt, keywords: kw.billing },
          ...(b?.plansEnabled ? [{ id: "plans", href: "/admin/plans", label: tb.billing.plans, icon: Package, keywords: kw.plans }] : []),
        ],
      });
    // ---- onder de lijn: systeem. Hier komen ook Monitoring en Fouten (zie het rapport van agent/admin-nav). ----
    specs.push({
      id: "monitoring",
      group: "system",
      layout: "tabs",
      href: "/admin/monitoring",
      label: t.obs.nav.monitoring,
      icon: HeartPulse,
      keywords: "monitoring metrics prometheus grafana uptime fouten errors crash",
      tabs: [
        { id: "monitoring", href: "/admin/monitoring", label: t.obs.nav.monitoring, icon: HeartPulse, keywords: "monitoring metrics prometheus grafana" },
        { id: "system-status", href: "/admin/system-status", label: t.sysStatus.nav, icon: ClipboardCheck, keywords: "systeemstatus system status checklist health hardening ssh firewall ntp dns dnssec" },
        { id: "errors", href: "/admin/errors", label: t.obs.nav.errors, icon: Bug, keywords: "fouten errors crash failed mislukt" },
      ],
    });
    specs.push({ id: "activity", group: "system", layout: "tabs", href: "/admin/activity", label: a.items.activity, icon: Activity, keywords: kw.activity, tabs: [] });
    specs.push({
      id: "settings",
      group: "system",
      layout: "column",
      href: "/admin/settings",
      label: a.items.settings,
      icon: Settings,
      dot: dot(!!upd?.panelUpdates),
      tabs: [
        { id: "general", href: "/admin/settings", label: st.pages.general, icon: SlidersHorizontal, section: sec("general"), keywords: st.keywords.general },
        { id: "login", href: "/admin/settings/login", label: st.pages.login, icon: LogIn, section: sec("access"), keywords: st.keywords.login },
        { id: "features", href: "/admin/settings/features", label: st.pages.features, icon: Blocks, section: sec("access"), keywords: st.keywords.features },
        { id: "terminal", href: "/admin/settings/terminal", label: st.pages.terminal, icon: SquareTerminal, section: sec("access"), keywords: st.keywords.terminal },
        { id: "email", href: "/admin/settings/email", label: st.pages.email, icon: Mail, section: sec("notify"), keywords: st.keywords.email },
        { id: "notifications", href: "/admin/settings/notifications", label: st.pages.notifications, icon: BellRing, section: sec("notify"), keywords: st.keywords.notifications },
        { id: "updates", href: "/admin/settings/updates", label: st.pages.updates, icon: RefreshCw, section: sec("updates"), keywords: st.keywords.updates, dot: dot(!!upd?.panelUpdates) },
        { id: "images", href: "/admin/settings/image-updates", label: st.pages.images, icon: Container, section: sec("updates"), keywords: st.keywords.images },
        { id: "dns", href: "/admin/settings/dns-providers", label: st.pages.dns, icon: Webhook, section: sec("integrations"), keywords: st.keywords.dns },
        { id: "curseforge", href: "/admin/settings/curseforge", label: st.pages.curseforge, icon: Puzzle, section: sec("integrations"), keywords: st.keywords.curseforge },
        ...(features.databases ? [{ id: "db-hosts", href: "/admin/settings/database-hosts", label: st.pages.dbHosts, icon: DatabaseZap, section: sec("integrations"), keywords: st.keywords.dbHosts }] : []),
        { id: "mail-host", href: "/admin/settings/mail-host", label: st.pages.mailHost, icon: Mail, section: sec("mail"), keywords: st.keywords.mailHost },
        { id: "dns-server", href: "/admin/settings/dns-server", label: st.pages.dnsServer, icon: Radio, section: sec("integrations"), keywords: st.keywords.dnsServer },
        { id: "billing", href: "/admin/settings/billing", label: st.pages.billing, icon: ReceiptText, section: sec("billing"), keywords: st.keywords.billing },
      ],
    });
    hubs = resolveHubs(pathname, specs);
    const item = (h: Hub): NavItem => ({ id: h.id, href: h.href, label: h.label, icon: h.icon, dot: h.dot, active: h.active, current: h.current });
    admin = [
      { id: "main", title: a.groups.main, flat: true, items: hubs.filter((h) => h.group === "main").map(item) },
      { id: "system", title: a.groups.system, flat: true, items: hubs.filter((h) => h.group === "system").map(item) },
    ];
  }

  const groups = workspace === "admin" ? admin : panel;
  /** Er staat iets klaar in Beheer (stip op de wissel als je in Panel zit). */
  const adminDot = dot(!!upd?.panelUpdates || (upd?.outdatedNodes.length ?? 0) > 0);

  /** De open hub en tab in Beheer (null in Panel). */
  const hub = workspace === "admin" ? (hubs.find((h) => h.active) ?? null) : null;
  const tab = hub?.tabs.find((x) => x.active) ?? null;

  /** Broodkruimels: Beheer › hub › tab (de tab niet als die zo heet als de hub), of in Panel alleen de pagina. */
  const crumbs: Crumb[] = [];
  if (workspace === "admin") {
    crumbs.push({ label: s.ws.admin, href: "/admin" });
    if (hub && hub.id !== "dashboard") crumbs.push({ label: hub.label, href: hub.href });
    if (hub && tab && tab.label !== hub.label) crumbs.push({ label: tab.label, href: tab.href });
    if (hub?.id === "dashboard") crumbs.push({ label: hub.label, href: hub.href });
  } else {
    for (const g of groups) for (const it of g.items) if (it.active) crumbs.push({ label: it.label, href: it.href });
  }
  return { pathname, workspace, groups, panel, admin, hubs, hub, tab, crumbs, adminDot };
}
