// @vitest-environment jsdom
/** Domeinbeheerders in de klant-UI: pagina Mail als alleen-beheerder, knoppen en tabbladen volgens de rechten, tab Beheerders en Activiteit. */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_DOMAIN_PERMISSIONS, type Implementation, type MailDomainAccess } from "@panel/api";
import { MailDomainDetailView } from "@/app/_components/mail/domain-detail";
import { MailDomainList } from "@/app/_components/mail/domains";
import { MyMailPage } from "@/app/_components/mail/my-mail";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { renderWithTrpc, sessionFor } from "./utils";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/mail", useParams: () => ({}) }));

beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
});
beforeEach(() => {
  push.mockClear();
  window.history.replaceState(null, "", "/");
});
afterEach(cleanup);

type Mut<T> = { -readonly [K in keyof T]: T[K] };
const manager = (permissions: MailDomainAccess["permissions"]): MailDomainAccess => ({ role: "manager", permissions, canDelete: false });
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

/** Gebruiker 2 is in de mock beheerder (niet eigenaar) van blokgenoot.test met deze rechten, zonder eigen mailhosting. */
function asManager(permissions: MailDomainAccess["permissions"], locale: "nl" | "en" = "nl") {
  return (m: Implementation) => {
    const my = m.myMail as Mut<typeof m.myMail>;
    const domains = my.domains as Mut<typeof my.domains>;
    const list = domains.list;
    const get = domains.get;
    my.quota = () => null;
    my.access = () => ({ enabled: true, ownMail: false, ownedDomains: 0, managedDomains: 1 });
    domains.list = async (o) => (await list(o)).filter((d) => d.id === 4).map((d) => ({ ...d, owner: { id: 3, name: "eigenaar" }, access: manager(permissions) }));
    domains.get = async (o) => ({ ...(await get(o)), owner: { id: 3, name: "eigenaar" }, access: manager(permissions) });
    void locale;
  };
}

const user = (patch?: (m: Implementation) => void, locale: "nl" | "en" = "nl") => ({ session: sessionFor("user"), locale, patch });
const asUser = (ui: React.ReactElement, o: Parameters<typeof renderWithTrpc>[1]) => renderWithTrpc(<MailScopeProvider scope="user">{ui}</MailScopeProvider>, o);

describe("pagina Mail als domeinbeheerder", () => {
  it("zonder eigen mailhosting: beheerde domeinen met label, geen quota en geen domein toevoegen", async () => {
    asUser(<MyMailPage />, user(asManager(["mailboxes"])));
    expect(await screen.findByTestId("my-mail-managed-only")).toBeTruthy();
    expect(screen.getByText("Domeinen die je beheert")).toBeTruthy();
    const cards = await screen.findAllByTestId("mail-domain-card");
    expect(cards).toHaveLength(1);
    const badge = within(cards[0]!).getByTestId("domain-manager-badge");
    expect(badge.textContent).toContain("beheerder");
    expect(badge.getAttribute("title")).toBe("Je beheert dit domein voor eigenaar");
    expect(screen.queryByTestId("mail-quota-meters")).toBeNull();
    expect(screen.queryByTestId("my-mail-add")).toBeNull();
  });

  it("met eigen mailhosting: eigen domeinen zonder label", async () => {
    asUser(<MyMailPage />, user());
    const cards = await screen.findAllByTestId("mail-domain-card");
    expect(cards.length).toBe(2);
    expect(screen.queryByTestId("domain-manager-badge")).toBeNull();
  });

  it("Engels: label manager", async () => {
    asUser(<MyMailPage />, user(asManager([]), "en"));
    expect((await screen.findByTestId("domain-manager-badge")).textContent).toContain("manager");
    expect(screen.getByText("Domains you manage")).toBeTruthy();
  });
});

