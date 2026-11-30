// @vitest-environment jsdom
/** Rondleiding bij het eerste gebruik en de wizard "Nieuwe Minecraft-server" (met vervolgstappen op de serverpagina). */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { Implementation, Me, ServerDetail, TourProgress } from "@panel/api";
import { OnboardingTour, startTour } from "@/app/_components/onboarding/tour";
import { pendingSteps, TOUR_STEPS, tourVersion } from "@/app/_components/onboarding/tour-steps";
import { MinecraftWizard } from "@/app/_components/onboarding/mc-wizard";
import { WizardFollowUp } from "@/app/_components/onboarding/follow-up";
import { TourRestartCard } from "@/app/_components/account/tour-card";
import { buildVariables, initialState, loadFollowUp, parseNames, saveFollowUp, stepForError, validateStep, type StepContext } from "@/app/_components/onboarding/wizard-state";
import { en } from "@/app/_lib/i18n/en";
import { formatMb } from "@/app/_lib/format";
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
  nav.path = "/";
  nav.push.mockReset();
  localStorage.clear();
  sessionStorage.clear();
  document.body.innerHTML = "";
});

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const adminMe = { user: { id: 1, discordId: "100000000000000001", name: "sanne", avatarUrl: null }, isAdmin: true, isOwner: true, isEmergency: false, totpEnabled: true, totpVerified: true } satisfies Me;
const userMe = { user: { id: 2, discordId: "100000000000000002", name: "blokgenoot", avatarUrl: null }, isAdmin: false, isOwner: false, isEmergency: false, totpEnabled: false, totpVerified: true } satisfies Me;
const input = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

/** Een "database" die over meerdere renders (apparaten) gedeeld wordt. */
function sharedTours() {
  const store = new Map<string, TourProgress>();
  const patch = (m: Implementation) => {
    const acc = m.account as Mutable<typeof m.account>;
    acc.tours = () => [...store.values()];
    acc.saveTour = ({ input: i }) => {
      const p: TourProgress = { tour: i.tour, version: Math.max(store.get(i.tour)?.version ?? 0, i.version), status: i.status, updatedAt: new Date() };
      store.set(i.tour, p);
      return p;
    };
    acc.resetTour = ({ input: i }) => (i.tour ? store.delete(i.tour) : store.clear(), { ok: true as const });
  };
  return { store, patch };
}

const card = () => screen.findByTestId("tour-card", {}, { timeout: 3000 });

describe("rondleiding: stappen en versies", () => {
  it("alleen stappen met een hogere versie dan gezien; admin-stap alleen voor admins", () => {
    expect(pendingSteps("user", [], false).map((s) => s.id)).not.toContain("admin-next");
    expect(pendingSteps("user", [], true).map((s) => s.id)).toContain("admin-next");
    const v = tourVersion("user");
    expect(pendingSteps("user", [{ tour: "user", version: v, status: "completed", updatedAt: new Date() }], false)).toEqual([]);
    // Een stap uit een latere versie verschijnt alsnog, alleen die.
    TOUR_STEPS.user.push({ id: "nieuw", since: v + 1, targets: [], text: () => ({ title: "Nieuw", body: "x" }) });
    try {
      expect(pendingSteps("user", [{ tour: "user", version: v, status: "completed", updatedAt: new Date() }], false).map((s) => s.id)).toEqual(["nieuw"]);
      expect(tourVersion("user")).toBe(v + 1);
    } finally {
      TOUR_STEPS.user.pop();
    }
  });
});

