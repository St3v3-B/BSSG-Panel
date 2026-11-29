// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AdminDmarcView, DmarcDashboard } from "@/app/_components/mail/dmarc";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { DICTS } from "@/app/_lib/i18n";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/admin/mail/dmarc", useParams: () => ({}) }));
beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});
afterEach(cleanup);

const admin = { session: sessionFor("admin"), locale: "nl" as const };
const userEn = { session: sessionFor("user"), locale: "en" as const };

describe("DMARC-dashboard", () => {
  it("admin, per domein: KPI's, advies met IP's, grafiek met tekstalternatief, bronnen, rapporten en detail", async () => {
    const r = renderWithTrpc(<DmarcDashboard domainId={1} />, admin);
    const kpis = await screen.findByTestId("dmarc-kpis");
    expect(within(kpis).getByText("DMARC geslaagd")).toBeTruthy();
    const fix = await screen.findByTestId("dmarc-advice-fix_sources");
    expect(within(fix).getByText("192.0.2.66")).toBeTruthy();
    expect(screen.getByText("rua=mailto:dmarc-reports@mail.panel.test", { exact: false })).toBeTruthy();
    const chart = screen.getByTestId("dmarc-chart");
    expect(within(chart).getByRole("img").getAttribute("aria-label")).toMatch(/^Staafdiagram: .* in de laatste 30 dagen\.$/);
    fireEvent.click(within(chart).getByRole("button", { name: "Als tabel tonen" }));
    expect(within(chart).getAllByRole("row").length).toBeGreaterThan(5);
    expect(within(screen.getByTestId("dmarc-sources")).getByText("203.0.113.10")).toBeTruthy();
    // Periode wisselen vraagt een nieuw overzicht.
    fireEvent.click(screen.getByTestId("dmarc-days-90"));
    expect(screen.getByTestId("dmarc-days-90").getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(r.calls.flatMap((c) => c.split(",")).filter((c) => c === "mail.dmarc.overview").length).toBeGreaterThanOrEqual(2));
    // Detail van een rapport.
    const open = await screen.findAllByTestId("dmarc-report-open");
    fireEvent.click(open[0]!);
    const det = await screen.findByTestId("dmarc-report-detail");
    expect(within(det).getAllByText("aligned").length).toBeGreaterThan(0);
  });

  it("admin-pagina: alle domeinen, nu ophalen en autorisatierecords", async () => {
    renderWithTrpc(<AdminDmarcView />, admin);
    expect(await screen.findByTestId("dmarc-kpis")).toBeTruthy();
    expect(screen.queryByTestId("dmarc-advice")).toBeNull();
    fireEvent.click(screen.getByTestId("dmarc-fetch"));
    expect(await screen.findByText("0 nieuw, 1 dubbel, 1 voor onbekende domeinen, 0 zonder geldig rapport.")).toBeTruthy();
    const auth = await screen.findByTestId("dmarc-authorizations");
    expect(within(auth).getByText("blokgenoot.test._report._dmarc.mail.panel.test")).toBeTruthy();
    expect(within(auth).getAllByText("Niet nodig").length).toBeGreaterThan(0);
    fireEvent.change(screen.getByTestId("dmarc-domain"), { target: { value: "1" } });
    expect(await screen.findByTestId("dmarc-advice")).toBeTruthy();
  });

  it("klant (Engels): eigen domein via myMail.dmarc", async () => {
    const r = renderWithTrpc(
      <MailScopeProvider scope="user">
        <DmarcDashboard domainId={4} />
      </MailScopeProvider>,
      userEn,
    );
    expect(await screen.findByText("DMARC pass")).toBeTruthy();
    expect(await screen.findByTestId("dmarc-advice")).toBeTruthy();
    expect(r.calls.some((c) => c.startsWith("myMail.dmarc.overview"))).toBe(true);
    expect(r.calls.some((c) => c.startsWith("mail.dmarc"))).toBe(false);
  });
});

describe("DMARC-teksten", () => {
  it("NL en EN hebben dezelfde sleutels", () => {
    const keys = (o: object, p = ""): string[] => Object.entries(o).flatMap(([k, v]) => (v && typeof v === "object" ? keys(v, `${p}${k}.`) : [`${p}${k}`]));
    expect(keys(DICTS.nl.dmarc).sort()).toEqual(keys(DICTS.en.dmarc).sort());
  });
});
