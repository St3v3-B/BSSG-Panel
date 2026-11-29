"use client";
import { Activity, BookOpen, Gauge, Database, FileCode2, Globe, Import, Inbox, LayoutDashboard, Mail, Package, Receipt, Route, Server, Settings, ShieldAlert, Users, type LucideIcon } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { usePathname } from "next/navigation";
import { usePhpMyAdmin } from "@/app/_hooks/use-phpmyadmin";
import { useT } from "@/app/_lib/i18n";
import { useUpdatesSummary } from "@/app/_components/admin/version-notices";
import { useFeatures } from "@/app/_components/setup/use-features";

export interface NavItem {
  href: string;
  label: string;
  /** De pagina (of een subpagina daarvan) is open. */
  active: boolean;
  /** Precies deze pagina is open (aria-current). */
  current: boolean;
  icon: LucideIcon;
  children?: NavItem[];
  /** Stip met uitleg (bv. "Update beschikbaar"). */
  dot?: string;
}

export interface NavSection {
  id: "panel" | "admin";
  title: string;
  items: NavItem[];
}

/** Enige bron voor de navigatie: gebruikt door de zijbalk (desktop) en de lade (mobiel). */
export function useNav(isAdmin: boolean) {
  const pathname = usePathname() ?? "/";
  const t = useT();
  const is = (href: string) => pathname === href || pathname === `${href}/`;
  const under = (href: string) => is(href) || pathname.startsWith(`${href}/`);
  const mk = (href: string, label: string, icon: LucideIcon, active: boolean, children?: NavItem[]): NavItem => ({ href, label, icon, active, current: is(href), children });

  const features = useFeatures();
  const sub = t.admin2.sub;
  const settingsChildren = [
    mk("/admin/settings", sub.general, Settings, is("/admin/settings")),
    ...(features.databases ? [mk("/admin/settings/database-hosts", sub.databaseHosts, Settings, under("/admin/settings/database-hosts"))] : []),
    mk("/admin/settings/dns-providers", sub.dnsProviders, Settings, under("/admin/settings/dns-providers")),
    ...(features.backups ? [mk("/admin/settings/backup-storage", sub.s3Targets, Settings, under("/admin/settings/backup-storage"))] : []),
    mk("/admin/settings/image-updates", sub.imageUpdates, Settings, under("/admin/settings/image-updates")),
    mk("/admin/settings/email", t.notif2.smtpNav, Settings, under("/admin/settings/email")),
    mk("/admin/settings/updates", sub.updates, Settings, under("/admin/settings/updates")),
    mk("/admin/settings/billing", t.billing.nav.settings, Settings, under("/admin/settings/billing")),
  ];
  const mn = t.mail.nav;
  const mailChildren = [
    mk("/admin/mail", mn.overview, Mail, is("/admin/mail")),
    mk("/admin/mail/domains", mn.domains, Globe, under("/admin/mail/domains")),
    mk("/admin/mail/queue", mn.queue, Inbox, under("/admin/mail/queue")),
    mk("/admin/mail/quarantine", t.mailq.nav.quarantine, ShieldAlert, under("/admin/mail/quarantine")),
    mk("/admin/mail/trace", t.mailq.nav.trace, Route, under("/admin/mail/trace")),
  ];
  const n = t.admin2.nav;
  const upd = useUpdatesSummary(isAdmin).data;
  const dot = (on: boolean | undefined) => (isAdmin && on ? t.nodeUpdates.navDot : undefined);
  const updatesChild = settingsChildren.find((c) => c.href === "/admin/settings/updates");
  if (updatesChild) updatesChild.dot = dot(!!upd?.panelUpdates);
  const pma = usePhpMyAdmin();
  const panelItems: NavItem[] = [{ ...mk("/", t.nav.myServers, Server, pathname === "/" || under("/servers")), current: pathname === "/" }];
  if (features.statusPages) panelItems.push(mk("/status-pages", t.statusPage.navTitle, Globe, under("/status-pages")));
  panelItems.push(mk("/usage", t.rt.usage.nav, Gauge, under("/usage")));
  panelItems.push(mk("/developers", t.devaccess.developers.nav, BookOpen, under("/developers")));
  if (pma.info?.visible && features.databases) {
    panelItems.push(mk("/databases", t.phpmyadmin.nav, Database, under("/databases")));
  }
  // Pakketten/facturatie: alleen tonen als ze aanstaan (of de gebruiker al abonnementen/facturen heeft).
  const billing = trpc.billing.status.useQuery(undefined, { staleTime: 60_000, retry: false });
  const b = billing.data;
  if (b?.plansEnabled) panelItems.push(mk("/plans", t.billing.nav.plans, Package, under("/plans")));
  if (b && (b.billingEnabled || b.hasSubscriptions)) panelItems.push(mk("/billing", t.billing.nav.billing, Receipt, under("/billing")));
  // Mail: alleen als de gebruiker mailhosting heeft (myMail.quota is dan niet null).
  const myMail = trpc.myMail.quota.useQuery(undefined, { staleTime: 60_000, retry: false });
  if (myMail.data) panelItems.push(mk("/mail", t.mail.my.nav, Mail, under("/mail")));
  const sections: NavSection[] = [{ id: "panel", title: t.nav.panelSection, items: panelItems }];
  if (isAdmin) {
    sections.push({
      id: "admin",
      title: t.nav.adminSection,
      items: [
        mk("/admin", n.dashboard, LayoutDashboard, is("/admin")),
        mk("/admin/servers", n.servers, Server, under("/admin/servers")),
        { ...mk("/admin/nodes", n.nodes, Server, under("/admin/nodes")), dot: dot((upd?.outdatedNodes.length ?? 0) > 0) },
        mk("/admin/users", n.users, Users, under("/admin/users")),
        mk("/admin/usage", t.rt.usage.adminNav, Gauge, under("/admin/usage")),
        mk("/admin/templates", n.templates, FileCode2, under("/admin/templates")),
        mk("/admin/import", t.hostops.imp.nav, Import, under("/admin/import")),
        ...(b?.plansEnabled ? [mk("/admin/plans", t.billing.nav.adminPlans, Package, under("/admin/plans"))] : []),
        ...(b?.plansEnabled || b?.billingEnabled ? [mk("/admin/billing", t.billing.nav.adminBilling, Receipt, under("/admin/billing"))] : []),
        ...(features.mail ? [mk("/admin/mail", mn.mail, Mail, under("/admin/mail"), mailChildren)] : []),
        mk("/admin/activity", n.activity, Activity, under("/admin/activity")),
        { ...mk("/admin/settings", n.settings, Settings, under("/admin/settings"), settingsChildren), dot: dot(!!upd?.panelUpdates) },
      ],
    });
  }
  const account = mk("/account", t.nav.account, Settings, is("/account"));
  /** Broodkruimels voor de smalle balk bovenaan. */
  const crumbs: string[] = [];
  for (const s of sections) {
    for (const it of s.items) {
      if (!it.active) continue;
      if (s.id === "admin") crumbs.push(t.nav.admin);
      crumbs.push(it.label);
      const c = it.children?.find((x) => x.current || (x.href !== "/admin/settings" && x.href !== "/admin/mail" && x.active));
      if (c) crumbs.push(c.label);
    }
  }
  if (account.active) crumbs.push(account.label);
  return { pathname, sections, account, crumbs };
}
