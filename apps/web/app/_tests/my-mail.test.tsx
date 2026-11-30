// @vitest-environment jsdom
/** Mailhosting voor klanten: pagina Mail, wizard (verificatie → DNS), domeindetail als klant, en de admin-sectie. */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MailDomainDetailView } from "@/app/_components/mail/domain-detail";
import { MyDomainWizard, MyMailPage } from "@/app/_components/mail/my-mail";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { UserMailSection } from "@/app/_components/mail/user-mail";
import { MailDomainList } from "@/app/_components/mail/domains";
import { OwnerDialog } from "@/app/_components/mail/owner";
import { renderWithTrpc, sessionFor } from "./utils";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/mail", useParams: () => ({}) }));

const writeText = vi.fn(async () => {});
beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
beforeEach(() => {
  writeText.mockClear();
  push.mockClear();
  window.history.replaceState(null, "", "/");
});
afterEach(cleanup);

const user = { session: sessionFor("user"), locale: "nl" as const };
const admin = { session: sessionFor("admin"), locale: "nl" as const };
const asUser = (ui: React.ReactElement, o: Parameters<typeof renderWithTrpc>[1] = user) => renderWithTrpc(<MailScopeProvider scope="user">{ui}</MailScopeProvider>, o);
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("pagina Mail (klant)", () => {
  it("quotakaart, alleen eigen domeinen en verbindingsgegevens met kopieerknoppen", async () => {
    const { calls } = asUser(<MyMailPage />);
    const meters = await screen.findByTestId("mail-quota-meters");
    expect(within(meters).getByTestId("quota-domains").textContent).toContain("2");
    expect(within(meters).getByTestId("quota-domains").textContent).toContain("van 3");
    expect(within(meters).getByTestId("quota-mailboxes").textContent).toContain("van 10");
    expect(within(meters).getByTestId("quota-aliases").textContent).toContain("postmaster@ en abuse@ tellen niet mee");
    expect(within(meters).getByTestId("quota-storage").textContent).toContain("6 GiB");
    expect(within(meters).getByTestId("quota-storage").textContent).toMatch(/werkelijk in gebruik/);
    const cards = await screen.findAllByTestId("mail-domain-card");
    expect(cards.map((c) => c.querySelector("h3")?.textContent)).toEqual(["blokgenoot.test", "bakkerij.test"]);
    // Een klant ziet geen eigenaarbadge, wel "niet geverifieerd".
    expect(screen.queryByTestId("domain-card-owner")).toBeNull();
    expect(within(cards[1]!).getByTestId("activation-badge").textContent).toContain("Nog niet actief, wacht op DNS");
    expect(cards[0]!.getAttribute("href")).toBe("/mail/domains/4");
    // Verbindingsgegevens
    const imap = await screen.findByTestId("mail-conn-imap");
    expect(imap.textContent).toContain("mail.panel.test");
    expect(imap.textContent).toContain("993");
    expect(imap.textContent).toContain("SSL/TLS");
    const smtp = screen.getByTestId("mail-conn-smtp");
    expect(smtp.textContent).toContain("465");
    expect(smtp.textContent).toContain("587 · STARTTLS");
    fireEvent.click(within(imap).getByRole("button", { name: /Server/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("mail.panel.test"));
    expect(screen.getByText(/Gebruikersnaam: het volledige e-mailadres/)).toBeTruthy();
    // Nooit de admin-API.
    expect(calls.some((c) => c.split(",").some((p) => p.startsWith("mail.")))).toBe(false);
  });

  it("zonder mailhosting: uitleg in plaats van de pagina", async () => {
    renderWithTrpc(
      <MailScopeProvider scope="user">
        <MyMailPage />
      </MailScopeProvider>,
      {
        ...user,
        patch: (m) => {
          const my = m.myMail as { -readonly [K in keyof typeof m.myMail]: (typeof m.myMail)[K] };
          my.quota = () => null;
          my.access = () => ({ enabled: false, ownMail: false, ownedDomains: 0, managedDomains: 0 });
        },
      },
    );
    expect(await screen.findByTestId("my-mail-disabled")).toBeTruthy();
    expect(screen.getByText("Mailhosting staat niet aan")).toBeTruthy();
  });
});

describe("wizard (klant)", () => {
  it("domein → verificatie-TXT eerst (met uitleg) → na verificatie de DNS-records", async () => {
    const { bodies } = asUser(<MyDomainWizard />);
    expect(screen.getByTestId("my-wiz-explain").textContent).toContain("Eerst bewijs je dat het domein van jou is");
    fireEvent.change(screen.getByLabelText("Domeinnaam"), { target: { value: "Winkel.Test" } });
    fireEvent.click(screen.getByTestId("my-wiz-create"));
    await waitFor(() => expect(inputs(bodies, "myMail.domains.create")[0]).toEqual({ domain: "winkel.test", description: null }));
    const card = await screen.findByTestId("mail-verification");
    expect(within(card).getByTestId("verify-name").textContent).toBe("_bssg-verify.winkel.test");
    expect(within(card).getByTestId("verify-value").textContent).toMatch(/bssg-verify=/);
    // De mailrecords staan al klaar, maar gedimd.
    expect(screen.getByTestId("dns-upcoming").textContent).toContain("MX");
    expect(screen.queryByTestId("dns-record-mx")).toBeNull();
    // A/AAAA/PTR van de mailserver zijn niet voor de klant.
    expect(screen.getByTestId("dns-upcoming").textContent).not.toContain("PTR");
    // Eerste poging: nog niet zichtbaar.
    fireEvent.click(within(card).getByTestId("verify-check"));
    expect(await screen.findByText(/Het record is nog niet zichtbaar/)).toBeTruthy();
    // Tweede poging slaagt in de mock.
    fireEvent.click(within(screen.getByTestId("mail-verification")).getByTestId("verify-check"));
    expect(await screen.findByTestId("my-wiz-verified", {}, { timeout: 3000 })).toBeTruthy();
    expect(await screen.findByTestId("dns-record-mx")).toBeTruthy();
    expect(screen.queryByTestId("dns-record-ptr")).toBeNull();
    expect(screen.queryByTestId("dns-record-a")).toBeNull();
    expect(screen.queryByTestId("dns-cloudflare")).toBeNull();
    // Aanbevolen records voor mailprogramma's: apart, ook voor klanten, tellen niet mee in de voortgang.
    const auto = screen.getByTestId("dns-autoconfig");
    expect(auto.textContent).toContain("Automatisch instellen in mailprogramma's");
    expect(within(auto).getByTestId("dns-record-autoconfig").textContent).toContain("autoconfig.winkel.test");
    expect(within(auto).getByTestId("dns-record-srv_autodiscover").textContent).toContain("_autodiscover._tcp.winkel.test");
    expect(within(auto).getByTestId("dns-record-srv_autodiscover").textContent).toContain("1 443 mail.panel.test");
    expect(screen.getByTestId("dns-progress").textContent).not.toMatch(/van (9|10|11)\b/);
  });

  it("verboden domein: duidelijke fout", async () => {
    asUser(<MyDomainWizard />);
    fireEvent.change(screen.getByLabelText("Domeinnaam"), { target: { value: "gmail.com" } });
    fireEvent.click(screen.getByTestId("my-wiz-create"));
    expect(await screen.findByText("Dit domein kan niet gebruikt worden voor mailhosting.")).toBeTruthy();
  });
});

describe("domeindetail (klant)", () => {
  it("ongeverifieerd: DNS-tab met verificatie; mailboxen vragen eerst om verificatie; geen admin-knoppen", async () => {
    asUser(<MailDomainDetailView id={5} />);
    expect(await screen.findByTestId("mail-verification")).toBeTruthy();
    expect(screen.queryByTestId("domain-active")).toBeNull();
    expect(screen.queryByTestId("domain-owner-change")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Mailboxen/ }));
    expect(await screen.findByTestId("mail-verify-first")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /DKIM/ }));
    expect(await screen.findByTestId("dkim-selector")).toBeTruthy();
    expect(screen.queryByTestId("dkim-rotate")).toBeNull();
  });

  it("geverifieerd: mailbox maken via myMail (opslag-hint uit de eigen quota); andermans domein → niet gevonden", async () => {
    const { bodies } = asUser(<MailDomainDetailView id={4} />);
    expect((await screen.findAllByTestId("mailbox-row")).length).toBe(2);
    fireEvent.click(screen.getByTestId("mailbox-add"));
    const dialog = await screen.findByTestId("mailbox-create");
    // 10 GiB quota, 6 GiB toegewezen → nog 4 GiB.
    expect(await within(dialog).findByText(/Nog beschikbaar in dit domein: 4 GiB/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Adres"), { target: { value: "werk" } });
    fireEvent.click(within(dialog).getByTestId("password-generate"));
    fireEvent.click(within(dialog).getByTestId("form-submit"));
    await waitFor(() => expect(inputs(bodies, "myMail.mailboxes.create")[0]).toMatchObject({ domainId: 4, localPart: "werk", quotaMb: 1024 }));
    expect(inputs(bodies, "mail.mailboxes.create")).toEqual([]);
    cleanup();
    asUser(<MailDomainDetailView id={1} />);
    expect(await screen.findByText(/bestaat niet \(meer\)/)).toBeTruthy();
  });

  it("tab Mailprogramma's met voorbeeldadres van het domein", async () => {
    asUser(<MailDomainDetailView id={4} />);
    fireEvent.click(await screen.findByRole("tab", { name: /Mailprogramma/ }));
    expect((await screen.findByTestId("mail-connection-info")).textContent).toContain("info@blokgenoot.test");
    // Automatisch instellen + Apple-profiel (zonder wachtwoord) voor een ingevuld adres.
    expect(screen.getByTestId("mail-autosetup").textContent).toContain("Outlook en Thunderbird vinden deze instellingen zelf");
    expect((screen.getByTestId("mail-apple-download") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("mail-apple-email"), { target: { value: "Jan@Blokgenoot.test" } });
    const link = await screen.findByRole("link", { name: /Profiel downloaden/ });
    expect(link.getAttribute("href")).toBe("/api/mail-autoconfig/mobileconfig?email=jan%40blokgenoot.test");
  });
});

describe("admin", () => {
  it("sectie Mail bij een gebruiker: gebruik en limieten opslaan", async () => {
    const { bodies } = renderWithTrpc(<UserMailSection userId={2} />, admin);
    const section = await screen.findByTestId("user-mail-section");
    expect(within(section).getByTestId("user-mail-state").textContent).toBe("Aan");
    expect(within(section).getByTestId("quota-domains").textContent).toContain("van 3");
    fireEvent.change(within(section).getByLabelText("Domeinen", { selector: "input" }), { target: { value: "5" } });
    fireEvent.click(within(section).getByTestId("user-mail-save"));
    await waitFor(() => expect(inputs(bodies, "mail.quotas.set")[0]).toEqual({ userId: 2, enabled: true, maxDomains: 5, maxMailboxes: 10, maxAliases: 20, maxStorageMb: 10_240 }));
    await waitFor(() => expect(within(section).getByTestId("quota-domains").textContent).toContain("van 5"));
  });

  it("gebruiker zonder mail: uit; aanzetten met eigen instelling", async () => {
    const { bodies } = renderWithTrpc(<UserMailSection userId={3} />, admin);
    const section = await screen.findByTestId("user-mail-section");
    expect(within(section).getByTestId("user-mail-state").textContent).toBe("Uit");
    fireEvent.click(within(section).getByTestId("user-mail-custom"));
    fireEvent.click(within(section).getByTestId("user-mail-enabled"));
    fireEvent.click(within(section).getByTestId("user-mail-save"));
    await waitFor(() => expect(inputs(bodies, "mail.quotas.set")[0]).toMatchObject({ userId: 3, enabled: true, maxDomains: 1 }));
    await waitFor(() => expect(within(section).getByTestId("user-mail-state").textContent).toBe("Aan"));
  });

  it("domeinlijst: filter op eigenaar (ook via ?owner=)", async () => {
    window.history.replaceState(null, "", "/admin/mail/domains?owner=2");
    renderWithTrpc(<MailDomainList />, admin);
    await waitFor(() => expect(screen.getAllByTestId("mail-domain-card")).toHaveLength(2));
    const filter = screen.getByTestId("mail-owner-filter") as HTMLSelectElement;
    fireEvent.change(filter, { target: { value: "admin" } });
    expect(screen.getAllByTestId("mail-domain-card")).toHaveLength(3);
    fireEvent.change(filter, { target: { value: "all" } });
    expect(screen.getAllByTestId("mail-domain-card")).toHaveLength(5);
  });

  it("eigenaar wijzigen via de dialoog; past het niet in de quota, dan een duidelijke fout", async () => {
    type D = Parameters<typeof OwnerDialog>[0]["domain"];
    const onClose = vi.fn();
    const pick = async () => {
      await waitFor(() => expect(screen.getAllByTestId("owner-option").length).toBeGreaterThan(1));
      fireEvent.click(screen.getAllByTestId("owner-option").find((o) => o.textContent?.includes("blokgenoot"))!);
      fireEvent.click(screen.getByTestId("form-submit"));
    };
    // shop.panel.test heeft meer opslag dan blokgenoot nog over heeft.
    renderWithTrpc(<OwnerDialog domain={{ id: 2, domain: "shop.panel.test", owner: null, ownerUserId: null } as D} onClose={onClose} />, admin);
    await pick();
    expect(await screen.findByText(/Niet genoeg mailopslag over/)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    cleanup();
    const { bodies } = renderWithTrpc(<OwnerDialog domain={{ id: 3, domain: "node1.test", owner: null, ownerUserId: null } as D} onClose={onClose} />, admin);
    await pick();
    await waitFor(() => expect(inputs(bodies, "mail.domains.update")[0]).toEqual({ id: 3, ownerUserId: 2 }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("ongeverifieerd klantdomein: admin kan het handmatig verifiëren", async () => {
    const { bodies } = renderWithTrpc(<MailDomainDetailView id={5} />, admin);
    fireEvent.click(await screen.findByRole("tab", { name: /DNS/ }));
    fireEvent.click(await screen.findByTestId("verify-mark"));
    await waitFor(() => expect(inputs(bodies, "mail.domains.markVerified")[0]).toEqual({ id: 5 }));
    expect(screen.getByTestId("domain-owner").textContent).toContain("blokgenoot");
  });
});