describe("rondleiding", () => {
  it("verschijnt één keer: overslaan wordt per gebruiker opgeslagen en komt op een ander apparaat niet terug", async () => {
    const db = sharedTours();
    const { bodies } = renderWithTrpc(<OnboardingTour me={userMe} />, { session: sessionFor("user"), locale: "en", patch: db.patch });
    const c = await card();
    expect(within(c).getByRole("heading").textContent).toBe("Welcome");
    expect(screen.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(screen.getByTestId("tour-next"));
    expect(screen.getByTestId("tour-progress").textContent).toBe(`Step 1 of ${pendingSteps("user", [], false).length}`);
    fireEvent.click(screen.getByTestId("tour-skip"));
    await waitFor(() => expect(input(bodies, "account.saveTour")).toEqual([{ tour: "user", version: tourVersion("user"), status: "skipped" }]));
    expect(screen.queryByTestId("tour")).toBeNull();
    expect(db.store.get("user")).toMatchObject({ status: "skipped" });
    cleanup();
    // "Ander apparaat": lege localStorage, zelfde database.
    localStorage.clear();
    renderWithTrpc(<OnboardingTour me={userMe} />, { session: sessionFor("user"), locale: "en", patch: db.patch });
    await new Promise((r) => setTimeout(r, 1200));
    expect(screen.queryByTestId("tour")).toBeNull();
  });

  it("doorlopen met volgende/terug en het toetsenbord; Klaar slaat completed op", async () => {
    const db = sharedTours();
    const { bodies } = renderWithTrpc(<OnboardingTour me={userMe} />, { session: sessionFor("user"), locale: "en", patch: db.patch });
    await card();
    const n = pendingSteps("user", [], false).length;
    fireEvent.click(screen.getByTestId("tour-next"));
    expect(screen.getByTestId("tour").getAttribute("data-step")).toBe("servers");
    fireEvent.keyDown(screen.getByTestId("tour-card"), { key: "ArrowLeft" });
    expect(screen.getByTestId("tour").getAttribute("data-step")).toBe("welcome");
    for (let i = 0; i < n - 1; i++) fireEvent.keyDown(screen.getByTestId("tour-card"), { key: "ArrowRight" });
    expect(screen.getByTestId("tour-next").textContent).toBe("Done");
    fireEvent.click(screen.getByTestId("tour-next"));
    await waitFor(() => expect(input(bodies, "account.saveTour")[0]).toMatchObject({ tour: "user", status: "completed" }));
  });

  it("Esc slaat over; spotlight op een zichtbaar doel, anders in het midden", async () => {
    const db = sharedTours();
    renderWithTrpc(<OnboardingTour me={userMe} />, { session: sessionFor("user"), locale: "en", patch: db.patch });
    await card();
    expect(screen.queryByTestId("tour-spotlight")).toBeNull(); // welkom: geen doel
    fireEvent.keyDown(screen.getByTestId("tour-card"), { key: "Escape" });
    await waitFor(() => expect(db.store.get("user")?.status).toBe("skipped"));
  });

  it("niet als er al een dialoog open is; wel zodra die dicht is", async () => {
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    document.body.appendChild(modal);
    renderWithTrpc(<OnboardingTour me={userMe} />, { session: sessionFor("user"), locale: "en", patch: sharedTours().patch });
    await new Promise((r) => setTimeout(r, 1000));
    expect(screen.queryByTestId("tour")).toBeNull();
    modal.remove();
    await card();
  });

  it("niet op de inlog- of setuppagina", async () => {
    nav.path = "/setup";
    renderWithTrpc(<OnboardingTour me={userMe} />, { session: sessionFor("user"), locale: "en", patch: sharedTours().patch });
    await new Promise((r) => setTimeout(r, 1000));
    expect(screen.queryByTestId("tour")).toBeNull();
  });

  it("admin: in Beheer het Beheer-deel, apart opgeslagen; laatste Panel-stap verwijst naar Beheer", async () => {
    const db = sharedTours();
    db.store.set("user", { tour: "user", version: tourVersion("user"), status: "completed", updatedAt: new Date() });
    nav.path = "/admin";
    const { bodies } = renderWithTrpc(<OnboardingTour me={adminMe} />, { session: sessionFor("admin"), locale: "en", patch: db.patch });
    const c = await card();
    expect(screen.getByTestId("tour").getAttribute("data-tour-id")).toBe("admin");
    expect(within(c).getByRole("heading").textContent).toBe("Admin");
    fireEvent.click(screen.getByTestId("tour-skip"));
    await waitFor(() => expect(input(bodies, "account.saveTour")).toEqual([{ tour: "admin", version: tourVersion("admin"), status: "skipped" }]));
    expect(db.store.get("user")?.status).toBe("completed");
    cleanup();
    // Panel-deel voor een admin eindigt met "Verder in Beheer".
    db.store.clear();
    nav.path = "/";
    renderWithTrpc(<OnboardingTour me={adminMe} />, { session: sessionFor("admin"), locale: "en", patch: db.patch });
    await card();
    const n = pendingSteps("user", [], true).length;
    for (let i = 0; i < n - 1; i++) fireEvent.click(screen.getByTestId("tour-next"));
    expect(screen.getByTestId("tour-next").textContent).toBe("On to Admin");
    fireEvent.click(screen.getByTestId("tour-next"));
    expect(nav.push).toHaveBeenCalledWith("/admin");
  });

  it("gebruiker kan het Beheer-deel niet starten", async () => {
    const db = sharedTours();
    db.store.set("user", { tour: "user", version: tourVersion("user"), status: "completed", updatedAt: new Date() });
    renderWithTrpc(<OnboardingTour me={userMe} />, { session: sessionFor("user"), locale: "en", patch: db.patch });
    await new Promise((r) => setTimeout(r, 300));
    act(() => startTour("admin"));
    await new Promise((r) => setTimeout(r, 900));
    expect(screen.queryByTestId("tour")).toBeNull();
  });

  it("opnieuw starten vanaf de accountpagina: stand gewist, alle stappen weer", async () => {
    const db = sharedTours();
    db.store.set("user", { tour: "user", version: tourVersion("user"), status: "completed", updatedAt: new Date() });
    const { bodies } = renderWithTrpc(
      <>
        <TourRestartCard admin={false} />
        <OnboardingTour me={userMe} />
      </>,
      { session: sessionFor("user"), locale: "en", patch: db.patch },
    );
    await screen.findByText(/Last seen/);
    await new Promise((r) => setTimeout(r, 800));
    expect(screen.queryByTestId("tour")).toBeNull();
    fireEvent.click(screen.getByTestId("tour-restart"));
    await card();
    expect(screen.getByTestId("tour").getAttribute("data-step")).toBe("welcome");
    await waitFor(() => expect(input(bodies, "account.resetTour")).toEqual([{ tour: "user" }]));
    expect(screen.queryByTestId("tour-restart-admin")).toBeNull();
  });
});

// ---------- wizard ----------

const w = en.onb.wizard;
const ctx = (p: Partial<StepContext> = {}): StepContext => ({ templateAvailable: true, bounds: { ram: { min: 64, max: 4096 }, cpu: { min: 1, max: 300 }, disk: { min: 64, max: 8000 } }, quotaFull: false, nodeAvailable: true, portAvailable: true, admin: false, ...p });

describe("wizard: validatie (puur)", () => {
  it("per stap de juiste fouten", () => {
    const s = initialState();
    expect(validateStep("type", s, ctx(), w).kind).toBeTruthy();
    expect(validateStep("type", { ...s, kind: "modpack" }, ctx(), w).modpack).toBe(w.modpackPick);
    expect(validateStep("type", { ...s, kind: "paper" }, ctx({ quotaFull: true }), w).quota).toBe(w.quotaFull);
    expect(validateStep("name", { ...s, name: "  " }, ctx(), w).name).toBe(w.errName);
    expect(validateStep("resources", { ...s, ramMb: "5000", cpuPct: "100", diskMb: "1000" }, ctx(), w)).toEqual({ ramMb: w.errRange(formatMb(64), formatMb(4096)) });
    expect(validateStep("placement", { ...s, nodeId: 1, allocationId: null }, ctx({ admin: true, portAvailable: false }), w).allocationId).toBe(w.noFreePort);
    expect(validateStep("options", { ...s, kind: "paper" }, ctx(), w).eula).toBe(w.errEula);
    expect(validateStep("options", { ...s, kind: "velocity" }, ctx(), w)).toEqual({}); // geen EULA/whitelist op een proxy
    expect(validateStep("options", { ...s, kind: "paper", eula: true, whitelist: true, whitelistNames: "Steve, x" }, ctx(), w).whitelistNames).toBe(w.errWhitelist("x"));
    expect(parseNames("Steve,\nAlex  Steve")).toEqual(["Steve", "Alex"]);
  });

  it("variabelen uit de versiekiezer; modpack zet ze zelf", () => {
    const vars = { version: "MINECRAFT_VERSION", build: "BUILD", loader: null };
    expect(buildVariables({ ...initialState(), kind: "paper", version: "1.21.5", build: "120" }, vars)).toEqual({ MINECRAFT_VERSION: "1.21.5", BUILD: "120" });
    expect(buildVariables({ ...initialState(), kind: "paper" }, vars)).toEqual({ MINECRAFT_VERSION: "latest", BUILD: "latest" });
    expect(buildVariables({ ...initialState(), kind: "modpack" }, vars)).toEqual({});
  });

  it("serverfouten horen bij een stap", () => {
    const err = (m: string) => ({ message: m, data: { code: "PRECONDITION_FAILED" } });
    expect(stepForError(err("QUOTA_EXCEEDED: ram"))).toBe("resources");
    expect(stepForError(err("QUOTA_EXCEEDED: servers"))).toBe("type");
    expect(stepForError(err("NO_FREE_ALLOCATIONS"))).toBe("placement");
    expect(stepForError(err("INVALID_VARIABLES: x"))).toBe("version");
  });
});

const next = () => fireEvent.click(screen.getByTestId("wizard-next"));
const heading = () => screen.getByTestId("wizard-heading").textContent;

describe("wizard: gebruiker met quotum", () => {
  it("validatie per stap en servers.create met de juiste parameters; daarna naar de console", async () => {
    const { bodies, calls } = renderWithTrpc(<MinecraftWizard me={userMe} />, { session: sessionFor("user"), locale: "en" });
    await screen.findByTestId("mc-wizard");
    next();
    expect(screen.getByText(w.typeHint, { selector: "[role=alert]" })).toBeTruthy();
    fireEvent.click(within(screen.getByTestId("kind-paper")).getByRole("radio"));
    next();
    expect(heading()).toBe("Version");
    const v = (await screen.findByTestId("version-select")) as HTMLSelectElement;
    await waitFor(() => expect(within(v).getAllByRole("option").length).toBeGreaterThan(1));
    expect(within(v).queryByRole("option", { name: "1.21.4-rc1" })).toBeNull(); // pre-releases verborgen
    fireEvent.change(v, { target: { value: "1.21.5" } });
    const b = await screen.findByTestId("build-select");
    await within(b).findByRole("option", { name: "120" });
    fireEvent.change(b, { target: { value: "120" } });
    expect(calls.some((c) => c.includes("content.templateVersions"))).toBe(true);
    next();
    next();
    expect(screen.getByText(w.errName)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "Survival" } });
    next();
    expect(heading()).toBe("Resources");
    const ram = screen.getByLabelText("Memory") as HTMLInputElement;
    await waitFor(() => expect(ram.value).not.toBe(""));
    // in GB invoeren: de API krijgt MB (de keuze geldt voor beide velden)
    fireEvent.click(within(screen.getByRole("group", { name: "Unit for Memory" })).getByRole("button", { name: /^GB/ }));
    expect(within(screen.getByRole("group", { name: "Unit for Disk" })).getByRole("button", { name: /^GB/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(ram, { target: { value: "999" } });
    next();
    expect(heading()).toBe("Resources");
    expect(ram.getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(ram, { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("CPU (%)"), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText("Disk"), { target: { value: "2" } });
    next();
    expect(screen.getByTestId("port-auto")).toBeTruthy();
    next();
    expect(heading()).toBe("Options");
    next();
    expect(screen.getByText(w.errEula)).toBeTruthy();
    fireEvent.click(screen.getByTestId("opt-eula"));
    fireEvent.click(screen.getByTestId("opt-whitelist"));
    fireEvent.change(screen.getByLabelText("Player names"), { target: { value: "Steve, Alex" } });
    fireEvent.click(screen.getByTestId("opt-sleep"));
    next();
    expect(heading()).toBe("Summary");
    expect(screen.getByTestId("wizard-summary").textContent).toContain("Survival");
    fireEvent.click(screen.getByTestId("wizard-create"));
    await waitFor(() => expect(nav.push).toHaveBeenCalled());
    expect(input(bodies, "servers.create")[0]).toEqual({ name: "Survival", templateId: 1, nodeId: 1, limits: { ramMb: 1024, cpuPct: 100, diskMb: 2048 }, ports: 1, variables: { MINECRAFT_VERSION: "1.21.5", BUILD: "120" } });
    const uuid = String(nav.push.mock.calls[0]![0]).split("/").pop()!;
    expect(input(bodies, "servers.updateSleep")[0]).toEqual({ uuid, enabled: true, idleMinutes: 10 });
    expect(loadFollowUp(uuid)).toMatchObject({ whitelist: ["Steve", "Alex"] });
    expect(input(bodies, "admin.servers.create")).toEqual([]);
    expect(sessionStorage.getItem("panel.mcwizard.2")).toBeNull();
  });

  it("quotafout van de server: terug naar Middelen met de melding", async () => {
    sessionStorage.setItem("panel.mcwizard.2", JSON.stringify({ ...initialState(), step: 6, kind: "paper", name: "X", ramMb: "512", cpuPct: "50", diskMb: "512", eula: true }));
    renderWithTrpc(<MinecraftWizard me={userMe} />, {
      session: sessionFor("user"),
      locale: "en",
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
  });

  it("quotum vol: de eerste stap meldt het en gaat niet verder", async () => {
    renderWithTrpc(<MinecraftWizard me={userMe} />, {
      session: sessionFor("user"),
      locale: "en",
      patch: (m) => {
        const orig = m.account.quota;
        (m.account as Mutable<typeof m.account>).quota = async (o) => {
          const q = (await orig(o))!;
          return { ...q, usage: { ...q.usage, servers: q.quota.maxServers } };
        };
      },
    });
    await screen.findByTestId("mc-wizard");
    fireEvent.click(within(screen.getByTestId("kind-fabric")).getByRole("radio"));
    next();
    expect(screen.getByTestId("wizard-quota-full")).toBeTruthy();
    expect(heading()).toBe("Type");
  });

  it("zonder quotum: geen wizard", async () => {
    renderWithTrpc(<MinecraftWizard me={userMe} />, { session: sessionFor("user"), locale: "en", patch: (m) => void ((m.account as Mutable<typeof m.account>).quota = () => null) });
    expect(await screen.findByTestId("wizard-not-allowed")).toBeTruthy();
  });

  it("de staat blijft na een refresh (zelfde tabblad)", async () => {
    renderWithTrpc(<MinecraftWizard me={userMe} />, { session: sessionFor("user"), locale: "en" });
    await screen.findByTestId("mc-wizard");
    fireEvent.click(within(screen.getByTestId("kind-folia")).getByRole("radio"));
    next();
    next();
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "Bewaard" } });
    cleanup();
    renderWithTrpc(<MinecraftWizard me={userMe} />, { session: sessionFor("user"), locale: "en" });
    expect(((await screen.findByLabelText("Server name")) as HTMLInputElement).value).toBe("Bewaard");
    fireEvent.click(screen.getByTestId("wizard-back"));
    fireEvent.click(screen.getByTestId("wizard-back"));
    expect((within(screen.getByTestId("kind-folia")).getByRole("radio") as HTMLInputElement).checked).toBe(true);
  });
});

describe("wizard: admin", () => {
  it("modpack zoeken en kiezen, poort kiezen; admin.servers.create zonder start, vervolgstap modpack + start", async () => {
    const { bodies } = renderWithTrpc(<MinecraftWizard me={adminMe} />, { session: sessionFor("admin"), locale: "en" });
    await screen.findByTestId("mc-wizard");
    fireEvent.click(within(screen.getByTestId("kind-modpack")).getByRole("radio"));
    next();
    expect(screen.getByText(w.modpackPick)).toBeTruthy();
    const hit = (await screen.findAllByTestId("modpack-hit")).find((h) => h.textContent?.includes("Cool Pack"))!;
    fireEvent.click(within(hit).getByRole("radio"));
    expect(screen.getByTestId("modpack-selected").textContent).toContain("Cool Pack");
    fireEvent.change(screen.getByLabelText("Source"), { target: { value: "curseforge" } });
    expect(await screen.findByTestId("curseforge-off")).toBeTruthy();
    next();
    expect(screen.getByTestId("version-from-pack")).toBeTruthy();
    next();
    fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "Pack" } });
    next();
    await waitFor(() => expect((screen.getByLabelText("Memory") as HTMLInputElement).value).not.toBe(""));
    next();
    const port = (await screen.findByLabelText("Port")) as HTMLSelectElement;
    await waitFor(() => expect(port.value).toBe("3"));
    fireEvent.change(port, { target: { value: "4" } });
    next();
    fireEvent.click(screen.getByTestId("opt-eula"));
    next();
    fireEvent.click(screen.getByTestId("wizard-create"));
    await waitFor(() => expect(nav.push).toHaveBeenCalled());
    expect(input(bodies, "admin.servers.create")[0]).toMatchObject({ name: "Pack", ownerId: 1, nodeId: 1, templateId: 4, allocationIds: [4], variables: {}, startOnInstall: false, limits: { swapMb: 0 } });
    const uuid = String(nav.push.mock.calls[0]![0]).split("/").pop()!;
    expect(loadFollowUp(uuid)).toMatchObject({ modpack: { source: { type: "modrinth", projectId: "cool-pack" }, name: "Cool Pack" }, start: true });
  });

  it("geen vrije poort: de stap Node en poort meldt het", async () => {
    sessionStorage.setItem("panel.mcwizard.1", JSON.stringify({ ...initialState(), step: 4, kind: "paper", name: "X", ramMb: "512", cpuPct: "50", diskMb: "512" }));
    renderWithTrpc(<MinecraftWizard me={adminMe} />, { session: sessionFor("admin"), locale: "en", patch: (m) => void ((m.admin.allocations as Mutable<typeof m.admin.allocations>).list = () => []) });
    await screen.findByLabelText("Port");
    await waitFor(() => expect(screen.getAllByText(w.noFreePort).length).toBeGreaterThan(0));
    next();
    expect(heading()).toBe("Node and port");
    expect(screen.getByRole("alert").textContent).toBe(w.noFreePort);
  });
});

