"use client";
import {
  Activity,
  BarChart3,
  Blocks,
  BookOpen,
  Database,
  DatabaseZap,
  FileCode2,
  Gauge,
  Globe,
  HardDrive,
  LifeBuoy,
  Import,
  Inbox,
  LayoutDashboard,
  LogIn,
  Mail,
  Network,
  Package,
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
  Container,
  BellRing,
  Bug,
  HeartPulse,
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
  href: string;
  label: string;
  /** De pagina (of een subpagina daarvan) is open. */
  active: boolean;
  /** Precies deze pagina is open (aria-current). */
  current: boolean;
  icon: LucideIcon;
  /** Stip met uitleg (bv. "Update beschikbaar"). */
  dot?: string;
}

export interface NavGroup {
  id: string;
  title: string;
  items: NavItem[];
}

export const isAdminPath = (pathname: string) => pathname === "/admin" || pathname.startsWith("/admin/");

/** De werkruimte volgt het pad; wie geen admin is zit altijd in Panel (ook op de weigerpagina van /admin). */
export function workspaceOf(pathname: string, isAdmin: boolean): Workspace {
  return isAdmin && isAdminPath(pathname) ? "admin" : "panel";
}

interface Spec {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Extra paden die bij dit item horen (bv. /servers/... bij "Mijn servers"). */
  also?: string[];
  dot?: string;
}

/** Markeert in een werkruimte het item met de langste passende prefix als actief. */
function resolve(pathname: string, groups: { id: string; title: string; items: Spec[] }[]): NavGroup[] {
  const is = (href: string) => pathname === href || pathname === `${href}/`;
  const under = (href: string) => is(href) || (href !== "/" && pathname.startsWith(`${href}/`));
  let best: { href: string; len: number } | null = null;
  for (const g of groups)
    for (const it of g.items)
      for (const p of [it.href, ...(it.also ?? [])])
        if (under(p) && (!best || p.length > best.len)) best = { href: it.href, len: p.length };
  return groups.map((g) => ({
    id: g.id,
    title: g.title,
    items: g.items.map((it) => ({ href: it.href, label: it.label, icon: it.icon, dot: it.dot, active: best?.href === it.href, current: is(it.href) })),
  }));
}

