// @vitest-environment jsdom
/**
 * Maildomein uit een domein dat de gebruiker al heeft (mail/domain-suggestions.tsx) tegen de mock: de kaarten "Jouw
 * domeinen" met badges, één klik (eigen DNS → "Mail is klaar", geen TXT-stap), de keuze bij botsende records, de
 * admin-variant en de knop op de zonepagina.
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DnsZoneView } from "@/app/_components/dns/zone-detail";
import { DomainWizard } from "@/app/_components/mail/domains";
import { MyDomainWizard } from "@/app/_components/mail/my-mail";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { renderWithTrpc, sessionFor } from "./utils";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }), usePathname: () => "/mail", useParams: () => ({}) }));
beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});
beforeEach(() => push.mockClear());
afterEach(cleanup);

const user = { session: sessionFor("user"), locale: "nl" as const };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const card = async (domain: string) => (await screen.findAllByTestId("mail-suggestion")).find((c) => c.getAttribute("data-domain") === domain)!;

describe("Maildomein toevoegen: Jouw domeinen (klant)", () => {
  it("kaarten met badges; het invoerveld blijft eronder", async () => {
    renderWithTrpc(
      <MailScopeProvider scope="user">
        <MyDomainWizard />
      </MailScopeProvider>,
      user,
    );
    const box = await screen.findByTestId("mail-suggestions");
    expect(within(box).getByText("Jouw domeinen")).toBeTruthy();
    expect(within(await card("harbor-panel.test")).getByText("Eigen DNS: records gaan vanzelf")).toBeTruthy();
    expect(within(await card("shop.blokgenoot.test")).getByText("Al geverifieerd")).toBeTruthy();
    const web = await card("webwinkel.test");
    expect(within(web).getByText("Records zelf zetten")).toBeTruthy();
    expect(within(web).getByTestId("suggestion-badge-conflict")).toBeTruthy();
    expect(screen.getByLabelText("Domeinnaam")).toBeTruthy();
  });

  it("één klik op een eigen-DNS-domein: maildomein aangemaakt, Mail is klaar, geen verificatiestap", async () => {
    const { bodies } = renderWithTrpc(
      <MailScopeProvider scope="user">
        <MyDomainWizard />
      </MailScopeProvider>,
      user,
    );
    fireEvent.click(await card("harbor-panel.test"));
    await waitFor(() => expect(inputs(bodies, "myMail.domains.create")).toEqual([{ domain: "harbor-panel.test", description: null }]));
    expect((await screen.findByTestId("mail-ready")).textContent).toContain("Mail voor harbor-panel.test is klaar");
    expect(screen.queryByTestId("verification-card")).toBeNull();
    expect(screen.queryByText(/_bssg-verify/)).toBeNull();
  });

  it("botsende MX: eerst een waarschuwing met keuze; annuleren maakt niets, toch toevoegen wel", async () => {
    const { bodies } = renderWithTrpc(
      <MailScopeProvider scope="user">
        <MyDomainWizard />
      </MailScopeProvider>,
      user,
    );
    fireEvent.click(await card("webwinkel.test"));
    const c = await screen.findByTestId("suggestion-conflict");
    expect(c.textContent).toContain("10 mx.elders.test");
    // Niet op eigen DNS: geen "vervangen".
    expect(within(c).queryByTestId("suggestion-replace")).toBeNull();
    fireEvent.click(within(c).getByTestId("suggestion-cancel"));
    expect(inputs(bodies, "myMail.domains.create")).toEqual([]);
    fireEvent.click(await card("webwinkel.test"));
    fireEvent.click(within(await screen.findByTestId("suggestion-conflict")).getByTestId("suggestion-keep"));
    await waitFor(() => expect(inputs(bodies, "myMail.domains.create")).toEqual([{ domain: "webwinkel.test", description: null }]));
  });

  it("geen domeinen: alleen het invoerveld", async () => {
    renderWithTrpc(
      <MailScopeProvider scope="user">
        <MyDomainWizard />
      </MailScopeProvider>,
      { ...user, patch: (m) => void ((m.myMail as { domainSuggestions: unknown }).domainSuggestions = () => ({ canAdd: true, suggestions: [], mailDomains: [] })) },
    );
    expect(await screen.findByLabelText("Domeinnaam")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("mail-suggestions")).toBeNull();
  });

  it("Engelse teksten", async () => {
    renderWithTrpc(
      <MailScopeProvider scope="user">
        <MyDomainWizard />
      </MailScopeProvider>,
      { ...user, locale: "en" },
    );
    expect(await screen.findByText("Your domains")).toBeTruthy();
    expect(within(await card("harbor-panel.test")).getByText("Own DNS: records are set for you")).toBeTruthy();
  });
});

describe("admin", () => {
  it("kaarten met eigenaar; een klik vult het domein in en gaat naar de volgende stap", async () => {
    renderWithTrpc(<DomainWizard />, { session: sessionFor("admin"), locale: "nl" });
    const c = await card("harbor-panel.test");
    expect(c.textContent).toMatch(/Eigenaar: /);
    fireEvent.click(c);
    expect(await screen.findByTestId("wizard-create")).toBeTruthy();
    expect(screen.getByText("harbor-panel.test")).toBeTruthy();
  });
});

describe("DNS-zonepagina", () => {
  it("knop Mail aanzetten: maakt het maildomein en gaat ernaartoe", async () => {
    const { bodies } = renderWithTrpc(<DnsZoneView id={1} />, user);
    fireEvent.click(await screen.findByTestId("zone-mail-enable"));
    await waitFor(() => expect(inputs(bodies, "myMail.domains.create")).toEqual([{ domain: "harbor-panel.test", description: null }]));
    await waitFor(() => expect(push).toHaveBeenCalledWith(expect.stringMatching(/^\/mail\/domains\/\d+$/)));
  });

  it("mail al actief: link naar het maildomein", async () => {
    renderWithTrpc(<DnsZoneView id={1} />, { ...user, patch: (m) => void ((m.myMail as { domainSuggestions: unknown }).domainSuggestions = () => ({ canAdd: true, suggestions: [], mailDomains: [{ id: 42, domain: "harbor-panel.test" }] })) });
    const a = await screen.findByTestId("zone-mail-active");
    expect(a.getAttribute("href")).toBe("/mail/domains/42");
    expect(screen.queryByTestId("zone-mail-enable")).toBeNull();
  });
});
