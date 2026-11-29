// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Implementation, ServerDetail } from "@panel/api";
import { CurseforgeSettingsCard } from "@/app/_components/admin/curseforge-card";
import { ScheduleManager } from "@/app/_components/schedules/schedule-manager";
import { BlueMapManager } from "@/app/_components/server/bluemap-manager";
import { ContentManager } from "@/app/_components/server/content-manager";
import { parseWarnings, previewText, RestartCountdownBanner, RestartCountdownButton } from "@/app/_components/server/restart-countdown";
import { serverTabs } from "@/app/_components/server/server-tabs";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/", useParams: () => ({}) }));
afterEach(cleanup);

const GAME = "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6";
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const admin = { session: sessionFor("admin"), locale: "en" as const };
const nl = { session: sessionFor("admin"), locale: "nl" as const };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const server = (over: Partial<ServerDetail> = {}) => ({ uuid: GAME, name: "SMP", type: "game", templateSlug: "paper", isOwner: true, permissions: ["files.read", "files.write", "power", "schedule.manage"], variables: [], ...over }) as unknown as ServerDetail;

describe("tabblad Kaart", () => {
  it("alleen voor Paper/Folia/Fabric", () => {
    const base = { uuid: GAME, type: "game" as const, isOwner: true, permissions: [] as ServerDetail["permissions"] };
    expect(serverTabs({ ...base, bluemap: true }).find((t) => t.key === "map")?.href).toBe(`/servers/${GAME}/map`);
    expect(serverTabs({ ...base, bluemap: false }).map((t) => t.key)).not.toContain("map");
  });
});

describe("CurseForge in de Plugins/Mods-tab", () => {
  it("zonder sleutel: melding en geen zoekopdracht naar CurseForge", async () => {
    const { bodies, calls } = renderWithTrpc(<ContentManager server={server()} />, { ...admin });
    await screen.findByTestId("content-search");
    fireEvent.change(screen.getByLabelText("Source"), { target: { value: "curseforge" } });
    expect((await screen.findByTestId("curseforge-disabled")).textContent).toMatch(/administrator has to set a CurseForge API key/);
    expect(calls.join(",")).not.toMatch(/content\.search.*curseforge/);
    expect(inputs(bodies, "content.search")).toEqual([]);
  });

  it("modpack van CurseForge: niet-downloadbare mods worden met pad en link gemeld", async () => {
    const patch = (m: Implementation) => {
      const c = m.content as Mutable<typeof m.content>;
      c.info = () => ({ supported: true, kind: "mod", directory: "/mods", loaders: ["fabric"], sources: ["modrinth", "curseforge"], gameVersion: "1.21.5", modpacks: true, curseforgeEnabled: true });
      const orig = c.search;
      c.search = (o) => (o.input.source === "curseforge" ? { hits: [{ source: "curseforge", projectId: "123456", name: "Forge-free Pack", description: "pack", author: "someone", downloads: 5, iconUrl: null, url: "https://www.curseforge.com/minecraft/modpacks/x" }], total: 1 } : orig(o));
    };
    const { bodies } = renderWithTrpc(<ContentManager server={server({ templateSlug: "fabric" })} />, { ...admin, patch });
    const card = await screen.findByTestId("content-modpacks");
    fireEvent.change(within(card).getByLabelText("Source"), { target: { value: "curseforge" } });
    fireEvent.click(await within(card).findByRole("button", { name: "Import Forge-free Pack" }));
    fireEvent.click(within(await screen.findByTestId("modpack-confirm")).getByRole("button", { name: "Import modpack" }));
    const warn = await screen.findByTestId("modpack-not-downloadable");
    expect(warn.textContent).toContain("1 mod could not be downloaded");
    expect(within(warn).getByRole("link", { name: "Some Locked Mod" }).getAttribute("href")).toBe("https://www.curseforge.com/minecraft/mc-mods/locked/files/1");
    expect(warn.textContent).toContain("/mods/locked-1.0.jar");
    expect(inputs(bodies, "content.importModpack")).toEqual([{ uuid: GAME, source: { type: "curseforge", projectId: "123456" }, reinstall: true }]);
  });
});

describe("admin: CurseForge-sleutel", () => {
  it("opslaan en verwijderen; de sleutel komt niet terug", async () => {
    const { bodies } = renderWithTrpc(<CurseforgeSettingsCard />, { ...admin });
    await screen.findByText("No key: CurseForge is off");
    const save = screen.getByRole("button", { name: "Check and save" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "$2a$10$nepSleutelVoorTestsAAAAAAAAAAAA" } });
    fireEvent.click(save);
    await screen.findByText("Key checked and saved.");
    expect(screen.getByText("A key is set")).toBeTruthy();
    expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    await screen.findByText("Key removed. CurseForge is off.");
    expect(inputs(bodies, "admin.settings.setCurseforge")).toEqual([{ apiKey: "$2a$10$nepSleutelVoorTestsAAAAAAAAAAAA" }, { apiKey: null }]);
  });
});

