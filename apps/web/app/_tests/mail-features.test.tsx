// @vitest-environment jsdom
/**
 * UI van de mailuitbreidingen tegen de mock: MTA-STS-kaart en -records, lijsten, gedeelde mailboxen, importeren,
 * backups met herstel, TLS-rapporten (admin en klant), backupschema's en de DAV-kaart, en agenda/contacten in de webmail.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildWebmailRouter } from "@panel/api/webmail";
import { createWebmailMock, mockWebmailSession } from "@panel/api/mock/webmail";
import { MailDomainDetailView } from "@/app/_components/mail/domain-detail";
import { DavCard, MailBackupPolicies, TlsRptPanel } from "@/app/_components/mail/features";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { CalendarTab } from "@/app/_components/webmail/calendar";
import { makeWebmailQueryClient, WebmailTRPCProvider, wm } from "@/app/_components/webmail/trpc";
import { LocaleProvider } from "@/app/_lib/i18n";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/admin/mail", useParams: () => ({}) }));
beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

const nl = { session: sessionFor("admin"), locale: "nl" as const };
const en = { session: sessionFor("admin"), locale: "en" as const };
const user = { session: sessionFor("user"), locale: "nl" as const };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const openTab = async (name: RegExp) => fireEvent.click(await screen.findByRole("tab", { name }));

describe("maildomein: MTA-STS", () => {
  it("modus kiezen, records in een eigen sectie (NL)", async () => {
    window.history.replaceState(null, "", "/#dns");
    const { bodies } = renderWithTrpc(<MailDomainDetailView id={1} />, nl);
    const card = await screen.findByTestId("mta-sts-card");
    expect(within(card).getByTestId("mta-sts-testing").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(card).getByTestId("mta-sts-enforce"));
    await waitFor(() => expect(inputs(bodies, "mail.domains.setMtaSts")).toEqual([{ id: 1, mode: "enforce" }]));
    expect(await screen.findByText(/het id is veranderd/)).toBeTruthy();
    const sec = await screen.findByTestId("dns-mta-sts");
    expect(within(sec).getByText("MTA-STS en TLS-rapporten")).toBeTruthy();
    expect(within(sec).getByTestId("dns-record-tlsrpt")).toBeTruthy();
    expect(within(sec).getByText(/Waar andere servers TLS-rapporten heen sturen/)).toBeTruthy();
  });

  it("Engelse teksten", async () => {
    window.history.replaceState(null, "", "/#dns");
    renderWithTrpc(<MailDomainDetailView id={1} />, en);
    const card = await screen.findByTestId("mta-sts-card");
    expect(within(card).getByText("Enforce")).toBeTruthy();
    expect(await screen.findByText("MTA-STS and TLS reports")).toBeTruthy();
  });
});

describe("maildomein: lijsten", () => {
  it("lijst met alleen-leden-badge; nieuwe lijst aanmaken", async () => {
    const { bodies } = renderWithTrpc(<MailDomainDetailView id={1} />, nl);
    await openTab(/Lijsten/);
    const rows = await screen.findAllByTestId("list-row");
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("team@panel.test"), expect.stringContaining("nieuwsbrief@panel.test")]);
    expect(within(rows[0]!).getByText("Alleen leden")).toBeTruthy();
    fireEvent.click(screen.getByTestId("list-add"));
    const dlg = await screen.findByTestId("list-dialog");
    fireEvent.change(within(dlg).getByLabelText("Adres"), { target: { value: "bestuur" } });
    const chips = within(dlg).getByLabelText("Leden");
    fireEvent.change(chips, { target: { value: "anna@panel.test" } });
    fireEvent.keyDown(chips, { key: "Enter" });
    fireEvent.click(within(dlg).getByRole("button", { name: "Aanmaken" }));
    await waitFor(() => expect(inputs(bodies, "mail.lists.create")).toEqual([{ domainId: 1, localPart: "bestuur", name: "", members: ["anna@panel.test"], membersOnly: false, active: true }]));
    await waitFor(() => expect(screen.getAllByTestId("list-row")).toHaveLength(3));
  });
});

describe("maildomein: gedeelde mailbox en import", () => {
  it("badge met leden, ledendialoog opslaan; mail importeren vanuit het menu", async () => {
    const { bodies } = renderWithTrpc(<MailDomainDetailView id={1} />, nl);
    const shared = await screen.findByTestId("mailbox-shared");
    expect(shared.textContent).toContain("Gedeeld · 2 leden");
    const row = shared.closest("li")!;
    fireEvent.pointerDown(within(row).getByTestId("mailbox-menu"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByTestId("mailbox-members"));
    const dlg = await screen.findByTestId("members-dialog");
    expect(await within(dlg).findAllByTestId("member-row")).toHaveLength(2);
    fireEvent.click(within(dlg).getByRole("button", { name: /Weghalen anna@panel.test/ }));
    fireEvent.click(within(dlg).getByRole("button", { name: "Leden opslaan" }));
    await waitFor(() => expect(inputs(bodies, "mail.mailboxes.setMembers")).toEqual([{ mailboxId: 3, members: [{ memberId: 1, rights: "write", sendAs: true }] }]));
    // Importeren via de tab.
    await openTab(/Importeren/);
    expect((await screen.findAllByTestId("import-row")).length).toBe(2);
    expect(screen.getAllByTestId("import-status").map((s) => s.dataset.status)).toContain("completed");
    fireEvent.change(screen.getByLabelText("Naar mailbox"), { target: { value: "1" } });
    fireEvent.click(screen.getByTestId("import-add"));
    const imp = await screen.findByTestId("import-dialog");
    fireEvent.change(within(imp).getByLabelText("IMAP-server"), { target: { value: "imap.oldprovider.test" } });
    fireEvent.change(within(imp).getByLabelText("Wachtwoord"), { target: { value: "oud" } });
    fireEvent.click(within(imp).getByRole("button", { name: "Import starten" }));
    await waitFor(() => expect(inputs(bodies, "mail.imports.create")).toEqual([{ mailboxId: 1, host: "imap.oldprovider.test", port: 993, security: "ssl", username: "sanne@panel.test", password: "oud" }]));
  });

  it("nieuwe gedeelde mailbox", async () => {
    const { bodies } = renderWithTrpc(<MailDomainDetailView id={1} />, nl);
    fireEvent.click(await screen.findByTestId("mailbox-add-shared"));
    const dlg = await screen.findByTestId("shared-dialog");
    fireEvent.change(within(dlg).getByLabelText("Adres"), { target: { value: "sales" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Gedeelde mailbox" }));
    await waitFor(() => expect(inputs(bodies, "mail.mailboxes.createShared")).toEqual([{ domainId: 1, localPart: "sales", name: "", quotaMb: 1024 }]));
  });
});

describe("maildomein: backups", () => {
  it("admin: lijst, details per mailbox, map terugzetten", async () => {
    const { bodies } = renderWithTrpc(<MailDomainDetailView id={1} />, nl);
    await openTab(/Backups/);
    const rows = await screen.findAllByTestId("backup-row");
    expect(rows.length).toBe(4);
    fireEvent.click(within(rows[0]!).getAllByRole("button")[0]!);
    const items = await screen.findByTestId("backup-items");
    // Per mailbox: SHA-256 en MD5 met kopieerknop, en de uitslag van de laatste hersteltest.
    const safety = within(items).getAllByTestId("backup-item-safety")[0]!;
    expect(within(safety).getByTestId("checksum-md5").textContent).toContain("cd".repeat(16));
    expect(within(safety).getByRole("button", { name: "MD5 kopiëren" })).toBeTruthy();
    expect(within(safety).getByTestId("mail-verification").textContent).toMatch(/Hersteltest geslaagd.*geldige Maildir: 4 mappen, 120 berichten.*SHA-256 en MD5 gecontroleerd/);
    fireEvent.click(within(items).getAllByTestId("backup-restore")[0]!);
    fireEvent.click(await screen.findByLabelText("Eén map"));
    await waitFor(() => expect(screen.getByLabelText("Map").tagName).toBe("SELECT"));
    const select = screen.getByLabelText("Map");
    expect(within(select).getAllByRole("option").length).toBeGreaterThan(2);
    fireEvent.change(select, { target: { value: "Archive" } });
    fireEvent.click(screen.getByRole("button", { name: "Terugzetten" }));
    await waitFor(() => expect(inputs(bodies, "mail.backups.restore")).toEqual([{ itemId: expect.any(Number), folder: "Archive" }]));
    expect(screen.getByTestId("backup-create")).toBeTruthy();
  });

  it("klant: alleen terugzetten, geen 'nu back-uppen'", async () => {
    renderWithTrpc(
      <MailScopeProvider scope="user">
        <MailDomainDetailView id={4} />
      </MailScopeProvider>,
      user,
    );
    await openTab(/Backups/);
    expect(await screen.findByText(/De beheerder maakt backups/)).toBeTruthy();
    expect(screen.queryByTestId("backup-create")).toBeNull();
    expect((await screen.findAllByTestId("backup-row")).length).toBe(1);
  });
});

describe("TLS-rapporten", () => {
  it("totalen, problemen en rapporteurs per domein; admin kan nu ophalen", async () => {
    const { bodies } = renderWithTrpc(<TlsRptPanel domainId={1} />, nl);
    const totals = await screen.findAllByTestId("tlsrpt-total");
    expect(Number(totals[0]!.textContent)).toBeGreaterThan(0);
    expect((await screen.findByTestId("tlsrpt-failures")).textContent).toContain("Certificaat verlopen");
    fireEvent.click(screen.getByRole("button", { name: /Nu ophalen/ }));
    await waitFor(() => expect(bodies.some((b) => b.path === "mail.tlsrpt.fetchNow")).toBe(true));
    expect(await screen.findByText(/2 nieuw/)).toBeTruthy();
  });

  it("klant via myMail", async () => {
    const { calls } = renderWithTrpc(
      <MailScopeProvider scope="user">
        <TlsRptPanel domainId={4} />
      </MailScopeProvider>,
      user,
    );
    await screen.findAllByTestId("tlsrpt-total");
    expect(calls.some((c) => c.includes("myMail.tlsrpt.overview"))).toBe(true);
    expect(screen.queryByRole("button", { name: /Nu ophalen/ })).toBeNull();
  });
});

describe("Admin > Mail: backupschema's en DAV", () => {
  it("schema's tonen en aanmaken", async () => {
    const { bodies } = renderWithTrpc(<MailBackupPolicies />, nl);
    expect((await screen.findAllByTestId("policy-row")).length).toBe(2);
    fireEvent.click(screen.getByTestId("policy-add"));
    const dlg = await screen.findByTestId("policy-dialog");
    fireEvent.change(within(dlg).getByLabelText("Naam"), { target: { value: "Nachtelijks" } });
    fireEvent.change(within(dlg).getByLabelText("Maildomein"), { target: { value: "2" } });
    fireEvent.click(within(dlg).getByRole("button", { name: "Nieuw schema" }));
    await waitFor(() => expect(inputs(bodies, "mail.backups.createPolicy")).toEqual([{ name: "Nachtelijks", domainId: 2, ownerUserId: null, s3TargetId: null, cron: "30 2 * * *", keep: 7, active: true }]));
  });

  it("DAV-kaart: status en uitzetten", async () => {
    const { bodies } = renderWithTrpc(<DavCard />, nl);
    const card = await screen.findByTestId("mail-dav-card");
    expect(await within(card).findByText("Draait")).toBeTruthy();
    expect(within(card).getByText("https://mail.panel.test/dav/")).toBeTruthy();
    fireEvent.click(within(card).getByTestId("dav-toggle"));
    await waitFor(() => expect(bodies.some((b) => b.path === "mail.dav.disable")).toBe(true));
    expect(await within(card).findByText("Uit")).toBeTruthy();
  });
});

describe("webmail: agenda en contacten", () => {
  it("verbindingsgegevens, komende afspraken en contacten zoeken", async () => {
    const router = buildWebmailRouter(createWebmailMock());
    const client = wm.createClient({
      links: [
        httpBatchLink({
          url: "http://mail.panel.test/api/webmail/trpc",
          transformer: superjson,
          fetch: async (url, init) =>
            fetchRequestHandler({ endpoint: "/api/webmail/trpc", req: new Request(String(url), init as RequestInit), router, createContext: ({ resHeaders }) => ({ session: mockWebmailSession("sanne"), ip: null, userAgent: null, resHeaders }) }),
        }),
      ],
    });
    const qc = makeWebmailQueryClient();
    qc.setDefaultOptions({ queries: { retry: false } });
    render(
      <LocaleProvider initial="nl">
        <WebmailTRPCProvider client={client} queryClient={qc}>
          <CalendarTab />
        </WebmailTRPCProvider>
      </LocaleProvider>,
    );
    expect(await screen.findByText("https://mail.panel.test/dav/")).toBeTruthy();
    const events = await screen.findByTestId("webmail-dav-events");
    expect(within(events).getByText("Teamoverleg")).toBeTruthy();
    expect(within(events).queryByText("Tandarts")).toBeNull();
    expect(await screen.findByText("Carla Bakker")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Contacten zoeken"), { target: { value: "anna" } });
    expect(await screen.findByText("Anna Jansen")).toBeTruthy();
    expect(screen.queryByText("Carla Bakker")).toBeNull();
  });
});
