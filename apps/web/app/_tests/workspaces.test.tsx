// @vitest-environment jsdom
/** Twee werkruimtes (Panel en Beheer): wissel alleen voor admins, de werkruimte volgt het pad, groepen in Beheer, palet per werkruimte. */
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { act, cleanup, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@panel/api";
import { AppShell } from "@/app/_components/app-shell";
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

const nav = vi.hoisted(() => ({ path: "/" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
  usePathname: () => nav.path,
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  cleanup();
  nav.path = "/";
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

  it("admin op /admin/users zit in Beheer: banner, streep, groepen en kruimels", async () => {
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
    expect(crumbs).toEqual(["Admin", "Users and billing", "Users"]);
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

describe("groepen in Beheer", () => {
  it("koppen in vaste volgorde, inklapbaar met aria-expanded", async () => {
    shell(adminMe, "admin", "/admin");
    const sb = screen.getByTestId("sidebar");
    await waitFor(() => expect(within(sb).getAllByTestId("nav-group").map((g) => g.getAttribute("data-group"))).toContain("mail"));
    const groups = within(sb).getAllByTestId("nav-group").map((g) => g.getAttribute("data-group"));
    expect(groups).toEqual(["overview", "infra", "users", "mail", "system"]);
    const toggles = within(sb).getAllByTestId("nav-group-toggle");
    expect(toggles.map((b) => b.textContent)).toEqual(["Overview", "Servers and infrastructure", "Users and billing", "Mail", "System settings"]);
    const system = toggles[4]!;
    expect(system.getAttribute("aria-expanded")).toBe("true");
    expect(within(sb).getByRole("link", { name: "CurseForge" }).getAttribute("href")).toBe("/admin/settings/curseforge");
    fireEvent.click(system);
    expect(system.getAttribute("aria-expanded")).toBe("false");
    expect(within(sb).queryByRole("link", { name: "CurseForge" })).toBeNull();
    expect(JSON.parse(localStorage.getItem("panel.nav.closedGroups")!)).toEqual(["admin:system"]);
  });

  it("de groep van de open pagina gaat vanzelf open", async () => {
    localStorage.setItem("panel.nav.closedGroups", JSON.stringify(["admin:system"]));
    nav.path = "/admin/settings/updates";
    renderWithTrpc(<AppShell me={adminMe}>x</AppShell>, { session: sessionFor("admin"), locale: "en" });
    const sb = screen.getByTestId("sidebar");
    const link = await within(sb).findByRole("link", { name: "Updates" });
    expect(link.getAttribute("aria-current")).toBe("page");
    const crumbs = within(screen.getByTestId("breadcrumbs")).getAllByRole("listitem").map((li) => li.textContent);
    expect(crumbs).toEqual(["Admin", "System settings", "Updates"]);
  });

  it("elke bestaande adminpagina heeft een plek (eigen item, niet terugvallend op het dashboard)", async () => {
    const root = join(__dirname, "..", "(panel)", "admin");
    const pages: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (f === "page.tsx") pages.push(`/admin/${relative(root, dir)}`.replace(/\/$/, "").replace(/\[[^\]]+\]/g, "1"));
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
    for (const p of pages) {
      nav.path = p;
      const { result, unmount } = renderHook(() => useNav(true), { wrapper });
      // wacht tot billing.status binnen is (pakketten/facturatie verschijnen pas dan)
      await waitFor(() => expect(result.current.admin.flatMap((g) => g.items).some((i) => i.href === "/admin/plans")).toBe(true));
      await waitFor(() => expect(result.current.admin.some((g) => g.id === "mail")).toBe(true));
      const active = result.current.groups.flatMap((g) => g.items).filter((i) => i.active);
      if (result.current.workspace !== "admin" || active.length !== 1 || (p !== "/admin" && active[0]!.href === "/admin") || result.current.crumbs.length !== 3) missing.push(p);
      unmount();
    }
    expect(missing).toEqual([]);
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
