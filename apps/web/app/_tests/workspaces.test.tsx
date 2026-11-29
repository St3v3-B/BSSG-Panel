// @vitest-environment jsdom
/**
 * Twee werkruimtes (Panel en Beheer): wissel alleen voor admins, de werkruimte volgt het pad, palet per werkruimte.
 * Beheer: korte zijbalk met hubs; de onderdelen van een hub zijn tabs (of de linkerkolom van Instellingen) op de pagina.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { act, cleanup, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import { Search } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@panel/api";
import { AppShell } from "@/app/_components/app-shell";
import { AdminHubFrame, matchSettings } from "@/app/_components/admin/hub-frame";
import { CommandPalette } from "@/app/_components/command-palette";
import { isAdminPath, useNav, workspaceOf } from "@/app/_components/nav-items";
import { renderWithTrpc, sessionFor } from "./utils";
import type { Implementation } from "@panel/api";
import { createMock, mockSession } from "@panel/api/mock";
import { buildRouter } from "@panel/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { httpBatchLink } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import type { ReactNode } from "react";
import superjson from "superjson";
import { trpc } from "@/lib/trpc";
import { LocaleProvider } from "@/app/_lib/i18n";

const nav = vi.hoisted(() => ({ path: "/", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: () => {}, refresh: () => {} }),
  usePathname: () => nav.path,
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  cleanup();
  nav.path = "/";
  nav.push.mockClear();
  localStorage.clear();
  sessionStorage.clear();
});

const user = { id: 1, discordId: "100000000000000001", name: "Tester", avatarUrl: null };
const adminMe = { user, isAdmin: true, isOwner: false, totpEnabled: true, totpVerified: true } as unknown as Me;
const userMe = { user, isAdmin: false, isOwner: false, totpEnabled: false, totpVerified: false } as unknown as Me;

/** Mail staat in de mock uit; voor de groepen zetten we hem aan. */
function mailOn(m: Implementation) {
  const orig = m.setup.status;
  Object.assign(m.setup, { status: async (...a: Parameters<typeof orig>) => ({ ...(await orig(...a)), features: { ...(await orig(...a)).features, mail: true } }) });
}

function shell(me: Me, role: "admin" | "user", path: string) {
  nav.path = path;
  localStorage.setItem("panel.sidebar.collapsed", "0");
  return renderWithTrpc(<AppShell me={me}>inhoud</AppShell>, { session: sessionFor(role), locale: "en", patch: mailOn });
}

describe("werkruimte volgt het pad", () => {
  it("workspaceOf: alleen admins op /admin/** zitten in Beheer", () => {
    expect(workspaceOf("/admin", true)).toBe("admin");
    expect(workspaceOf("/admin/settings/updates", true)).toBe("admin");
    expect(workspaceOf("/administrator", true)).toBe("panel");
    expect(workspaceOf("/account", true)).toBe("panel");
    expect(workspaceOf("/admin/users", false)).toBe("panel");
    expect(isAdminPath("/admin/")).toBe(true);
  });

  it("admin op / zit in Panel: eigen dingen, geen beheerpagina's in de zijbalk", async () => {
    shell(adminMe, "admin", "/");
    const sb = screen.getByTestId("sidebar");
    expect(sb.getAttribute("data-workspace")).toBe("panel");
    await within(sb).findByRole("link", { name: "My servers" });
    expect(within(sb).getByRole("link", { name: "Account" }).getAttribute("href")).toBe("/account");
    expect(within(sb).getByRole("link", { name: "API" }).getAttribute("href")).toBe("/developers");
    expect(within(sb).queryAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("/admin"))).toEqual([]);
    expect(screen.queryByTestId("admin-banner")).toBeNull();
    expect(screen.queryByTestId("admin-stripe")).toBeNull();
  });

  it("admin op /admin/users zit in Beheer: banner, streep, hub actief en kruimels", async () => {
    shell(adminMe, "admin", "/admin/users/2");
    expect(screen.getByTestId("app-shell").getAttribute("data-workspace")).toBe("admin");
    const sb = screen.getByTestId("sidebar");
    expect(within(sb).getByTestId("admin-banner")).toBeTruthy();
    expect(screen.getByTestId("admin-stripe")).toBeTruthy();
    const users = await within(sb).findByRole("link", { name: "Users" });
    expect(users.getAttribute("data-active")).toBe("true");
    // geen Panel-items in de Beheer-zijbalk
    expect(within(sb).queryByRole("link", { name: "My servers" })).toBeNull();
    const crumbs = within(screen.getByTestId("breadcrumbs")).getAllByRole("listitem").map((li) => li.textContent);
    expect(crumbs).toEqual(["Admin", "Users"]);
    // alles behalve de laatste kruimel is een link
    expect(within(screen.getByTestId("breadcrumbs")).getByRole("link", { name: "Admin" }).getAttribute("href")).toBe("/admin");
  });

  it("Account hoort bij Panel, ook voor admins", async () => {
    shell(adminMe, "admin", "/account");
    expect(screen.getByTestId("sidebar").getAttribute("data-workspace")).toBe("panel");
    const link = await within(screen.getByTestId("sidebar")).findByRole("link", { name: "Account" });
    expect(link.getAttribute("aria-current")).toBe("page");
  });
});