describe("domeindetail volgens de rechten", () => {
  it("alleen aliassen: geen mailbox-knoppen, geen DNS/rapporten/beheerders, niet verwijderen, wel verlaten", async () => {
    asUser(<MailDomainDetailView id={4} />, user(asManager(["aliases"])));
    await screen.findByTestId("mail-domain-header");
    const tabs = screen.getAllByRole("tab").map((t) => t.textContent ?? "");
    expect(tabs.some((t) => /Aliassen/.test(t))).toBe(true);
    expect(tabs.some((t) => /Lijsten/.test(t))).toBe(true);
    for (const hidden of [/^DNS$/, /DKIM/, /DMARC/, /Importeren/, /Backups/, /Beheerders/, /Activiteit/]) expect(tabs.some((t) => hidden.test(t)), String(hidden)).toBe(false);
    expect(screen.getByTestId("domain-manager-badge")).toBeTruthy();
    expect(screen.queryByTestId("domain-delete")).toBeNull();
    expect(await screen.findByTestId("domain-leave")).toBeTruthy();
    // Mailboxen: wel zien, niet aanmaken of wijzigen.
    await screen.findAllByTestId("mailbox-row");
    expect(screen.queryByTestId("mailbox-add")).toBeNull();
    expect(screen.queryByTestId("mailbox-add-shared")).toBeNull();
    expect(screen.queryByTestId("mailbox-menu")).toBeNull();
    // Aliassen: wel.
    fireEvent.click(screen.getByRole("tab", { name: /Aliassen/ }));
    expect(await screen.findByTestId("alias-add")).toBeTruthy();
    expect(screen.getAllByTestId("alias-delete").length).toBeGreaterThan(0);
  });

  it("standaardrechten: mailboxen beheren, DNS en rapporten zichtbaar, geen beheerders-tab", async () => {
    asUser(<MailDomainDetailView id={4} />, user(asManager(MAIL_DOMAIN_PERMISSIONS.filter((p) => p !== "admins"))));
    expect(await screen.findByTestId("mailbox-add")).toBeTruthy();
    const tabs = screen.getAllByRole("tab").map((t) => t.textContent ?? "");
    expect(tabs.some((t) => /^DNS$/.test(t))).toBe(true);
    expect(tabs.some((t) => /DMARC/.test(t))).toBe(true);
    expect(tabs.some((t) => /Beheerders/.test(t))).toBe(false);
    expect(screen.queryByTestId("domain-delete")).toBeNull();
  });

  it("verlaten vraagt bevestiging en roept domainAdmins.remove aan met de eigen id", async () => {
    const { bodies } = asUser(<MailDomainDetailView id={4} />, user(asManager(["aliases"])));
    fireEvent.click(await screen.findByTestId("domain-leave"));
    fireEvent.click(await screen.findByTestId("confirm-action"));
    await waitFor(() => expect(inputs(bodies, "myMail.domainAdmins.remove")).toEqual([{ domainId: 4, userId: 2 }]));
  });
});

describe("tab Beheerders (eigenaar)", () => {
  it("lijst, uitnodigen met volledige rechten, rechten wijzigen en verwijderen", async () => {
    const { bodies } = asUser(<MailDomainDetailView id={4} />, user());
    expect(await screen.findByTestId("domain-delete")).toBeTruthy();
    fireEvent.click(await screen.findByRole("tab", { name: /Beheerders/ }));
    const panel = await screen.findByTestId("domain-admins-panel");
    const rows = await within(panel).findAllByTestId("domain-admin-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain("Mailboxen");
    // Uitnodigen
    fireEvent.click(screen.getByTestId("domain-admin-add"));
    const dlg = await screen.findByTestId("domain-admin-invite");
    expect((within(dlg).getByTestId("perm-mailboxes") as HTMLInputElement).checked).toBe(true);
    expect((within(dlg).getByTestId("perm-admins") as HTMLInputElement).checked).toBe(false);
    fireEvent.change(within(dlg).getByLabelText("Discord-ID of gebruikersnaam"), { target: { value: "sanne" } });
    fireEvent.click(within(dlg).getByTestId("preset-full"));
    expect((within(dlg).getByTestId("perm-admins") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dlg).getByTestId("form-submit"));
    await waitFor(() => expect(inputs(bodies, "myMail.domainAdmins.invite")).toEqual([{ domainId: 4, who: "sanne", permissions: [...MAIL_DOMAIN_PERMISSIONS] }]));
    expect(await screen.findByText("sanne kan dit domein nu beheren.")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByTestId("domain-admin-row")).toHaveLength(2));
    // Rechten wijzigen van de eerste beheerder: DNS uit.
    fireEvent.click(screen.getAllByTestId("domain-admin-edit")[0]!);
    const ed = await screen.findByTestId("domain-admin-editor");
    fireEvent.click(within(ed).getByTestId("perm-dns"));
    fireEvent.click(within(ed).getByTestId("form-submit"));
    await waitFor(() => expect(inputs(bodies, "myMail.domainAdmins.update")).toHaveLength(1));
    expect((inputs(bodies, "myMail.domainAdmins.update")[0] as { permissions: string[] }).permissions).not.toContain("dns");
    // Verwijderen
    fireEvent.click(screen.getAllByTestId("domain-admin-remove")[0]!);
    fireEvent.click(await screen.findByTestId("confirm-action"));
    await waitFor(() => expect(inputs(bodies, "myMail.domainAdmins.remove")).toEqual([{ domainId: 4, userId: 3 }]));
    await waitFor(() => expect(screen.getAllByTestId("domain-admin-row")).toHaveLength(1));
  });

  it("fout bij uitnodigen wordt vertaald getoond", async () => {
    asUser(<MailDomainDetailView id={4} />, user());
    fireEvent.click(await screen.findByRole("tab", { name: /Beheerders/ }));
    fireEvent.click(await screen.findByTestId("domain-admin-add"));
    const dlg = await screen.findByTestId("domain-admin-invite");
    fireEvent.change(within(dlg).getByLabelText("Discord-ID of gebruikersnaam"), { target: { value: "blokgenoot" } });
    fireEvent.click(within(dlg).getByTestId("form-submit"));
    expect(await within(dlg).findByText("Dit is de eigenaar van het domein; die heeft al alle rechten.")).toBeTruthy();
  });

  it("tab Activiteit: wie deed wat, met rol", async () => {
    asUser(<MailDomainDetailView id={4} />, user());
    fireEvent.click(await screen.findByRole("tab", { name: /Activiteit/ }));
    const rows = await screen.findAllByTestId("domain-activity-row");
    expect(rows[0]!.textContent).toContain("Mailbox aangemaakt");
    expect(rows[0]!.textContent).toContain("beheerder");
    expect(rows[1]!.textContent).toContain("Beheerder toegevoegd");
    expect(rows[1]!.textContent).toContain("eigenaar");
    expect(rows[2]!.textContent).toContain("admin");
  });
});

