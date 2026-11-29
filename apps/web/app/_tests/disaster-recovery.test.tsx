// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DisasterRecoveryAdmin } from "@/app/_components/disaster-recovery/disaster-recovery";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/admin/disaster-recovery", useParams: () => ({}) }));

const writeText = vi.fn(async () => {});
beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(cleanup);

const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("Beheer > Disaster recovery", () => {
  it("toont uitleg, de sleutel, het schema en de backups met herstelcommando (NL)", async () => {
    renderWithTrpc(<DisasterRecoveryAdmin />, { session: sessionFor("admin"), locale: "nl" });
    const key = await screen.findByTestId("dr-key");
    expect(key.textContent).toContain("1008e98efa91151c");
    expect(key.textContent).toContain("Zonder de sleutel is een panelbackup niet terug te zetten");
    expect(screen.getByTestId("disaster-recovery").textContent).toContain("Niet erin: de bestanden van gameservers en websites");
    const list = screen.getByTestId("dr-list");
    const row = await within(list).findByTestId("dr-backup-3");
    expect(row.textContent).toContain("Voltooid");
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
    expect(within(row).getByTestId("dr-restore-command").textContent).toMatch(/get\.sh \| sudo .* --restore 'sftp:\/\/.*' --sha256 [0-9a-f]{64} --md5 [0-9a-f]{32}/);
    expect(within(row).getByTestId("dr-md5").textContent).toContain("9e107d9d372bb6826bd81d3542a419d6");
    expect(within(row).getByRole("button", { name: "MD5 kopiëren" })).toBeTruthy();
    expect(within(row).getByText("postgres.sql")).toBeTruthy();
  });

  it("nieuwe sleutel: eerst bevestigen, dan één keer tonen; sluiten pas na 'bewaard'", async () => {
    const r = renderWithTrpc(<DisasterRecoveryAdmin />, { session: sessionFor("admin"), locale: "en" });
    const key = await screen.findByTestId("dr-key");
    fireEvent.click(within(key).getByRole("button", { name: "Make a new key" }));
    expect(within(key).getByText(/can still only be opened with the old key/)).toBeTruthy();
    fireEvent.click(within(key).getAllByRole("button", { name: "Make a new key" })[0]!);
    await waitFor(() => expect(inputs(r.bodies, "admin.panelBackups.generateKey")).toEqual([{ replace: true }]));
    const value = await screen.findByTestId("dr-key-value");
    expect(value.textContent).toMatch(/^AGE-SECRET-KEY-1/);
    const close = screen.getAllByRole("button", { name: "Close" }).find((b) => b.className.includes("w-full"))!;
    expect((close as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("I have stored the key outside this machine"));
    expect((close as HTMLButtonElement).disabled).toBe(false);
  });

  it("schema opslaan en nu een panelbackup maken", async () => {
    const r = renderWithTrpc(<DisasterRecoveryAdmin />, { session: sessionFor("admin"), locale: "nl" });
    const sched = await screen.findByTestId("dr-schedule");
    fireEvent.change(within(sched).getByLabelText("Bewaren (aantal panelbackups)"), { target: { value: "14" } });
    fireEvent.click(within(sched).getByRole("button", { name: "Opslaan" }));
    await waitFor(() => expect(inputs(r.bodies, "admin.panelBackups.updateSettings")[0]).toMatchObject({ enabled: true, keep: 14, cron: "30 3 * * *" }));
    const list = screen.getByTestId("dr-list");
    const now = await within(list).findByRole("button", { name: "Nu een panelbackup maken" });
    await waitFor(() => expect((now as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(now);
    await waitFor(() => expect(inputs(r.bodies, "admin.panelBackups.create")).toHaveLength(1));
    expect(await within(list).findByText("Bezig")).toBeTruthy();
  });
});