describe("wissel tussen Panel en Beheer", () => {
  it("alleen voor admins zichtbaar", async () => {
    shell(userMe, "user", "/");
    await within(screen.getByTestId("sidebar")).findByRole("link", { name: "My servers" });
    expect(screen.queryByTestId("workspace-switch")).toBeNull();
    cleanup();
    shell(adminMe, "admin", "/");
    const sw = screen.getByTestId("workspace-switch");
    expect(sw.tagName).toBe("NAV");
    expect(within(sw).getByTestId("workspace-panel").getAttribute("aria-current")).toBe("true");
    expect(within(sw).getByTestId("workspace-admin").getAttribute("aria-current")).toBeNull();
    expect(within(sw).getByTestId("workspace-admin").getAttribute("href")).toBe("/admin");
  });

  it("gebruiker op /admin blijft in Panel en ziet geen beheer", async () => {
    shell(userMe, "user", "/admin/users");
    const sb = screen.getByTestId("sidebar");
    expect(sb.getAttribute("data-workspace")).toBe("panel");
    await within(sb).findByRole("link", { name: "My servers" });
    expect(within(sb).queryByRole("link", { name: "Users" })).toBeNull();
    expect(screen.queryByTestId("admin-banner")).toBeNull();
  });

  it("brengt je terug naar de laatst bezochte pagina van de andere werkruimte", async () => {
    shell(adminMe, "admin", "/admin/nodes");
    cleanup();
    shell(adminMe, "admin", "/usage");
    await waitFor(() => expect(screen.getByTestId("workspace-admin").getAttribute("href")).toBe("/admin/nodes"));
    // de actieve werkruimte linkt naar zijn startpagina
    expect(screen.getByTestId("workspace-panel").getAttribute("href")).toBe("/");
  });

  it("mobiel: de lade heeft de wissel en in Beheer de Beheer-navigatie", async () => {
    shell(adminMe, "admin", "/admin");
    expect(screen.getByTestId("admin-badge")).toBeTruthy();
    fireEvent.click(screen.getByTestId("nav-open"));
    const drawer = await screen.findByTestId("nav-drawer");
    expect(drawer.getAttribute("data-workspace")).toBe("admin");
    expect(within(drawer).getByTestId("workspace-switch")).toBeTruthy();
    expect(within(drawer).getByRole("link", { name: "Dashboard" }).getAttribute("aria-current")).toBe("page");
  });

  it("gebruikersmenu biedt de wissel voor admins", async () => {
    shell(adminMe, "admin", "/");
    const trigger = within(screen.getByTestId("sidebar")).getByTestId("user-menu");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const item = await screen.findByTestId("menu-workspace");
    expect(item.getAttribute("href")).toBe("/admin");
  });
});

