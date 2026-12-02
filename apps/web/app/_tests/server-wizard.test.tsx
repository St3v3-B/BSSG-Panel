// @vitest-environment jsdom
/** "Nieuwe server": keuzescherm per rol en quotum, de wizard voor games en websites, vervolgstappen en het commandopalet. */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { FeatureFlags, Implementation, Me, QuotaOverview, ServerDetail } from "@panel/api";
import { CommandPalette } from "@/app/_components/command-palette";
import { WizardFollowUp } from "@/app/_components/onboarding/follow-up";
import { ServerChooser } from "@/app/_components/onboarding/server-chooser";
import { ServerWizard } from "@/app/_components/onboarding/server-wizard";
import { autoAllocations, buildCatalog, initialSrvState, patternOptions, portRange, srvStepForError, type WizardTemplate } from "@/app/_components/onboarding/server-wizard-state";
import { loadFollowUp, saveFollowUp } from "@/app/_components/onboarding/wizard-state";
import { TOUR_STEPS } from "@/app/_components/onboarding/tour-steps";
import { en } from "@/app/_lib/i18n/en";
import { nl } from "@/app/_lib/i18n/nl";
import { renderWithTrpc, sessionFor } from "./utils";

const nav = vi.hoisted(() => ({ path: "/", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => nav.path,
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  cleanup();
  nav.push.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const adminMe = { user: { id: 1, discordId: "100000000000000001", name: "sanne", avatarUrl: null }, isAdmin: true, isOwner: true, isEmergency: false, totpEnabled: true, totpVerified: true } satisfies Me;
const userMe = { user: { id: 2, discordId: "100000000000000002", name: "blokgenoot", avatarUrl: null }, isAdmin: false, isOwner: false, isEmergency: false, totpEnabled: false, totpVerified: true } satisfies Me;
const user = { session: sessionFor("user"), locale: "en" as const };
const admin = { session: sessionFor("admin"), locale: "en" as const };
const input = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const next = () => fireEvent.click(screen.getByTestId("wizard-next"));
const heading = () => screen.getByTestId("wizard-heading").textContent;
const ALL: FeatureFlags = { games: true, websites: true, databases: true, backups: true, gitDeploy: true, statusPages: true, mail: true };

/** Quotum aanpassen (bv. alleen bepaalde templates, of het aantal servers vol). */
const patchQuota = (fn: (q: QuotaOverview) => QuotaOverview | null) => (m: Implementation) => {
  const orig = m.account.quota;
  (m.account as Mutable<typeof m.account>).quota = async (o) => {
    const q = await orig(o);
    return q ? fn(q) : null;
  };
};
const patchFeatures = (f: Partial<FeatureFlags>) => (m: Implementation) => {
  const orig = m.setup.status;
  (m.setup as Mutable<typeof m.setup>).status = async (o) => ({ ...(await orig(o)), features: { ...ALL, ...f } });
};
const both = (...ps: Array<(m: Implementation) => void>) => (m: Implementation) => ps.forEach((p) => p(m));

describe("keuzes (puur)", () => {
  const tpls = [
    { id: 1, slug: "paper", name: "Paper", type: "game" as const },
    { id: 3, slug: "valheim", name: "Valheim", type: "game" as const },
    { id: 11, slug: "java-generic", name: "Generic Java game", type: "game" as const },
    { id: 2, slug: "static", name: "Static site", type: "web" as const },
    { id: 8, slug: "php-8-3", name: "PHP 8.3", type: "web" as const },
    { id: 9, slug: "php-8-4", name: "PHP 8.4", type: "web" as const },
  ];
  it("categorieën, PHP als één keuze (nieuwste eerst), apps alleen met PHP", () => {
    const c = buildCatalog(tpls, ALL, null, true);
    expect(c.minecraft).toBe(true);
    expect(c.games.map((x) => x.key)).toEqual(["valheim", "java-generic"]);
    expect(c.web.map((x) => x.key)).toEqual(["static", "php"]);
    expect(c.web[1]!.slugs).toEqual(["php-8-4", "php-8-3"]);
    expect(c.apps.map((x) => x.key)).toEqual(["app-wordpress", "app-grav", "app-nextcloud", "app-dokuwiki", "app-shaarli", "app-mybb", "app-matomo"]);
    expect(buildCatalog(tpls.filter((t) => !t.slug.startsWith("php")), ALL, null, true).apps).toEqual([]);
  });
  it("uitgeschakelde functies en geen databaseruimte verbergen keuzes", () => {
    const off = buildCatalog(tpls, { ...ALL, games: false }, null, true);
    expect(off.minecraft).toBe(false);
    expect(off.games).toEqual([]);
    const noWeb = buildCatalog(tpls, { ...ALL, websites: false }, null, true);
    expect(noWeb.web).toEqual([]);
    expect(noWeb.apps).toEqual([]);
    expect(buildCatalog(tpls, { ...ALL, databases: false }, null, true).apps.map((x) => x.key)).toEqual(["app-grav", "app-dokuwiki", "app-shaarli"]);
    const q = { quota: { maxDatabases: 1 }, usage: { databases: 1 } } as unknown as QuotaOverview;
    expect(buildCatalog(tpls, ALL, q, false).apps.map((x) => x.key)).toEqual(["app-grav", "app-dokuwiki", "app-shaarli"]);
  });
  it("keuzelijst uit het patroon, poortvoorstel met vaste +1, poortgrenzen uit het quotum", () => {
    expect(patternOptions("^(true|false)$")).toEqual(["true", "false"]);
    expect(patternOptions("^[0-3]$")).toEqual(["0", "1", "2", "3"]);
    expect(patternOptions("^[A-Za-z0-9_-]{1,32}$")).toBeNull();
    const valheim = [
      { env: "SERVER_PORT", name: "Game", protocol: "udp" as const, offset: null, exact: false, required: false },
      { env: "QUERY_PORT", name: "Steam query", protocol: "udp" as const, offset: 1, exact: true, required: false },
    ];
    // 2456 heeft geen 2457 vrij, 2460 wel: dan 2460 + 2461.
    const free = [2456, 2460, 2461].map((port, i) => ({ id: i + 1, ip: "203.0.113.10", port }));
    expect(autoAllocations(valheim, free)).toEqual([2, 3]);
    const tpl = { ports: [valheim[0]!, { ...valheim[1]!, required: true, exact: false, offset: 1111 }] } as WizardTemplate;
    expect(portRange(tpl, { quota: { maxPortsPerServer: 1 } } as QuotaOverview)).toMatchObject({ min: 2, cap: 1 });
    expect(portRange(tpl, { quota: { maxPortsPerServer: null } } as QuotaOverview)).toMatchObject({ min: 2, max: 2, def: 2 });
  });
  it("serverfouten horen bij een stap", () => {
    const steps = ["name", "settings", "resources", "placement", "summary"] as const;
    const err = (message: string) => new TRPCError({ code: "PRECONDITION_FAILED", message });
    expect(srvStepForError(err("INVALID_VARIABLES: SERVER_PASSWORD"), [...steps])).toBe("settings");
    expect(srvStepForError(err("QUOTA_EXCEEDED: ports"), [...steps])).toBe("placement");
    expect(srvStepForError(err("QUOTA_EXCEEDED: disk"), [...steps])).toBe("resources");
    expect(srvStepForError(err("TEMPLATE_NOT_ALLOWED"), [...steps])).toBe("name");
    expect(srvStepForError(err("PORTS_REQUIRED: RELIABLE_PORT"), [...steps])).toBe("placement");
    expect(srvStepForError(err("DAEMON_UNREACHABLE"), [...steps])).toBeNull();
  });
});

describe("keuzescherm", () => {
  it("gebruiker met quotum: alle categorieën, Minecraft naar de bestaande wizard", async () => {
    renderWithTrpc(<ServerChooser me={userMe} />, user);
    await screen.findByTestId("server-chooser");
    expect(screen.getByTestId("new-minecraft").getAttribute("href")).toBe("/servers/new/minecraft");
    expect(screen.getByTestId("choice-valheim").getAttribute("href")).toBe("/servers/new/valheim");
    expect(screen.getByTestId("choice-satisfactory")).toBeTruthy();
    expect(screen.getByTestId("choice-static").getAttribute("href")).toBe("/servers/new/static");
    expect(screen.getByTestId("choice-php").textContent).toContain("PHP website");
    expect(screen.getByTestId("choice-app-wordpress").textContent).toContain("Uses one database from your quota");
  });

  it("alleen toegestane templates uit het quotum", async () => {
    renderWithTrpc(<ServerChooser me={userMe} />, { ...user, patch: patchQuota((q) => ({ ...q, templates: q.templates.filter((t) => t.slug === "static") })) });
    await screen.findByTestId("server-chooser");
    expect(screen.getByTestId("choice-static")).toBeTruthy();
    expect(screen.queryByTestId("new-minecraft")).toBeNull();
    expect(screen.queryByTestId("category-games")).toBeNull();
    expect(screen.queryByTestId("choice-php")).toBeNull();
    expect(screen.queryByTestId("category-apps")).toBeNull();
  });

  it("games uit: geen Minecraft en geen games; websites uit: geen websites en apps", async () => {
    renderWithTrpc(<ServerChooser me={userMe} />, { ...user, patch: patchFeatures({ games: false }) });
    await screen.findByTestId("category-web");
    await waitFor(() => expect(screen.queryByTestId("new-minecraft")).toBeNull());
    expect(screen.queryByTestId("category-games")).toBeNull();
    cleanup();
    renderWithTrpc(<ServerChooser me={adminMe} />, { ...admin, patch: patchFeatures({ websites: false }) });
    await screen.findByTestId("category-games");
    await waitFor(() => expect(screen.queryByTestId("category-web")).toBeNull());
    expect(screen.queryByTestId("category-apps")).toBeNull();
    cleanup();
    renderWithTrpc(<ServerChooser me={adminMe} />, { ...admin, patch: patchFeatures({ games: false, websites: false }) });
    expect(await screen.findByTestId("chooser-empty")).toBeTruthy();
  });

  it("admin zonder quotum ziet alles; gebruiker zonder quotum niets; quotum vol wordt gemeld", async () => {
    renderWithTrpc(<ServerChooser me={adminMe} />, admin);
    await screen.findByTestId("server-chooser");
    expect(screen.getByTestId("choice-app-nextcloud")).toBeTruthy();
    expect(screen.queryByTestId("chooser-quota-full")).toBeNull();
    cleanup();
    renderWithTrpc(<ServerChooser me={userMe} />, { ...user, patch: patchQuota(() => null) });
    expect(await screen.findByTestId("chooser-not-allowed")).toBeTruthy();
    cleanup();
    renderWithTrpc(<ServerChooser me={userMe} />, { ...user, patch: patchQuota((q) => ({ ...q, usage: { ...q.usage, servers: q.quota.maxServers } })) });
    expect(await screen.findByTestId("chooser-quota-full")).toBeTruthy();
  });
});

describe("wizard: Steam-game", () => {
  it("gebruiker: Satisfactory met variabele-validatie en twee poorten (verplichte reliable port) via servers.create", async () => {
    const { bodies } = renderWithTrpc(<ServerWizard me={userMe} choiceKey="satisfactory" />, user);
    await screen.findByTestId("server-wizard");
    expect(heading()).toBe("Name");
    next();
    expect(screen.getByText(en.onb.wizard.errName)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "Fabriek" } });
    next();
    expect(heading()).toBe("Settings");
    const max = screen.getByLabelText("Max players") as HTMLInputElement;
    expect(max.value).toBe("4");
    fireEvent.change(max, { target: { value: "99" } });
    next();
    expect(heading()).toBe("Settings");
    expect(max.getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(max, { target: { value: "8" } });
    next();
    expect(heading()).toBe("Resources");
    const ram = screen.getByLabelText("Memory") as HTMLInputElement;
    await waitFor(() => expect(ram.value).toBe("2")); // 2 GB: aanbevolen 12288, begrensd door wat er over is
    expect(screen.getByText(/64 MB to 2 GB/)).toBeTruthy(); // ruimte in het quotum, in de gekozen eenheid
    fireEvent.change(ram, { target: { value: "1.5" } });
    next();
    expect(heading()).toBe("Node and ports");
    const ports = screen.getByTestId("template-ports");
    expect(ports.textContent).toContain("Reliable messaging");
    expect(ports.textContent).toContain("required");
    expect(screen.getByTestId("ports-auto").textContent).toContain("This server gets 2 ports.");
    next();
    expect(heading()).toBe("Summary");
    expect(screen.getByTestId("wizard-summary").textContent).toContain("2 ports (automatic)");
    fireEvent.click(screen.getByTestId("wizard-create"));
    await waitFor(() => expect(nav.push).toHaveBeenCalled());
    expect(input(bodies, "servers.create")[0]).toMatchObject({ name: "Fabriek", templateId: 7, nodeId: 1, ports: 2, variables: { MAX_PLAYERS: "8" }, limits: { ramMb: 1536 } });
    expect(input(bodies, "admin.servers.create")).toEqual([]);
    const uuid = String(nav.push.mock.calls[0]![0]).split("/").pop()!;
    expect(loadFollowUp(uuid)).toMatchObject({ generic: true });
  });

  it("gebruiker: te weinig poorten in het quotum wordt bij Node en poorten gemeld", async () => {
    renderWithTrpc(<ServerWizard me={userMe} choiceKey="satisfactory" />, { ...user, patch: patchQuota((q) => ({ ...q, quota: { ...q.quota, maxPortsPerServer: 1 } })) });
    await screen.findByTestId("server-wizard");
    sessionStorage.clear();
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "x" } });
    next();
    next();
    await waitFor(() => expect((screen.getByLabelText("Memory") as HTMLInputElement).value).not.toBe(""));
    next();
    next();
    expect(heading()).toBe("Node and ports");
    expect(screen.getByText(/needs at least 2 ports, but your quota allows 1/)).toBeTruthy();
  });

  it("admin: Valheim, poort per template-poort (query = game + 1), wachtwoord verplicht, admin.servers.create", async () => {
    const { bodies } = renderWithTrpc(<ServerWizard me={adminMe} choiceKey="valheim" />, admin);
    await screen.findByTestId("server-wizard");
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "Vikingen" } });
    next();
    expect(heading()).toBe("Settings");
    next();
    expect(screen.getByLabelText("Password").getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "geheim123" } });
    next();
    await waitFor(() => expect((screen.getByLabelText("Memory") as HTMLInputElement).value).toBe("4")); // 4 GB
    next();
    expect(heading()).toBe("Node and ports");
    const slot0 = (await screen.findByTestId("port-slot-0")) as HTMLSelectElement;
    await waitFor(() => expect(slot0.value).toBe("3"));
    const slot1 = screen.getByTestId("port-slot-1") as HTMLSelectElement;
    expect(slot1.value).toBe("4");
    expect(screen.getByTestId("port-slots").textContent).toContain("primary +1");
    // Dezelfde poort twee keer: fout bij die poort.
    fireEvent.change(slot1, { target: { value: "3" } });
    next();
    expect(heading()).toBe("Node and ports");
    expect(screen.getByText(en.swz.errPortDuplicate)).toBeTruthy();
    fireEvent.change(slot1, { target: { value: "4" } });
    next();
    expect(screen.getByTestId("wizard-summary").textContent).toContain("203.0.113.10:25567, 203.0.113.10:25568");
    expect(screen.getByTestId("wizard-summary").textContent).toContain("••••");
    fireEvent.click(screen.getByTestId("wizard-create"));
    await waitFor(() => expect(nav.push).toHaveBeenCalled());
    expect(input(bodies, "admin.servers.create")[0]).toMatchObject({ name: "Vikingen", ownerId: 1, nodeId: 1, templateId: 3, allocationIds: [3, 4], variables: { SERVER_NAME: "My Valheim server", SERVER_PASSWORD: "geheim123" }, startOnInstall: true, limits: { ramMb: 4096, diskMb: 20_000, swapMb: 0 } }); // standaard (20 GB) wint van recommended (4 GB): die is lager
    expect(input(bodies, "servers.create")).toEqual([]);
  });

  it("quotafout van de server: terug naar Middelen met de melding; de staat blijft na een refresh", async () => {
    sessionStorage.setItem("panel.srvwizard.2.valheim", JSON.stringify({ ...initialSrvState("valheim"), step: 4, name: "X", vars: { SERVER_PASSWORD: "geheim123" }, ramMb: "512", cpuPct: "50", diskMb: "512" }));
    renderWithTrpc(<ServerWizard me={userMe} choiceKey="valheim" />, {
      ...user,
      patch: (m) => {
        (m.servers as Mutable<typeof m.servers>).create = () => {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "QUOTA_EXCEEDED: ram" });
        };
      },
    });
    await screen.findByTestId("wizard-summary");
    fireEvent.click(screen.getByTestId("wizard-create"));
    await waitFor(() => expect(heading()).toBe("Resources"));
    expect(screen.getByTestId("wizard-server-error").textContent).toMatch(/quota/i);
    expect(nav.push).not.toHaveBeenCalled();
    cleanup();
    renderWithTrpc(<ServerWizard me={userMe} choiceKey="valheim" />, user);
    expect(((await screen.findByLabelText("Memory")) as HTMLInputElement).value).toBe("512");
  });

  it("onbekende of niet-toegestane keuze", async () => {
    renderWithTrpc(<ServerWizard me={userMe} choiceKey="valheim" />, { ...user, patch: patchQuota((q) => ({ ...q, templates: q.templates.filter((t) => t.slug !== "valheim") })) });
    expect(await screen.findByTestId("wizard-unknown-choice")).toBeTruthy();
  });
});