/** Enige bron voor de navigatie: zijbalk (desktop), lade (mobiel), broodkruimels en commandopalet. */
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
  const upd = useUpdatesSummary(isAdmin).data;
  const dot = (on: boolean | undefined) => (isAdmin && on ? t.nodeUpdates.navDot : undefined);

  // ---------- Panel: wat elke gebruiker heeft (ook een admin, als gewone gebruiker) ----------
  const services: Spec[] = [{ href: "/", label: t.nav.myServers, icon: Server, also: ["/servers"] }];
  if (features.statusPages) services.push({ href: "/status-pages", label: t.statusPage.navTitle, icon: Globe });
  if (pma.info?.visible && features.databases) services.push({ href: "/databases", label: t.phpmyadmin.nav, icon: Database });
  if (myMail.data?.enabled) services.push({ href: "/mail", label: t.mail.my.nav, icon: Mail });
  const usage: Spec[] = [{ href: "/usage", label: t.rt.usage.nav, icon: Gauge }];
  if (b?.plansEnabled) usage.push({ href: "/plans", label: t.billing.nav.plans, icon: Package });
  if (b && (b.billingEnabled || b.hasSubscriptions)) usage.push({ href: "/billing", label: t.billing.nav.billing, icon: Receipt });
  const accountItems: Spec[] = [
    { href: "/account", label: t.nav.account, icon: User },
    { href: "/developers", label: s.items.api, icon: BookOpen },
  ];
  const panel = resolve(pathname, [
    { id: "services", title: s.groups.services, items: services },
    { id: "usage", title: s.groups.usage, items: usage },
    { id: "account", title: s.groups.account, items: accountItems },
  ]);

  // ---------- Beheer: alles onder /admin, in groepen ----------
  let admin: NavGroup[] = [];
  if (isAdmin) {
    const n = t.admin2.nav;
    const sub = t.admin2.sub;
    const mn = t.mail.nav;
    const groups: { id: string; title: string; items: Spec[] }[] = [
      {
        id: "overview",
        title: s.groups.overview,
        items: [
          { href: "/admin", label: n.dashboard, icon: LayoutDashboard },
          { href: "/admin/activity", label: n.activity, icon: Activity },
          { href: "/admin/monitoring", label: t.obs.nav.monitoring, icon: HeartPulse },
          { href: "/admin/errors", label: t.obs.nav.errors, icon: Bug },
        ],
      },
      {
        id: "infra",
        title: s.groups.infra,
        items: [
          { href: "/admin/servers", label: n.servers, icon: Server },
          { href: "/admin/nodes", label: n.nodes, icon: Network, dot: dot((upd?.outdatedNodes.length ?? 0) > 0) },
          { href: "/admin/templates", label: n.templates, icon: FileCode2 },
          { href: "/admin/import", label: t.hostops.imp.nav, icon: Import },
        ],
      },
      {
        id: "users",
        title: s.groups.users,
        items: [
          { href: "/admin/users", label: n.users, icon: Users },
          { href: "/admin/usage", label: t.rt.usage.adminNav, icon: Gauge },
          ...(b?.plansEnabled ? [{ href: "/admin/plans", label: t.billing.nav.adminPlans, icon: Package }] : []),
          ...(b?.plansEnabled || b?.billingEnabled ? [{ href: "/admin/billing", label: t.billing.nav.adminBilling, icon: Receipt }] : []),
          { href: "/admin/settings/billing", label: s.items.billingSettings, icon: ReceiptText },
        ],
      },
    ];
    if (features.mail)
      groups.push({
        id: "mail",
        title: s.groups.mail,
        items: [
          { href: "/admin/mail", label: mn.overview, icon: Mail },
          { href: "/admin/mail/domains", label: mn.domains, icon: Globe },
          { href: "/admin/mail/queue", label: mn.queue, icon: Inbox },
          { href: "/admin/mail/quarantine", label: t.mailq.nav.quarantine, icon: ShieldAlert },
          { href: "/admin/mail/trace", label: t.mailq.nav.trace, icon: Route },
          { href: "/admin/mail/security", label: t.mailsec.nav.security, icon: Shield },
          { href: "/admin/mail/dmarc", label: t.dmarc.adminLink, icon: BarChart3 },
        ],
      });
    groups.push({
      id: "system",
      title: s.groups.system,
      items: [
        { href: "/admin/settings", label: sub.general, icon: SlidersHorizontal },
        { href: "/admin/settings/features", label: s.items.features, icon: Blocks },
        { href: "/admin/settings/login", label: s.items.login, icon: LogIn },
        { href: "/admin/settings/email", label: t.notif2.smtpNav, icon: Mail },
        { href: "/admin/settings/notifications", label: s.items.notifications, icon: BellRing },
        { href: "/admin/settings/updates", label: sub.updates, icon: RefreshCw, dot: dot(!!upd?.panelUpdates) },
        { href: "/admin/settings/image-updates", label: sub.imageUpdates, icon: Container },
        ...(features.backups ? [{ href: "/admin/settings/backup-storage", label: sub.s3Targets, icon: HardDrive }] : []),
        { href: "/admin/settings/disaster-recovery", label: t.dr.title, icon: LifeBuoy },
        { href: "/admin/settings/dns-providers", label: sub.dnsProviders, icon: Webhook },
        ...(features.databases ? [{ href: "/admin/settings/database-hosts", label: sub.databaseHosts, icon: DatabaseZap }] : []),
        { href: "/admin/settings/mail-host", label: s.items.mailHost, icon: Settings },
        { href: "/admin/settings/terminal", label: s.items.terminal, icon: SquareTerminal },
        { href: "/admin/settings/curseforge", label: s.items.curseforge, icon: Puzzle },
      ],
    });
    admin = resolve(pathname, groups);
  }

  const groups = workspace === "admin" ? admin : panel;
  /** Er staat iets klaar in Beheer (stip op de wissel als je in Panel zit). */
  const adminDot = dot(!!upd?.panelUpdates || (upd?.outdatedNodes.length ?? 0) > 0);

  /** Broodkruimels: Beheer › groep › pagina, of in Panel alleen de pagina. */
  const crumbs: string[] = [];
  for (const g of groups)
    for (const it of g.items) {
      if (!it.active) continue;
      if (workspace === "admin") crumbs.push(s.ws.admin, g.title);
      crumbs.push(it.label);
    }
  return { pathname, workspace, groups, panel, admin, crumbs, adminDot };
}
