// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ErrorsView } from "@/app/_components/admin/errors";
import { MonitoringView } from "@/app/_components/admin/monitoring";
import { serverTabs } from "@/app/_components/server/server-tabs";
import { PublicStatusView } from "@/app/_components/status/public-status";
import { UptimePanel } from "@/app/_components/uptime/uptime-panel";
import { DICTS } from "@/app/_lib/i18n";
import { renderWithTrpc, sessionFor } from "./utils";

const search = new URLSearchParams();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/admin/monitoring", useParams: () => ({}), useSearchParams: () => search }));

const SMP = "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6";
const SITE = "c0ffee00-1234-4abc-8def-0123456789ab";

beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});
afterEach(cleanup);
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("i18n", () => {
  it("NL en EN hebben dezelfde sleutels voor obs", () => {
    const keys = (o: unknown, p = ""): string[] => (o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => keys(v, `${p}.${k}`)) : [p]);
    expect(keys(DICTS.nl.obs).sort()).toEqual(keys(DICTS.en.obs).sort());
  });
});

describe("Beheer > Monitoring", () => {
  it("cijfers, nodes, grafieken en backuplocaties; periode kiezen", async () => {
    const r = renderWithTrpc(<MonitoringView />, { session: sessionFor("admin"), locale: "nl" });
    const tiles = await screen.findByTestId("monitoring-tiles");
    expect(tiles.textContent).toContain("Actieve sessies");
    expect(tiles.textContent).toContain("Open fouten");
    expect(within(tiles).getByRole("link", { name: /Open fouten/ }).getAttribute("href")).toBe("/admin/errors");
    expect(screen.getAllByTestId("monitoring-node").length).toBeGreaterThan(0);
    expect(screen.getAllByTestId("chart-card").length).toBeGreaterThan(5);
    expect(screen.getByText("Backblaze B2")).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("monitoring-range")).getByRole("button", { name: "7 dagen" }));
    await waitFor(() => expect(r.calls.some((c) => c.includes("admin.monitoring.overview"))).toBe(true));
  });

  it("metrics-token: één keer tonen; localhost uitzetten", async () => {
    const r = renderWithTrpc(<MonitoringView />, { session: sessionFor("admin"), locale: "en" });
    const card = await screen.findByTestId("metrics-settings");
    fireEvent.click(await within(card).findByRole("button", { name: "Make token" }));
    expect((await screen.findByTestId("metrics-token")).textContent).toMatch(/^pm_/);
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    expect(await within(card).findByText(/Token pm_mock… made/)).toBeTruthy();
    fireEvent.click(within(card).getByRole("switch", { name: /Allow without token/ }));
    await waitFor(() => expect(inputs(r.bodies, "admin.monitoring.setMetricsSettings")).toEqual([{ enabled: true, allowLocal: false }]));
  });
});

describe("Beheer > Fouten", () => {
  it("open fouten met aantal, link en details; opgelost markeren", async () => {
    const r = renderWithTrpc(<ErrorsView />, { session: sessionFor("admin"), locale: "nl" });
    const groups = await screen.findAllByTestId("error-group");
    expect(groups).toHaveLength(3); // de opgeloste staat niet bij "Open"
    const crash = groups.find((g) => g.textContent?.includes("Servercrash"))!;
    expect(crash.textContent).toContain("4×");
    expect(within(crash).getByRole("link", { name: /Details \/ log openen/ }).getAttribute("href")).toBe(`/servers/${SMP}/console`);
    fireEvent.click(within(crash).getByRole("button", { name: "Details" }));
    expect(await within(crash).findByTestId("error-detail")).toBeTruthy();
    fireEvent.click(within(crash).getByRole("button", { name: "Markeren als opgelost" }));
    await waitFor(() => expect(inputs(r.bodies, "admin.errors.resolve")).toEqual([{ ids: [1] }]));
    await waitFor(() => expect(screen.getAllByTestId("error-group")).toHaveLength(2));
    // bulk: selecteren en samen oplossen
    fireEvent.click(screen.getByLabelText("Alles op deze pagina selecteren"));
    fireEvent.click(screen.getByTestId("errors-resolve-selected"));
    await waitFor(() => expect(inputs(r.bodies, "admin.errors.resolve")).toHaveLength(2));
    expect(await screen.findByText(/Niets open/)).toBeTruthy();
    // Opgelost tonen en heropenen
    fireEvent.click(screen.getByRole("button", { name: "Opgelost" }));
    const resolved = await screen.findAllByTestId("error-group");
    fireEvent.click(within(resolved[0]!).getByRole("button", { name: "Heropenen" }));
    await waitFor(() => expect(inputs(r.bodies, "admin.errors.reopen")).toHaveLength(1));
  });

  it("filteren op bron", async () => {
    renderWithTrpc(<ErrorsView />, { session: sessionFor("admin"), locale: "en" });
    await screen.findAllByTestId("error-group");
    fireEvent.change(screen.getByLabelText("Source"), { target: { value: "deploy" } });
    expect(await screen.findByText("No errors match these filters.")).toBeTruthy();
  });
});