describe("BlueMap", () => {
  it("installeren vraagt toestemming en een domein; daarna verificatie en verwijderen", async () => {
    const { bodies } = renderWithTrpc(<BlueMapManager server={server()} />, { ...admin });
    await screen.findByTestId("bluemap-manager");
    const install = screen.getByRole("button", { name: "Install BlueMap" }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText("Map domain"), { target: { value: "map.example.test" } });
    expect(install.disabled).toBe(true); // nog geen toestemming
    fireEvent.click(screen.getByTestId("bluemap-accept"));
    expect(install.disabled).toBe(false);
    fireEvent.click(install);
    const dom = await screen.findByTestId("bluemap-domain");
    expect(dom.textContent).toContain("map.example.test");
    expect(dom.textContent).toContain("Read only");
    expect(dom.textContent).toMatch(/goes live once the domain is verified/);
    expect(inputs(bodies, "bluemap.enable")).toEqual([{ uuid: GAME, hostname: "map.example.test", acceptDownload: true, restart: true }]);
    fireEvent.click(screen.getByRole("button", { name: "Remove BlueMap" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove BlueMap" }));
    await waitFor(() => expect(screen.queryByTestId("bluemap-domain")).toBeNull());
    expect(inputs(bodies, "bluemap.disable")).toEqual([{ uuid: GAME, removeData: false }]);
  });

  it("geverifieerd: link naar de kaart; niet ondersteund: uitleg", async () => {
    const patch = (m: Implementation) => {
      (m.bluemap as Mutable<typeof m.bluemap>).status = () => ({ supported: true, reason: null, enabled: true, version: "5.4", url: "https://map.example.test/", port: 8100, domain: { id: 9, serverUuid: GAME, hostname: "map.example.test", protocol: "http", targetPort: 8100, redirectTo: null, wildcard: false, dnsProviderId: null, sslStatus: "active", dnsStatus: "ok", lastCheckedAt: null, verifiedAt: new Date(), verification: null, readOnly: true } });
    };
    renderWithTrpc(<BlueMapManager server={server()} />, { ...admin, patch });
    expect((await screen.findByTestId("bluemap-open")).getAttribute("href")).toBe("https://map.example.test/");
    expect(screen.getByText("SSL active")).toBeTruthy();
    cleanup();
    renderWithTrpc(<BlueMapManager server={server({ templateSlug: "velocity" })} />, { ...nl, patch: (m) => ((m.bluemap as Mutable<typeof m.bluemap>).status = () => ({ supported: false, reason: "DOMAINS_NOT_ALLOWED", enabled: false, version: null, url: null, port: 8100, domain: null })) });
    expect((await screen.findByTestId("bluemap-unavailable")).textContent).toContain("Een beheerder moet eerst domeinen voor deze server toestaan.");
    expect(screen.queryByRole("button", { name: "BlueMap installeren" })).toBeNull();
  });
});

describe("herstart met aftellen", () => {
  it("parse en voorbeeld", () => {
    expect(parseWarnings("10, 600 300;60")).toEqual([600, 300, 60, 10]);
    expect(parseWarnings("60, 60")).toBeNull();
    expect(parseWarnings("0")).toBeNull();
    expect(parseWarnings("abc")).toBeNull();
    expect(previewText(null, "nl", 600)).toBe("De server herstart over 10 minuten.");
    expect(previewText("Restart in {time}!", "en", 1)).toBe("Restart in 1 second!");
  });

  it("knop opent de dialoog, start met de instellingen; de melding toont de aftelling met annuleren", async () => {
    const { bodies } = renderWithTrpc(
      <>
        <RestartCountdownButton server={server()} />
        <RestartCountdownBanner server={server()} />
      </>,
      { ...admin },
    );
    fireEvent.click(await screen.findByTestId("countdown-open"));
    const warn = await screen.findByLabelText("Warnings (seconds before the restart)");
    fireEvent.change(warn, { target: { value: "300, 30" } });
    fireEvent.change(screen.getByLabelText("Own text (optional)"), { target: { value: "Back in {time}" } });
    expect(screen.getByTestId("cd-preview").textContent).toBe("Preview: Back in 5 minutes");
    fireEvent.click(screen.getByRole("button", { name: "Start countdown" }));
    const banner = await screen.findByTestId("countdown-banner");
    expect(banner.textContent).toMatch(/Restart at/);
    expect(inputs(bodies, "restarts.start")).toEqual([{ uuid: GAME, countdown: { warnings: [300, 30], message: "Back in {time}", language: "en", onlyWithPlayers: true } }]);
    fireEvent.click(within(banner).getByRole("button", { name: "Cancel restart" }));
    await waitFor(() => expect(screen.queryByTestId("countdown-banner")).toBeNull());
  });

  it("schema met aftellen: velden alleen bij herstart op Minecraft, en meegestuurd", async () => {
    const { bodies } = renderWithTrpc(<ScheduleManager uuid={GAME} minecraft />, { ...admin });
    fireEvent.click(await screen.findByRole("button", { name: /Add schedule|New schedule|Add/ }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Nightly" } });
    const box = screen.getByTestId("sch-countdown");
    fireEvent.click(within(box).getByRole("checkbox"));
    fireEvent.change(within(box).getByLabelText("Warnings (seconds before the restart)"), { target: { value: "600, 60" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(inputs(bodies, "schedules.create")).toHaveLength(1));
    expect(inputs(bodies, "schedules.create")[0]).toMatchObject({ action: "restart", countdown: { warnings: [600, 60], message: null, language: "nl", onlyWithPlayers: true } });
    expect((await screen.findAllByTestId("schedule-row")).some((r) => /countdown from 600 s/.test(r.textContent ?? ""))).toBe(true);
    cleanup();
    renderWithTrpc(<ScheduleManager uuid={GAME} />, { ...admin });
    fireEvent.click(await screen.findByRole("button", { name: /Add schedule|New schedule|Add/ }));
    expect(screen.queryByTestId("sch-countdown")).toBeNull();
  });
});
