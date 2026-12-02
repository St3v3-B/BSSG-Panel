// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NodeUpdatesCard } from "@/app/_components/node-updates";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/", useParams: () => ({}) }));
beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
});
afterEach(cleanup);

const en = { session: sessionFor("admin"), locale: "en" as const };
const nl = { session: sessionFor("admin"), locale: "nl" as const };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("Beheer › Updates › Nodes", () => {
  it("toont versies, laatste run, handmatig commando voor oude daemons", async () => {
    renderWithTrpc(<NodeUpdatesCard />, en);
    expect(await screen.findByText(/target version 0\.9\.8/)).toBeTruthy();
    const list = screen.getByTestId("node-update-list");
    expect(within(list).getByText("Updated with the panel")).toBeTruthy();
    expect(within(list).getAllByText("Rolled back").length).toBeGreaterThan(0);
    expect(within(list).getAllByText("the new daemon did not come online within 180 s").length).toBeGreaterThan(0);
    expect(within(screen.getByTestId("manual-command")).getByText(/--update 0\.9\.8/)).toBeTruthy();
    expect(within(screen.getByTestId("manual-command")).getByText(/um650/)).toBeTruthy();
  });

  it("Update node en Alle nodes bijwerken", async () => {
    const { bodies } = renderWithTrpc(<NodeUpdatesCard />, nl);
    const btn = await screen.findByRole("button", { name: /Update node/ });
    fireEvent.click(btn);
    await waitFor(() => expect(inputs(bodies, "admin.updates.updateNode")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: /Alle nodes bijwerken/ }));
    await waitFor(() => expect(inputs(bodies, "admin.updates.updateAllNodes")).toHaveLength(1));
    expect(await screen.findByText(/Update gestart op/)).toBeTruthy();
  });

  it("automatisch mee-updaten en onderhoudsvenster opslaan", async () => {
    const { bodies } = renderWithTrpc(<NodeUpdatesCard />, en);
    const box = (await screen.findByLabelText("Update nodes automatically after a panel update")) as HTMLInputElement;
    await waitFor(() => expect(box.checked).toBe(true));
    fireEvent.change(screen.getByLabelText("Maintenance window (Europe/Amsterdam) from"), { target: { value: "02:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(inputs(bodies, "admin.updates.setNodeSettings")[0]).toEqual({ auto: true, window: { start: "02:30", end: "05:00" } }));
    fireEvent.click(screen.getByLabelText("Any time"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(inputs(bodies, "admin.updates.setNodeSettings")[1]).toEqual({ auto: true, window: null }));
  });
});