describe("gepauzeerde beheerders en domeinen van het panel", () => {
  const asAdmin = (ui: React.ReactElement, o: Parameters<typeof renderWithTrpc>[1]) => renderWithTrpc(<MailScopeProvider scope="admin">{ui}</MailScopeProvider>, o);
  /** Eigenaar van blokgenoot.test (id 4) zonder mail: adminsPaused in lijst en detail (admin-kant). */
  const paused = (m: Implementation) => {
    const domains = m.mail.domains as Mut<typeof m.mail.domains>;
    const list = domains.list;
    const get = domains.get;
    domains.list = async (o) => (await list(o)).map((d) => (d.id === 4 ? { ...d, adminsPaused: true } : d));
    domains.get = async (o) => ({ ...(await get(o)), adminsPaused: o.input.id === 4 });
  };
  const admin = (patch?: (m: Implementation) => void, locale: "nl" | "en" = "nl") => ({ session: sessionFor("admin"), locale, patch });

  it("admin: label en melding in de tab Beheerders als de eigenaar geen mail meer heeft", async () => {
    asAdmin(<MailDomainDetailView id={4} />, admin(paused));
    expect((await screen.findByTestId("domain-admins-paused-badge")).textContent).toContain("beheerders gepauzeerd");
    expect(screen.queryByTestId("domain-panel-badge")).toBeNull();
    fireEvent.click(await screen.findByRole("tab", { name: /Beheerders/ }));
    const alert = await screen.findByTestId("domain-admins-paused");
    expect(alert.textContent).toContain("Beheerders zijn gepauzeerd");
    expect(await screen.findAllByTestId("domain-admin-row")).toHaveLength(1);
  });

  it("niet gepauzeerd: geen label of melding", async () => {
    asAdmin(<MailDomainDetailView id={4} />, admin());
    await screen.findByTestId("mail-domain-header");
    fireEvent.click(await screen.findByRole("tab", { name: /Beheerders/ }));
    await screen.findByTestId("domain-admins-panel");
    expect(screen.queryByTestId("domain-admins-paused-badge")).toBeNull();
    expect(screen.queryByTestId("domain-admins-paused")).toBeNull();
  });

  it("domein zonder eigenaar: label 'domein van het panel' en uitleg in de tab Beheerders", async () => {
    asAdmin(<MailDomainDetailView id={1} />, admin());
    expect((await screen.findByTestId("domain-panel-badge")).textContent).toContain("domein van het panel");
    fireEvent.click(await screen.findByRole("tab", { name: /Beheerders/ }));
    expect((await screen.findByTestId("domain-admins-panel-domain")).textContent).toContain("nooit gepauzeerd");
  });

  it("Engels, op de domeinkaarten", async () => {
    asAdmin(<MailDomainList />, admin(paused, "en"));
    expect((await screen.findByTestId("domain-admins-paused-badge")).textContent).toContain("managers paused");
    expect((await screen.findAllByTestId("domain-panel-badge"))[0]!.textContent).toContain("panel domain");
  });
});
