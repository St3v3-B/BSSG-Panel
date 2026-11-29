/**
 * Stappen van de rondleiding bij het eerste gebruik. Elke stap heeft een `since`: de rondleidingversie waarin hij
 * erbij kwam. De database bewaart per gebruiker en per deel de hoogste versie die hij gezien heeft; bij een nieuwe stap
 * (hogere `since`) verschijnen later alleen de nieuwe stappen.
 *
 * Een stap wijst naar het eerste zichtbare element uit `targets` (CSS-selectors); is er geen, dan staat de uitleg in
 * het midden (bv. op mobiel, waar de zijbalk in de lade zit, of als een groep ingeklapt is).
 */
import type { TourId, TourProgress } from "@panel/api";
import type { Dict } from "@/app/_lib/i18n";

export interface TourStep {
  id: string;
  since: number;
  targets: string[];
  /** Alleen voor admins (de laatste stap van Panel verwijst naar Beheer). */
  adminOnly?: boolean;
  text: (t: Dict["onb"]["tour"]) => { title: string; body: string };
}

const nav = (href: string) => [`[data-testid="sidebar"] a[href="${href}"]`];
/** Hoofditem in de Beheer-zijbalk (data-tour van de shell). */
const adminNav = (id: string) => [`[data-tour="nav-admin-${id}"]`];

export const TOUR_STEPS: Record<TourId, TourStep[]> = {
  user: [
    { id: "welcome", since: 1, targets: [], text: (t) => t.user.welcome },
    { id: "servers", since: 1, targets: nav("/"), text: (t) => t.user.servers },
    { id: "open", since: 1, targets: ['[data-tour="new-server"]', '[data-testid="server-list"] > *:first-child'], text: (t) => t.user.open },
    { id: "console", since: 1, targets: ['[data-tour="server-tab-console"]'], text: (t) => t.user.console },
    { id: "files", since: 1, targets: ['[data-tour="server-tab-files"]'], text: (t) => t.user.files },
    { id: "backups", since: 1, targets: ['[data-tour="server-tab-backups"]'], text: (t) => t.user.backups },
    { id: "api", since: 1, targets: nav("/developers"), text: (t) => t.user.api },
    { id: "account", since: 1, targets: [...nav("/account"), '[data-testid="user-menu"]'], text: (t) => t.user.account },
    { id: "palette", since: 1, targets: ['[data-testid="palette-open"]'], text: (t) => t.user.palette },
    { id: "admin-next", since: 1, targets: ['[data-testid="workspace-admin"]'], adminOnly: true, text: (t) => t.user.adminNext },
  ],
  admin: [
    { id: "welcome", since: 1, targets: ['[data-testid="admin-banner"]'], text: (t) => t.admin.welcome },
    { id: "nodes", since: 1, targets: adminNav("nodes"), text: (t) => t.admin.nodes },
    { id: "templates", since: 1, targets: ['[data-tour="hub-servers-templates"]', ...adminNav("servers")], text: (t) => t.admin.templates },
    { id: "users", since: 1, targets: adminNav("users"), text: (t) => t.admin.users },
    { id: "settings", since: 1, targets: adminNav("settings"), text: (t) => t.admin.settings },
    { id: "backups", since: 1, targets: adminNav("backups"), text: (t) => t.admin.backups },
    { id: "dr", since: 1, targets: ['[data-tour="hub-backups-disaster-recovery"]', ...adminNav("backups")], text: (t) => t.admin.dr },
  ],
};

/** Huidige versie van een deel: de hoogste `since`. */
export const tourVersion = (tour: TourId): number => Math.max(...TOUR_STEPS[tour].map((s) => s.since));

/** Stappen die de gebruiker nog niet gezien heeft (alles als `seen` ontbreekt). */
export function pendingSteps(tour: TourId, progress: TourProgress[] | undefined, isAdmin: boolean, all = false): TourStep[] {
  const seen = all ? 0 : (progress?.find((p) => p.tour === tour)?.version ?? 0);
  return TOUR_STEPS[tour].filter((s) => s.since > seen && (!s.adminOnly || isAdmin));
}

/** Een element telt als doel als het in de pagina staat en een zichtbaar vlak heeft. */
export function findTarget(selectors: string[], doc: Document = document): HTMLElement | null {
  for (const sel of selectors) {
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>(sel))) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return el;
    }
  }
  return null;
}

/** Er is een andere dialoog open (Radix-dialoog, commandopalet, alertdialog): dan geen rondleiding starten. */
export function modalOpen(doc: Document = document): boolean {
  return !!doc.querySelector('[role="dialog"]:not([data-tour-card]), [role="alertdialog"], [aria-modal="true"]:not([data-tour-card])');
}

/** Waar de rondleiding nooit verschijnt (ook als hij ooit buiten het AppShell gemount wordt). */
export const isTourBlockedPath = (pathname: string) => /^\/(login|setup|join|verify-email|status|webmail)(\/|$)/.test(pathname);