describe("korte zijbalk in Beheer", () => {
  it("hooguit tien vaste items, zonder inklapbare koppen; Instellingen onder de lijn", async () => {
    shell(adminMe, "admin", "/admin");
    const sb = screen.getByTestId("sidebar");
    await waitFor(() => expect(within(sb).queryByRole("link", { name: "Billing" })).toBeTruthy());
    await within(sb).findByRole("link", { name: /^Mail/ });
    expect(within(sb).getAllByTestId("nav-group").map((g) => g.getAttribute("data-group"))).toEqual(["main", "system"]);
    expect(within(sb).queryAllByTestId("nav-group-toggle")).toEqual([]);
    const links = within(screen.getByTestId("nav-groups")).getAllByRole("link");
    // (zonder de tekst van stippen, die alleen voor schermlezers is)
    expect(links.map((a) => a.querySelector("span.truncate")?.textContent)).toEqual(["Dashboard", "Servers", "Nodes", "Users", "Mail", "Backups", "Billing", "Monitoring", "Activity", "Settings"]);
    expect(links.length).toBeLessThanOrEqual(10);
    // stabiele haken voor de rondleiding
    expect(links.map((a) => a.getAttribute("data-tour"))).toEqual(["dashboard", "servers", "nodes", "users", "mail", "backups", "billing", "monitoring", "activity", "settings"].map((id) => `nav-admin-${id}`));
    // geen diepe sublijsten: tabs als Templates of CurseForge staan niet in de zijbalk
    expect(within(sb).queryByRole("link", { name: "Templates" })).toBeNull();
    expect(within(sb).queryByRole("link", { name: "CurseForge" })).toBeNull();
  });

  it("stippen staan op het juiste hoofditem (updates op Instellingen, verouderde nodes op Nodes, problemen op Mail)", async () => {
    nav.path = "/admin";
    localStorage.setItem("panel.sidebar.collapsed", "0");
    renderWithTrpc(<AppShell me={adminMe}>x</AppShell>, {
      session: sessionFor("admin"),
      locale: "en",
      patch: (m) => {
        mailOn(m);
        const orig = m.mail.status;
        Object.assign(m.mail, { status: async (...a: Parameters<typeof orig>) => ({ ...(await orig(...a)), reachable: false }) });
      },
    });
    const sb = screen.getByTestId("sidebar");
    const settings = await within(sb).findByRole("link", { name: /^Settings/ });
    await waitFor(() => expect(within(settings).getByTestId("nav-dot").textContent).toBe("Update available"));
    await waitFor(() => expect(within(within(sb).getByRole("link", { name: /^Mail/ })).getByTestId("nav-dot").textContent).toBe("Mail needs attention"));
    expect(within(within(sb).getByRole("link", { name: /^Dashboard/ })).queryByTestId("nav-dot")).toBeNull();
  });

  it("subpagina van Instellingen: hoofditem actief, kruimels Beheer › Instellingen › pagina", async () => {
    shell(adminMe, "admin", "/admin/settings/updates");
    const sb = screen.getByTestId("sidebar");
    const link = await within(sb).findByRole("link", { name: /^Settings/ });
    expect(link.getAttribute("data-active")).toBe("true");
    const crumbs = within(screen.getByTestId("breadcrumbs")).getAllByRole("listitem").map((li) => li.textContent);
    expect(crumbs).toEqual(["Admin", "Settings", "Panel updates"]);
  });

  it("elke adminpagina is bereikbaar via de zijbalk of een tab van een hub, met kloppende kruimels", async () => {
    const root = join(__dirname, "..", "(panel)", "admin");
    const pages: { path: string; redirect: string | null }[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (f === "page.tsx") {
          const to = /redirect\("([^"]+)"\)/.exec(readFileSync(p, "utf8"))?.[1] ?? null;
          pages.push({ path: `/admin/${relative(root, dir)}`.replace(/\/$/, "").replace(/\[[^\]]+\]/g, "1"), redirect: to });
        }
      }
    };
    walk(root);
    expect(pages.length).toBeGreaterThan(30);
    const mock = createMock();
    mailOn(mock);
    const router = buildRouter(mock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = trpc.createClient({
      links: [
        httpBatchLink({
          url: "http://panel.test/api/trpc",
          transformer: superjson,
          fetch: (url, init) => fetchRequestHandler({ endpoint: "/api/trpc", req: new Request(String(url), init as RequestInit), router, createContext: ({ resHeaders }) => ({ session: mockSession("admin"), ip: null, userAgent: null, resHeaders }) }),
        }),
      ],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <trpc.Provider client={client} queryClient={qc}>
        <QueryClientProvider client={qc}>
          <LocaleProvider initial="en">{children}</LocaleProvider>
        </QueryClientProvider>
      </trpc.Provider>
    );
    const missing: string[] = [];
    const tabHrefs = new Set<string>();
    // oude URL's sturen door naar een pagina die zelf een plek heeft
    const targets = pages.map((p) => p.redirect ?? p.path);
    for (const p of targets) {
      nav.path = p;
      const { result, unmount } = renderHook(() => useNav(true), { wrapper });
      // wacht tot billing.status en de functies binnen zijn (Facturatie en Mail verschijnen pas dan)
      await waitFor(() => expect(result.current.hubs.some((h) => h.id === "billing" && h.tabs.some((x) => x.href === "/admin/plans"))).toBe(true));
      await waitFor(() => expect(result.current.hubs.some((h) => h.id === "mail")).toBe(true));
      const r = result.current;
      for (const h of r.hubs) for (const x of h.tabs) tabHrefs.add(x.href);
      const activeItems = r.groups.flatMap((g) => g.items).filter((i) => i.active);
      const hub = r.hub;
      const okHub = r.workspace === "admin" && activeItems.length === 1 && !!hub && activeItems[0]!.href === hub.href && (p === "/admin" || hub.id !== "dashboard");
      const okTab = !hub || hub.tabs.length === 0 || hub.tabs.filter((x) => x.active).length === 1;
      const c = r.crumbs.map((x) => x.label);
      const okCrumbs = c[0] === "Admin" && c[1] === hub?.label && c.length >= 2 && c.length <= 3 && (!r.tab || r.tab.label === hub?.label || c[2] === r.tab.label);
      if (!okHub || !okTab || !okCrumbs) missing.push(`${p} ${JSON.stringify(c)}`);
      unmount();
    }
    expect(missing).toEqual([]);
    // en andersom: elke tab wijst naar een bestaande pagina
    const existing = new Set(pages.map((p) => p.path));
    expect([...tabHrefs].filter((h) => !existing.has(h))).toEqual([]);
  });
});

