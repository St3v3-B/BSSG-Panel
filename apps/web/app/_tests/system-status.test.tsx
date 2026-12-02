// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ChecklistBanner, SystemStatusView, fill } from "@/app/_components/admin/system-status";
import { DICTS } from "@/app/_lib/i18n";
import { renderWithTrpc, sessionFor } from "./utils";

let path = "/admin";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => path, useParams: () => ({}), useSearchParams: () => new URLSearchParams() }));

beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});
afterEach(cleanup);

describe("i18n", () => {
  it("NL en EN hebben dezelfde sleutels voor sysStatus", () => {
    const keys = (o: unknown, p = ""): string[] => (o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => keys(v, `${p}.${k}`)) : [p]);
    expect(keys(DICTS.nl.sysStatus).sort()).toEqual(keys(DICTS.en.sysStatus).sort());
  });
  it("fill vervangt parameters", () => {
    expect(fill("Node {name} ({x})", { name: "n1" })).toBe("Node n1");
  });
});

describe("Beheer > Systeemstatus", () => {
  it("rood bovenaan, filters, commando's om te kopiëren en 'Los dit op'", async () => {
    const r = renderWithTrpc(<SystemStatusView />, { session: sessionFor("admin"), locale: "nl" });
    await screen.findByTestId("system-status");
    const rows = screen.getAllByTestId(/^result-/);
    expect(rows[0]!.getAttribute("data-status")).toBe("fail");
    expect(screen.getByTestId("system-status-summary").textContent).toMatch(/fout/);

    // SSH: nooit een fix-knop, wel commando's.
    const ssh = screen.getAllByTestId(/^result-host\.ssh_password_auth\|node:/)[0]!;
    expect(within(ssh).queryByTestId("fix")).toBeNull();
    expect(within(ssh).getByTestId("commands").textContent).toContain("PasswordAuthentication no");
    expect(within(ssh).getByText("SSH-wachtwoordlogin")).toBeTruthy();

    // Tijd op de tweede node: veilige actie.
    const time = screen.getAllByTestId(/^result-host\.time_sync\|node:/).find((el) => el.getAttribute("data-status") === "fail")!;
    fireEvent.click(within(time).getByTestId("fix"));
    await waitFor(() => expect(r.calls.some((c) => c.includes("admin.systemStatus.fix"))).toBe(true));

    // Filter: alleen DNS.
    fireEvent.change(screen.getByTestId("filter-category"), { target: { value: "dns" } });
    await waitFor(() => expect(screen.getAllByTestId(/^result-/).every((el) => el.getAttribute("data-testid")!.includes("dns."))).toBe(true));

    fireEvent.click(screen.getByTestId("system-status-run"));
    await waitFor(() => expect(r.calls.some((c) => c.includes("admin.systemStatus.run"))).toBe(true));
  });

  it("banner naar de checklist, verbergen", async () => {
    path = "/admin";
    const r = renderWithTrpc(<ChecklistBanner />, { session: sessionFor("admin"), locale: "en" });
    const b = await screen.findByTestId("checklist-banner");
    expect(within(b).getByRole("link", { name: "Open the checklist" }).getAttribute("href")).toBe("/admin/system-status");
    fireEvent.click(within(b).getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(r.calls.some((c) => c.includes("admin.systemStatus.dismissChecklist"))).toBe(true));
  });
});