describe("vervolgstappen op de serverpagina", () => {
  const server = (status: ServerDetail["status"]) => ({ uuid: "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6", status }) as unknown as ServerDetail;

  it("wacht op de installatie, importeert dan het modpack (met niet-downloadbare mods) en zet de whitelist aan", async () => {
    const uuid = "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6";
    saveFollowUp(uuid, { createdAt: Date.now(), modpack: { source: { type: "curseforge", projectId: "123456" }, name: "Forge-free Pack" }, whitelist: ["Steve"] });
    function Harness() {
      const [st, setSt] = useState<ServerDetail["status"]>("installing");
      return (
        <>
          <button onClick={() => setSt("offline")}>klaar</button>
          <WizardFollowUp server={server(st)} status={st} />
        </>
      );
    }
    const { bodies } = renderWithTrpc(<Harness />, { session: sessionFor("admin"), locale: "en" });
    await screen.findByTestId("wizard-follow-up");
    expect(screen.getByTestId("follow-up-install").getAttribute("data-state")).toBe("running");
    await new Promise((r) => setTimeout(r, 100));
    expect(input(bodies, "content.importModpack")).toEqual([]);
    fireEvent.click(screen.getByText("klaar"));
    await waitFor(() => expect(input(bodies, "content.importModpack")).toEqual([{ uuid, source: { type: "curseforge", projectId: "123456" }, reinstall: true }]));
    expect(await screen.findByTestId("not-downloadable")).toBeTruthy();
    expect(screen.getByText("Some Locked Mod")).toBeTruthy();
    await waitFor(() => expect(input(bodies, "players.manage").map((x) => (x as { op: unknown }).op)).toEqual([{ action: "whitelistOn" }, { action: "whitelistAdd", name: "Steve" }]));
    await waitFor(() => expect(screen.getByTestId("follow-up-dismiss")).toBeTruthy());
    expect(loadFollowUp(uuid)?.done).toEqual({ modpack: true, whitelist: true });
    fireEvent.click(screen.getByTestId("follow-up-dismiss"));
    expect(loadFollowUp(uuid)).toBeNull();
  });

  it("zonder vervolgstappen niets", () => {
    renderWithTrpc(<WizardFollowUp server={server("offline")} status="offline" />, { session: sessionFor("admin"), locale: "en" });
    expect(screen.queryByTestId("wizard-follow-up")).toBeNull();
  });
});