describe("wizard: website", () => {
  it("statische site met domein: servers.create zonder poorten, daarna domains.add (+ www-doorsturing)", async () => {
    const { bodies } = renderWithTrpc(<ServerWizard me={userMe} choiceKey="static" />, user);
    await screen.findByTestId("server-wizard");
    expect(screen.getByTestId("wizard-steps").textContent).not.toContain("Settings");
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "Mijn site" } });
    next();
    expect(heading()).toBe("Resources");
    await waitFor(() => expect((screen.getByLabelText("Memory") as HTMLInputElement).value).toBe("512"));
    next();
    expect(screen.getByText(en.swz.webNoPorts)).toBeTruthy();
    next();
    expect(heading()).toBe("Domain");
    fireEvent.click(screen.getByTestId("opt-domain"));
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "niet geldig" } });
    next();
    expect(screen.getByText(en.swz.errDomain)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Domain"), { target: { value: "https://Site.test/" } });
    expect(screen.getByText(en.swz.domainExplain)).toBeTruthy();
    expect(await screen.findByTestId("domain-verify-hint")).toBeTruthy(); // TXT-waarde van de eigenaar, al vóór het aanmaken
    next();
    expect(heading()).toBe("Summary");
    expect(screen.getByTestId("wizard-summary").textContent).toContain("site.test → www.site.test");
    fireEvent.click(screen.getByTestId("wizard-create"));
    await waitFor(() => expect(nav.push).toHaveBeenCalled());
    expect(input(bodies, "servers.create")[0]).toMatchObject({ name: "Mijn site", templateId: 2, ports: 1, variables: {} });
    const uuid = String(nav.push.mock.calls[0]![0]).split("/").pop()!;
    expect(input(bodies, "domains.add")).toEqual([
      { uuid, hostname: "site.test" },
      { uuid, hostname: "www.site.test", redirectTo: "site.test" },
    ]);
    expect(loadFollowUp(uuid)).toMatchObject({ generic: true, domain: { hostname: "site.test" } });
  });

  it("PHP: versie kiezen bepaalt de template; admin kiest de node", async () => {
    const { bodies } = renderWithTrpc(<ServerWizard me={adminMe} choiceKey="php" />, admin);
    await screen.findByTestId("server-wizard");
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "Blog" } });
    next();
    const v = (await screen.findByTestId("php-version")) as HTMLSelectElement;
    expect(v.value).toBe("php-8-4");
    fireEvent.change(v, { target: { value: "php-8-3" } });
    expect(await screen.findByLabelText("PHP memory limit")).toBeTruthy();
    expect(screen.queryByLabelText("PHP ini scan dir")).toBeNull(); // niet user_editable
    next();
    await waitFor(() => expect((screen.getByLabelText("Memory") as HTMLInputElement).value).not.toBe(""));
    next();
    expect((screen.getByLabelText("Node") as HTMLSelectElement).value).toBe("1");
    next();
    next();
    fireEvent.click(screen.getByTestId("wizard-create"));
    await waitFor(() => expect(nav.push).toHaveBeenCalled());
    expect(input(bodies, "admin.servers.create")[0]).toMatchObject({ templateId: 8, allocationIds: [], variables: { PHP_MEMORY_LIMIT: "256M" } });
    expect(input(bodies, "domains.add")).toEqual([]);
  });

  it("one-click app: beheerder valideren, na de installatie apps.install op de serverpagina", async () => {
    const { bodies } = renderWithTrpc(<ServerWizard me={userMe} choiceKey="app-wordpress" />, user);
    await screen.findByTestId("server-wizard");
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "WP" } });
    next();
    next();
    await waitFor(() => expect((screen.getByLabelText("Disk") as HTMLInputElement).value).toBe("2")); // 2 GB
    next();
    next();
    next();
    expect(heading()).toBe("App");
    next();
    expect(screen.getByText(en.swz.errAppEmail)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("E-mail address"), { target: { value: "wp@site.test" } });
    next();
    expect(screen.getByTestId("wizard-summary").textContent).toContain("WordPress");
    fireEvent.click(screen.getByTestId("wizard-create"));
    await waitFor(() => expect(nav.push).toHaveBeenCalled());
    expect(input(bodies, "servers.create")[0]).toMatchObject({ templateId: 9 });
    const uuid = String(nav.push.mock.calls[0]![0]).split("/").pop()!;
    expect(loadFollowUp(uuid)).toMatchObject({ app: { id: "wordpress", admin: { username: "admin", email: "wp@site.test" } } });
    expect(input(bodies, "apps.install")).toEqual([]);
  });
});

