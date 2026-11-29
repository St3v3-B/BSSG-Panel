// @vitest-environment jsdom
/** Quarantaine, message trace en mailstatistieken (admin en klant) tegen de mock. */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MailStatsCard } from "@/app/_components/mail-quarantine/mail-stats";
import { AllowlistCard, QuarantineList, QuarantineSettingsCard } from "@/app/_components/mail-quarantine/quarantine";
import { MessageTrace } from "@/app/_components/mail-quarantine/trace";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/mail", useParams: () => ({}) }));

beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
});
afterEach(cleanup);

const admin = { session: sessionFor("admin"), locale: "nl" as const };
const user = { session: sessionFor("user"), locale: "nl" as const };
const asUser = (ui: React.ReactElement, o: Parameters<typeof renderWithTrpc>[1] = user) => renderWithTrpc(<MailScopeProvider scope="user">{ui}</MailScopeProvider>, o);
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const paths = (calls: string[]) => calls.flatMap((c) => c.split(","));

/** Legt de invoer van queries vast (die gaan als GET en staan niet in `bodies`). */
function spy(seen: Array<{ path: string; input: unknown }>, ...names: string[]) {
  return (mock: Record<string, unknown>) => {
    for (const name of names) {
      const parts = name.split(".");
      let o = mock as Record<string, unknown>;
      for (const k of parts.slice(0, -1)) o = o[k] as Record<string, unknown>;
      const key = parts.at(-1)!;
      const fn = o[key] as (a: { input: unknown }) => unknown;
      o[key] = (a: { input: unknown }) => (seen.push({ path: name, input: a.input }), fn(a));
    }
  };
}