describe("hubs: tabs en de instellingenkolom", () => {
  function frame(path: string) {
    nav.path = path;
    return renderWithTrpc(<AdminHubFrame>pagina</AdminHubFrame>, { session: sessionFor("admin"), locale: "en", patch: mailOn });
  }

  it("Mail: tabs in vaste volgorde, de actieve tab volgt de URL (ook op een detailpagina)", async () => {
    frame("/admin/mail/domains/3");
    const tabs = await screen.findByTestId("hub-tabs");
    expect(tabs.tagName).toBe("NAV");
    expect(tabs.getAttribute("aria-label")).toBe("Sections of Mail");
    expect(within(tabs).getAllByRole("link").map((a) => a.textContent?.trim())).toEqual(["Overview", "Domains", "Queue", "Quarantine", "Trace", "Security", "DMARC"]);
    expect(within(tabs).getByRole("link", { name: "Domains" }).getAttribute("aria-current")).toBe("page");
    expect(within(tabs).getByRole("link", { name: "Queue" }).getAttribute("href")).toBe("/admin/mail/queue");
    expect(within(tabs).getByRole("link", { name: "Queue" }).getAttribute("data-tour")).toBe("hub-mail-queue");
    // mobiele kruimels boven de pagina
    expect(within(screen.getByTestId("breadcrumbs-mobile")).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Admin", "Mail", "Domains"]);
  });

  it("Servers: templates en import zijn tabs; Backups heeft vier tabs", async () => {
    frame("/admin/templates");
    const tabs = await screen.findByTestId("hub-tabs");
    expect(within(tabs).getAllByRole("link").map((a) => a.textContent?.trim())).toEqual(["Servers", "Templates", "Import"]);
    expect(within(tabs).getByRole("link", { name: "Templates" }).getAttribute("aria-current")).toBe("page");
    cleanup();
    frame("/admin/backups/restore-tests");
    const b = await screen.findByTestId("hub-tabs");
    expect(within(b).getAllByRole("link").map((a) => a.textContent?.trim())).toEqual(["Storage locations", "Encryption and keys", "Restore tests", "Disaster recovery"]);
    expect(within(b).getByRole("link", { name: "Restore tests" }).getAttribute("aria-current")).toBe("page");
  });

  it("pagina's zonder onderdelen (Dashboard, Nodes) hebben geen tabbalk", async () => {
    frame("/admin/nodes/1");
    await screen.findByText("pagina");
    expect(screen.queryByTestId("hub-tabs")).toBeNull();
  });

  it("Instellingen: secties in de linkerkolom, keuzelijst voor mobiel, zoeken springt naar de juiste sectie", async () => {
    frame("/admin/settings/email");
    const navEl = await screen.findByTestId("settings-sections");
    const sections = within(navEl).getAllByTestId("settings-section").map((x) => x.getAttribute("data-section"));
    expect(sections).toEqual(["general", "access", "notify", "updates", "integrations", "mail", "billing"]);
    expect(within(navEl).getByRole("link", { name: "SMTP (outgoing e-mail)" }).getAttribute("aria-current")).toBe("page");
    const select = screen.getByTestId("settings-select") as HTMLSelectElement;
    expect(select.value).toBe("/admin/settings/email");
    fireEvent.change(select, { target: { value: "/admin/settings/curseforge" } });
    expect(nav.push).toHaveBeenCalledWith("/admin/settings/curseforge");
    const search = screen.getByTestId("settings-search");
    fireEvent.change(search, { target: { value: "smtp" } });
    const hits = within(screen.getByTestId("settings-sections")).getAllByRole("link");
    expect(hits.map((a) => a.textContent)).toEqual(["SMTP (outgoing e-mail)"]);
    expect(within(screen.getByTestId("settings-sections")).getByRole("group").textContent).toContain("Notifications and e-mail");
    expect(screen.getByText("1 setting found")).toBeTruthy();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(nav.push).toHaveBeenCalledWith("/admin/settings/email");
    fireEvent.change(search, { target: { value: "zzzz" } });
    expect(screen.getAllByText("No setting matches that.").length).toBeGreaterThan(0);
  });

  it("matchSettings: alle woorden moeten voorkomen (label, sectie of trefwoord)", () => {
    const tabs = [
      { id: "email", href: "/admin/settings/email", label: "SMTP", icon: Search, section: { id: "notify", title: "Notifications and e-mail" }, keywords: "smtp port", active: false, current: false },
      { id: "dns", href: "/admin/settings/dns-providers", label: "DNS providers", icon: Search, section: { id: "integrations", title: "Integrations" }, keywords: "cloudflare", active: false, current: false },
    ];
    expect(matchSettings(tabs, "cloudflare").map((x) => x.id)).toEqual(["dns"]);
    expect(matchSettings(tabs, "notifications port").map((x) => x.id)).toEqual(["email"]);
    expect(matchSettings(tabs, "").length).toBe(2);
  });
});

describe("commandopalet per werkruimte", () => {
  const open = () => act(() => void fireEvent.keyDown(window, { key: "k", ctrlKey: true }));

  it("admin: pagina's gegroepeerd per werkruimte, de huidige eerst", async () => {
    nav.path = "/admin/nodes";
    renderWithTrpc(<CommandPalette me={adminMe} />, { session: sessionFor("admin"), locale: "en" });
    open();
    const dialog = await screen.findByTestId("command-palette");
    await waitFor(() => expect(within(dialog).getByText("Pages · Admin")).toBeTruthy());
    expect(within(dialog).getByText("Pages · Panel")).toBeTruthy();
    const text = dialog.textContent ?? "";
    expect(text.indexOf("Pages · Admin")).toBeLessThan(text.indexOf("Pages · Panel"));
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "curse" } });
    await waitFor(() => expect(within(dialog).getAllByRole("option").some((o) => o.textContent?.includes("CurseForge"))).toBe(true));
    // tabs van een hub zijn vindbaar, met hub en sectie als groep
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "smtp" } });
    await waitFor(() => expect(within(dialog).getAllByRole("option").some((o) => o.textContent?.includes("SMTP (outgoing e-mail)") && o.textContent.includes("Settings · Notifications and e-mail"))).toBe(true));
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "restore test" } });
    await waitFor(() => expect(within(dialog).getAllByRole("option").some((o) => o.textContent?.includes("Restore tests") && o.textContent.includes("/admin/backups/restore-tests"))).toBe(true));
  });

  it("admin op een Panel-pagina: Panel eerst; gebruikers-resultaten in de groep van Beheer", async () => {
    nav.path = "/";
    renderWithTrpc(<CommandPalette me={adminMe} />, { session: sessionFor("admin"), locale: "en" });
    open();
    const dialog = await screen.findByTestId("command-palette");
    await waitFor(() => expect(within(dialog).getByText("Pages · Panel")).toBeTruthy());
    const text = dialog.textContent ?? "";
    expect(text.indexOf("Pages · Panel")).toBeLessThan(text.indexOf("Pages · Admin"));
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "e" } });
    await waitFor(() => expect(within(dialog).getByText("Users · Admin")).toBeTruthy());
  });

  it("gebruiker: alleen Panel-pagina's, nooit beheer", async () => {
    nav.path = "/";
    renderWithTrpc(<CommandPalette me={userMe} />, { session: sessionFor("user"), locale: "en" });
    open();
    const dialog = await screen.findByTestId("command-palette");
    await waitFor(() => expect(within(dialog).getByText("Pages")).toBeTruthy());
    expect(within(dialog).queryByText("Pages · Admin")).toBeNull();
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "settings" } });
    await new Promise((r) => setTimeout(r, 300));
    expect(within(dialog).queryAllByRole("option").some((o) => o.textContent?.includes("/admin"))).toBe(false);
  });
});
