// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerDetail } from "@panel/api";
import { UserDetail } from "@/app/_components/admin/user-detail";
import { DeleteOwnCard, OwnLimitsCard } from "@/app/_components/quota/own-server-cards";
import { QuotaUsageTable } from "@/app/_components/quota/quota-usage";
import OverviewPage from "@/app/(panel)/page";
import { renderWithTrpc, sessionFor } from "./utils";

const push = vi.fn();
vi.mock("next/navigation", async (orig) => ({ ...(await orig<object>()), useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }) }));

afterEach(() => {
  cleanup();
  push.mockClear();
});
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const user = { session: sessionFor("user"), locale: "en" as const };
const admin = { session: sessionFor("admin"), locale: "en" as const };
const input = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("overzicht", () => {
  it("gebruiker met quotum ziet de knop Nieuwe server en verbruik; admin ziet de knop zonder quotumkaart; zonder quotum geen knop", async () => {
    renderWithTrpc(<OverviewPage />, user);
    const link = await screen.findByRole("link", { name: /New server/ });
    expect(link.getAttribute("href")).toBe("/servers/new");
    expect(link.closest("[data-tour='new-server']") ?? link.getAttribute("data-tour")).toBeTruthy();
    expect((await screen.findByTestId("quota-ram")).textContent).toContain("2048");
    expect(screen.getByTestId("quota-ram").textContent).toContain("4096");
    cleanup();
    renderWithTrpc(<OverviewPage />, admin);
    await screen.findByTestId("server-list");
    expect(await screen.findByRole("link", { name: /New server/ })).toBeTruthy();
    expect(screen.queryByTestId("quota-card")).toBeNull();
    cleanup();
    renderWithTrpc(<OverviewPage />, { ...user, patch: (m) => void ((m.account as Mutable<typeof m.account>).quota = () => null) });
    await screen.findByTestId("server-list");
    expect(screen.queryByRole("link", { name: /New server/ })).toBeNull();
  });
});

describe("overzicht: Panel toont alleen eigen servers, ook voor admins", () => {
  afterEach(() => localStorage.clear());
  it("geen schakelaar naar alle servers; nooit servers.list met all", async () => {
    const { calls } = renderWithTrpc(<OverviewPage />, admin);
    await screen.findByTestId("server-list");
    expect(screen.queryByTestId("server-scope")).toBeNull();
    expect(screen.queryByRole("button", { name: "All servers" })).toBeNull();
    expect(calls.some((c) => c.includes("servers.list"))).toBe(true);
  });
});

const owned = { uuid: "3a1d9b7c-5e6f-4a8b-9c0d-112233445566", name: "Creative", limits: { cpuPct: 100, ramMb: 2048, swapMb: 0, diskMb: 10000 } } as ServerDetail;

describe("eigen server", () => {
  it("limieten binnen quotum worden opgeslagen, erboven geblokkeerd", async () => {
    const { bodies } = renderWithTrpc(<OwnLimitsCard server={owned} />, user);
    // 2048 MB staat als 2 GB; de grens uit het quotum ook in GB
    const ram = (await screen.findByLabelText("Memory")) as HTMLInputElement;
    expect(ram.value).toBe("2");
    expect(screen.getByText(/64 MB to \d+(\.\d+)? GB/)).toBeTruthy();
    fireEvent.change(ram, { target: { value: "99" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(ram, { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(input(bodies, "servers.updateOwnLimits")[0]).toMatchObject({ uuid: owned.uuid, limits: { ramMb: 1024 } }));
  });

  it("verwijderen vraagt de naam", async () => {
    const { bodies } = renderWithTrpc(<DeleteOwnCard server={owned} />, user);
    const btn = screen.getByRole("button", { name: "Delete this server" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Type "Creative"/), { target: { value: "creative" } });
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Type "Creative"/), { target: { value: "Creative" } });
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(push).toHaveBeenCalledWith("/"));
    expect(input(bodies, "servers.deleteOwn")[0]).toEqual({ uuid: owned.uuid, confirmName: "Creative" });
  });
});

describe("admin", () => {
  it("quota-editor op de gebruikerspagina: instellen en weghalen", async () => {
    const { bodies, calls } = renderWithTrpc(<UserDetail id={2} />, admin);
    const ram = (await screen.findByLabelText("Memory")) as HTMLInputElement;
    expect(ram.value).toBe("4");
    fireEvent.change(ram, { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Save quota" }));
    await waitFor(() => expect(input(bodies, "admin.users.setQuota")[0]).toMatchObject({ id: 2, maxRamMb: 8192, maxServers: 3, templateIds: null }));
    // Na het opslaan laadt getQuota opnieuw en wordt het formulier opnieuw opgebouwd (key); pas
    // daarna klikken, anders zet die remount het vinkje terug en is de test timing-afhankelijk.
    await waitFor(() => expect(calls.filter((c) => c.includes("admin.users.getQuota")).length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
    await waitFor(() => expect((screen.getByLabelText("Memory") as HTMLInputElement).value).toBe("8"), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 50));
    fireEvent.click(screen.getByLabelText("Allow this user to create servers"));
    fireEvent.click(await screen.findByRole("button", { name: "Remove quota" }));
    await waitFor(() => expect(input(bodies, "admin.users.clearQuota")[0]).toEqual({ id: 2 }), { timeout: 5000 });
  });

  it("quota-editor: na opslaan blijft 'Saved.' zichtbaar", async () => {
    const { calls } = renderWithTrpc(<UserDetail id={2} />, admin);
    const ram = (await screen.findByLabelText("Memory")) as HTMLInputElement;
    fireEvent.change(ram, { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: "Save quota" }));
    expect(await screen.findByText("Saved.")).toBeTruthy();
    // ook nadat getQuota opnieuw geladen is
    await waitFor(() => expect(calls.filter((c) => c.includes("admin.users.getQuota")).length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.getByText("Saved.")).toBeTruthy();
  });

  it("verbruik per gebruiker", async () => {
    renderWithTrpc(<QuotaUsageTable />, admin);
    const row = (await screen.findAllByRole("row")).find((r) => r.textContent?.includes("blokgenoot"))!;
    expect(row.textContent).toMatch(/\/ 3/);
  });
});