describe("Uptime (server)", () => {
  it("tabblad voor elke server", () => {
    const tabs = serverTabs({ uuid: SMP, type: "game", isOwner: false, permissions: [] }).map((t) => t.key);
    expect(tabs).toContain("uptime");
  });

  it("toont checks met staat, uptime en 30-dagenbalk; toevoegen, nu controleren, uitzetten", async () => {
    const r = renderWithTrpc(<UptimePanel uuid={SMP} />, { session: sessionFor("admin"), locale: "nl" });
    const check = await screen.findByTestId("uptime-check");
    expect(check.textContent).toContain("Minecraft-ping");
    expect(within(check).getByTestId("uptime-state").textContent).toBe("Onbereikbaar");
    expect(within(check).getByRole("img", { name: "Laatste 30 dagen" })).toBeTruthy();
    fireEvent.click(within(check).getByRole("button", { name: "Nu controleren" }));
    await waitFor(() => expect(inputs(r.bodies, "uptime.checkNow")).toHaveLength(1));
    fireEvent.click(within(check).getByRole("button", { name: "Geschiedenis" }));
    expect(await within(check).findByTestId("uptime-history")).toBeTruthy();
    expect(await within(check).findByText("Laatste mislukte checks")).toBeTruthy();

    fireEvent.click(screen.getByTestId("uptime-add"));
    const form = await screen.findByTestId("uptime-add-form");
    await within(form).findByLabelText("Adres");
    fireEvent.change(within(form).getByLabelText("Melden na"), { target: { value: "5" } });
    fireEvent.click(within(form).getByRole("button", { name: "Toevoegen" }));
    await waitFor(() => expect(inputs(r.bodies, "uptime.create")[0]).toMatchObject({ uuid: SMP, kind: "tcp", failThreshold: 5, intervalSeconds: 60 }));
    await waitFor(() => expect(screen.getAllByTestId("uptime-check")).toHaveLength(2));

    const first = screen.getAllByTestId("uptime-check")[0]!;
    fireEvent.click(within(first).getByRole("switch"));
    await waitFor(() => expect(inputs(r.bodies, "uptime.update")[0]).toMatchObject({ enabled: false }));
  });

  it("automatische check van een site: verwijderen = uitzetten", async () => {
    const r = renderWithTrpc(<UptimePanel uuid={SITE} />, { session: sessionFor("admin"), locale: "en" });
    const check = await screen.findByTestId("uptime-check");
    expect(check.textContent).toContain("automatic");
    expect(check.textContent).toContain("harbor-panel.test");
    fireEvent.click(within(check).getByRole("button", { name: "Switch off" }));
    await waitFor(() => expect(inputs(r.bodies, "uptime.delete")).toHaveLength(1));
    expect(await within(await screen.findByTestId("uptime-check")).findByText("Paused")).toBeTruthy();
  });
});

describe("Statuspagina", () => {
  it("uptimebalk per dienst van buitenaf", () => {
    renderWithTrpc(
      <PublicStatusView
        status={{
          title: "Status",
          description: null,
          kind: "server",
          branding: { panelName: "Panel", logoUrl: null, accentColor: "#5865f2" },
          overall: "operational",
          updatedAt: new Date(),
          servers: [{ name: "SMP", type: "game", state: "online", players: null, uptime24h: 100, uptime7d: 100, hours: Array(24).fill(100), days: Array(7).fill(100), address: null, checks: [{ kind: "minecraft", label: null, state: "up", uptime30d: 99.5, latencyMs: 40, days: Array(30).fill(100) }] }],
        }}
      />,
      { session: null, locale: "nl" },
    );
    const c = screen.getByTestId("public-checks");
    expect(c.textContent).toContain("Van buitenaf gecontroleerd");
    expect(c.textContent).toContain("99.50%");
    expect(within(c).getByText("Bereikbaar")).toBeTruthy();
  });
});