describe("quarantaine (admin)", () => {
  it("lijst, veilige voorvertoning als tekst en vrijgeven met afzender toestaan", async () => {
    const { bodies } = renderWithTrpc(<QuarantineList />, admin);
    const rows = await screen.findAllByTestId("q-row");
    expect(rows.length).toBeGreaterThan(5);
    expect(screen.getByText(/Bewaard: 14 dagen/)).toBeTruthy();
    fireEvent.click(within(rows[0]!).getByTestId("q-open"));
    const dlg = await screen.findByTestId("q-preview");
    const text = await within(dlg).findByTestId("q-preview-text");
    expect(text.tagName).toBe("PRE");
    // Wat in het bericht als HTML/script staat, is hier gewone tekst.
    expect(text.textContent).toContain("<script>alert(1)</script>");
    expect(dlg.querySelector("script, img, iframe")).toBeNull();
    expect(within(dlg).getByText(/geen HTML, geen afbeelding en geen externe inhoud/)).toBeTruthy();
    fireEvent.click(within(dlg).getByRole("button", { name: /Vrijgeven/ }));
    fireEvent.click(await screen.findByTestId("q-allow"));
    fireEvent.click(screen.getByTestId("confirm-action"));
    await screen.findByText("Vrijgegeven: het bericht wordt afgeleverd.");
    await waitFor(() => expect(inputs(bodies, "mail.quarantine.release")).toEqual([{ id: 1, allowSender: true }]));
  });

  it("filters gaan mee in de aanvraag; virusmelding bij vrijgeven", async () => {
    const seen: Array<{ path: string; input: unknown }> = [];
    renderWithTrpc(<QuarantineList />, { ...admin, patch: spy(seen, "mail.quarantine.list") as never });
    await screen.findAllByTestId("q-row");
    fireEvent.change(screen.getByTestId("q-reason"), { target: { value: "virus" } });
    await waitFor(() => expect(inputs(seen, "mail.quarantine.list").some((i) => (i as { reason?: string }).reason === "virus")).toBe(true));
    await waitFor(() => expect(screen.getAllByTestId("q-row").length).toBeLessThan(5));
    fireEvent.click(screen.getAllByTestId("q-release")[0]!);
    expect(await screen.findByText(/vond een virus/)).toBeTruthy();
    expect(screen.queryByTestId("q-allow")).toBeNull();
  });

  it("bewaartermijn opslaan en toegestane afzender toevoegen", async () => {
    const { bodies } = renderWithTrpc(
      <>
        <QuarantineSettingsCard />
        <AllowlistCard />
      </>,
      admin,
    );
    const days = (await screen.findByLabelText("Bewaartermijn (dagen)")) as HTMLInputElement;
    await waitFor(() => expect(days.value).toBe("14"));
    fireEvent.change(days, { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Opslaan" }));
    await waitFor(() => expect(inputs(bodies, "mail.quarantine.updateSettings")).toEqual([{ retentionDays: 30, maxSizeMb: 1024 }]));
    await screen.findByTestId("al-list");
    fireEvent.change(screen.getByTestId("al-sender"), { target: { value: "geen adres" } });
    fireEvent.click(screen.getByTestId("al-add"));
    expect(await screen.findByText(/Vul een adres in/)).toBeTruthy();
    fireEvent.change(screen.getByTestId("al-sender"), { target: { value: "Info@Leverancier.invalid" } });
    fireEvent.click(screen.getByTestId("al-add"));
    await waitFor(() => expect(inputs(bodies, "mail.allowlist.add")).toEqual([{ domainId: 1, sender: "info@leverancier.invalid" }]));
  });
});

describe("quarantaine (klant)", () => {
  it("alleen eigen berichten; gedeeld bericht zonder vrijgeefknop; alleen myMail-API", async () => {
    const { calls } = asUser(<QuarantineList />);
    const rows = await screen.findAllByTestId("q-row");
    for (const r of rows) expect(r.textContent).toMatch(/blokgenoot\.test|bakkerij\.test/);
    const shared = rows.find((r) => r.textContent?.includes("Ook voor andere domeinen"))!;
    expect(within(shared).queryByTestId("q-release")).toBeNull();
    expect(within(rows.find((r) => r !== shared)!).getByTestId("q-release")).toBeTruthy();
    expect(paths(calls).some((p) => p.startsWith("mail."))).toBe(false);
    expect(screen.queryByText(/Bewaard:/)).toBeNull(); // geen instellingen voor klanten
  });
});

describe("message trace", () => {
  it("zoeken stuurt de filters mee; detail toont de route met queue-id", async () => {
    const seen: Array<{ path: string; input: unknown }> = [];
    renderWithTrpc(<MessageTrace />, { ...admin, patch: spy(seen, "mail.trace.search") as never });
    await screen.findAllByTestId("t-row");
    fireEvent.change(screen.getByTestId("t-recipient"), { target: { value: "panel.test" } });
    fireEvent.change(screen.getByTestId("t-status"), { target: { value: "bounced" } });
    fireEvent.click(screen.getByTestId("t-search"));
    await waitFor(() => expect(inputs(seen, "mail.trace.search").some((i) => (i as { status?: string }).status === "bounced")).toBe(true));
    const last = inputs(seen, "mail.trace.search").at(-1) as Record<string, unknown>;
    expect(last).toMatchObject({ recipient: "panel.test", status: "bounced", page: 1, pageSize: 25 });
    await waitFor(() => expect(screen.getAllByTestId("t-row").every((r) => r.textContent?.includes("Teruggestuurd"))).toBe(true));
    fireEvent.click(screen.getAllByTestId("t-row")[0]!);
    const route = await screen.findByTestId("t-route");
    expect(route.textContent).toContain("Teruggestuurd");
    expect(route.textContent).toMatch(/4X[0-9A-F]+z\d+T/);
  });

  it("klant: alleen myMail", async () => {
    const { calls } = asUser(<MessageTrace />);
    await screen.findAllByTestId("t-row");
    expect(paths(calls).includes("myMail.trace.search")).toBe(true);
    expect(paths(calls).some((p) => p.startsWith("mail."))).toBe(false);
  });
});

describe("statistieken", () => {
  it("vijf reeksen met totalen, tabel en wisselen van periode (NL en EN)", async () => {
    const seen: Array<{ path: string; input: unknown }> = [];
    renderWithTrpc(<MailStatsCard showDomainPicker />, { ...admin, patch: spy(seen, "mail.stats") as never });
    const totals = await screen.findByTestId("mail-stats-totals");
    for (const label of ["Afgeleverd", "Spam", "Quarantaine", "Geweigerd", "Teruggestuurd"]) expect(totals.textContent).toContain(label);
    expect(screen.getByTestId("usage-chart").getAttribute("aria-label")).toMatch(/^Mailverkeer over 24 uur: Afgeleverd \d+/);
    expect(screen.getByTestId("mail-stats-table").querySelectorAll("tbody tr")).toHaveLength(24);
    fireEvent.click(screen.getByRole("button", { name: "30 dagen" }));
    await waitFor(() => expect(screen.getByTestId("mail-stats-table").querySelectorAll("tbody tr")).toHaveLength(30));
    fireEvent.change(await screen.findByTestId("mail-stats-domain"), { target: { value: "4" } });
    await waitFor(() => expect(inputs(seen, "mail.stats").some((i) => (i as { domainId?: number }).domainId === 4)).toBe(true));
    cleanup();
    renderWithTrpc(<MailStatsCard />, { ...admin, locale: "en" });
    expect((await screen.findByTestId("mail-stats-totals")).textContent).toContain("Bounced");
    expect(screen.getByRole("button", { name: "7 days" })).toBeTruthy();
  });

  it("klant per domein", async () => {
    const seen: Array<{ path: string; input: unknown }> = [];
    asUser(<MailStatsCard domainId={4} />, { ...user, patch: spy(seen, "myMail.stats") as never });
    await screen.findByTestId("mail-stats-totals");
    expect(inputs(seen, "myMail.stats")).toEqual([{ range: "24h", domainId: 4 }]);
  });
});