describe("vervolgstappen: website", () => {
  const uuid = "3a1d9b7c-5e6f-4a8b-9c0d-112233445566";
  const server = (status: ServerDetail["status"]) => ({ uuid, status }) as unknown as ServerDetail;
  it("wacht op de installatie, installeert dan de app en toont de domeinverificatie", async () => {
    saveFollowUp(uuid, { createdAt: Date.now(), generic: true, app: { id: "wordpress", name: "WordPress", admin: { username: "admin", email: "wp@site.test" } }, domain: { hostname: "site.test" } });
    function Harness() {
      const [st, setSt] = useState<ServerDetail["status"]>("installing");
      return (
        <>
          <button onClick={() => setSt("online")}>klaar</button>
          <WizardFollowUp server={server(st)} status={st} />
        </>
      );
    }
    const { bodies } = renderWithTrpc(<Harness />, {
      ...user,
      patch: (m) => {
        (m.domains as Mutable<typeof m.domains>).list = () => [{ id: 77, serverUuid: uuid, hostname: "site.test", protocol: "http", targetPort: null, redirectTo: null, wildcard: false, dnsProviderId: null, sslStatus: "pending", dnsStatus: "unchecked", lastCheckedAt: null, verifiedAt: null, verification: { name: "_bssg-verify.site.test", value: "bssg-verify=abc", status: "missing", actual: [], checkedAt: null }, readOnly: false }];
      },
    });
    await screen.findByTestId("wizard-follow-up");
    expect(screen.getByText(en.onb.followUp.title)).toBeTruthy();
    expect(screen.getByTestId("follow-up-install").getAttribute("data-state")).toBe("running");
    expect(await screen.findByTestId("domain-verification")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(input(bodies, "apps.install")).toEqual([]);
    fireEvent.click(screen.getByText("klaar"));
    await waitFor(() => expect(input(bodies, "apps.install")).toEqual([{ uuid, appId: "wordpress", admin: { username: "admin", email: "wp@site.test" } }]));
    expect(await screen.findByTestId("follow-up-app-link")).toBeTruthy();
    expect(loadFollowUp(uuid)?.app?.admin).toBeNull();
    expect(screen.getByText(en.onb.followUp.allDone)).toBeTruthy();
  });
});

describe("commandopalet en rondleiding", () => {
  it("Nieuwe server en Nieuwe Minecraft-server als actie", async () => {
    renderWithTrpc(<CommandPalette me={userMe} />, user);
    act(() => void fireEvent.keyDown(window, { key: "k", ctrlKey: true }));
    const dialog = await screen.findByTestId("command-palette");
    fireEvent.change(within(dialog).getByRole("combobox"), { target: { value: "new" } });
    await waitFor(() => expect(within(dialog).getByText("New server")).toBeTruthy());
    expect(within(dialog).getByText("New Minecraft server")).toBeTruthy();
    fireEvent.click(within(dialog).getByText("New server"));
    expect(nav.push).toHaveBeenCalledWith("/servers/new");
  });

  it("de stap bij new-server noemt Nieuwe server (NL en EN)", () => {
    const step = TOUR_STEPS.user.find((s) => s.targets.includes('[data-tour="new-server"]'))!;
    expect(step.text(en.onb.tour).body).toContain("New server");
    expect(step.text(nl.onb.tour).body).toContain("Nieuwe server");
  });
});
