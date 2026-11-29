// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { httpBatchLink } from "@trpc/client";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import superjson from "superjson";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildWebmailRouter, type WebmailImplementation, type WebmailSessionCtx } from "@panel/api/webmail";
import { createWebmailMock, mockWebmailSession, MOCK_TOTP_CODE, MOCK_WEBMAIL_PASSWORD } from "@panel/api/mock/webmail";
import { MailSecurityAdmin } from "@/app/_components/mail/security-admin";
import { MailboxSecurityDialog } from "@/app/_components/mail/mailbox-security";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { UserMailSection } from "@/app/_components/mail/user-mail";
import { WebmailApp } from "@/app/_components/webmail/app";
import { makeWebmailQueryClient, WebmailTRPCProvider, wm } from "@/app/_components/webmail/trpc";
import { LocaleProvider } from "@/app/_lib/i18n";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/admin/mail/security", useParams: () => ({}) }));

const writeText = vi.fn(async () => {});
beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(cleanup);

const nl = { session: sessionFor("admin"), locale: "nl" as const };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("Admin > Mail > Beveiliging", () => {
  it("limieten opslaan, geblokkeerde mailbox deblokkeren, overschrijdingen zien", async () => {
    const r = renderWithTrpc(<MailSecurityAdmin />, nl);
    const limits = await screen.findByTestId("sec-limits");
    fireEvent.change(within(limits).getByLabelText("Per uur"), { target: { value: "40" } });
    fireEvent.change(within(limits).getByLabelText("Verzenden automatisch blokkeren bij"), { target: { value: "0" } });
    fireEvent.click(within(limits).getByRole("button", { name: "Opslaan" }));
    await waitFor(() => expect(inputs(r.bodies, "mail.security.updateSettings")).toHaveLength(1));
    expect(inputs(r.bodies, "mail.security.updateSettings")[0]).toMatchObject({ sendLimitHour: 40, sendLimitDay: 500, autoBlockFactor: 0 });
    expect(await within(limits).findByText("Opgeslagen.")).toBeTruthy();

    const blocked = screen.getByTestId("sec-blocked");
    const row = await within(blocked).findByTestId("sec-blocked-row");
    expect(row.textContent).toContain("info@panel.test");
    expect(row.textContent).toContain("312 recipients");
    expect(within(blocked).getByTestId("sec-hits").textContent).toContain("100 van 100 verstuurd, 212 geweigerd");
    fireEvent.click(within(row).getByRole("button", { name: "Verzenden weer toestaan voor info@panel.test" }));
    await waitFor(() => expect(within(blocked).getByText("Geen enkele mailbox is geblokkeerd.")).toBeTruthy());
  });

  it("IP-blokkades: lijst, met de hand blokkeren (beschermd IP geweigerd), opheffen, mislukte logins", async () => {
    const r = renderWithTrpc(<MailSecurityAdmin />, nl);
    const card = await screen.findByTestId("sec-ipblocks");
    await waitFor(() => expect(within(card).getAllByTestId("sec-ipblock-row")).toHaveLength(2));
    expect(within(card).getAllByTestId("sec-ipblock-row")[0]!.textContent).toMatch(/203\.0\.113\.66.*Actief.*Mislukte logins/);
    expect(within(card).getByTestId("sec-failures").textContent).toContain("nooit blokkeren");
    fireEvent.change(within(card).getByLabelText("IP-adres"), { target: { value: "127.0.0.1" } });
    fireEvent.click(within(card).getByTestId("sec-ipblock-add"));
    expect(await within(card).findByText(/kan nooit geblokkeerd worden/)).toBeTruthy();
    fireEvent.change(within(card).getByLabelText("IP-adres"), { target: { value: "198.51.100.200" } });
    fireEvent.change(within(card).getByLabelText("Notitie"), { target: { value: "scanner" } });
    fireEvent.click(within(card).getByTestId("sec-ipblock-add"));
    await waitFor(() => expect(within(card).getAllByTestId("sec-ipblock-row")).toHaveLength(3));
    expect(inputs(r.bodies, "mail.security.ipBlocks.add").at(-1)).toEqual({ ip: "198.51.100.200", minutes: 60, note: "scanner" });
    fireEvent.click(within(card).getByRole("button", { name: "Blokkade van 203.0.113.66 opheffen" }));
    await waitFor(() => expect(within(card).getAllByTestId("sec-ipblock-row")).toHaveLength(2));
    fireEvent.click(within(card).getByLabelText("Ook verlopen en opgeheven tonen"));
    await waitFor(() => expect(within(card).getAllByTestId("sec-ipblock-row").length).toBeGreaterThanOrEqual(4));
    expect(within(card).getByText("Opgeheven")).toBeTruthy();
  });

  it("brute force en postscreen: lijsten per regel naar de server", async () => {
    const r = renderWithTrpc(<MailSecurityAdmin />, nl);
    const bf = await screen.findByTestId("sec-brute");
    fireEvent.change(within(bf).getByLabelText("Nooit blokkeren"), { target: { value: "198.51.100.0/28\n203.0.113.5" } });
    fireEvent.change(within(bf).getByLabelText("Mislukte logins"), { target: { value: "5" } });
    fireEvent.click(within(bf).getByRole("button", { name: "Opslaan" }));
    await waitFor(() => expect(inputs(r.bodies, "mail.security.updateSettings")).toHaveLength(1));
    expect(inputs(r.bodies, "mail.security.updateSettings")[0]).toMatchObject({ neverBlock: ["198.51.100.0/28", "203.0.113.5"], bruteForce: { maxFailures: 5, enabled: true } });
    const ps = screen.getByTestId("sec-postscreen");
    fireEvent.change(within(ps).getByLabelText("Altijd weigeren"), { target: { value: "192.0.2.66, 192.0.2.67" } });
    fireEvent.click(within(ps).getByRole("button", { name: "Opslaan" }));
    await waitFor(() => expect(inputs(r.bodies, "mail.security.updateSettings")).toHaveLength(2));
    expect(inputs(r.bodies, "mail.security.updateSettings")[1]).toMatchObject({ postscreenDeny: ["192.0.2.66", "192.0.2.67"] });
  });

  it("relay-host: zonder wachtwoord geweigerd, opslaan, testen", async () => {
    const r = renderWithTrpc(<MailSecurityAdmin />, nl);
    const card = await screen.findByTestId("sec-relay");
    const form = await within(card).findByTestId("sec-relay-form");
    fireEvent.click(within(form).getByTestId("sec-relay-enabled"));
    fireEvent.change(within(form).getByLabelText("Hostnaam"), { target: { value: "smtp.relay.test" } });
    fireEvent.change(within(form).getByLabelText("Gebruikersnaam"), { target: { value: "relay-user" } });
    fireEvent.click(within(form).getByTestId("sec-relay-test"));
    expect((await within(form).findByTestId("sec-relay-result")).textContent).toBe("Verbinding, TLS en inloggen werken.");
    fireEvent.change(within(form).getByLabelText("Wachtwoord"), { target: { value: "geheim-wachtwoord" } });
    fireEvent.click(within(form).getByTestId("sec-relay-save"));
    expect((await within(form).findByTestId("sec-relay-state")).textContent).toContain("Actief op de mailserver");
    expect(inputs(r.bodies, "mail.relay.update")[0]).toEqual({ enabled: true, host: "smtp.relay.test", port: 587, security: "starttls", username: "relay-user", password: "geheim-wachtwoord" });
    expect((within(form).getByLabelText("Wachtwoord") as HTMLInputElement).placeholder).toBe("Ongewijzigd");
  });

  it("klantlimiet bij de gebruiker", async () => {
    const r = renderWithTrpc(<UserMailSection userId={2} />, nl);
    const card = await screen.findByTestId("customer-send-limits");
    expect((within(card).getByLabelText("Per uur") as HTMLInputElement).value).toBe("50");
    fireEvent.change(within(card).getByLabelText("Per dag"), { target: { value: "300" } });
    fireEvent.click(within(card).getByTestId("customer-send-limits-save"));
    await waitFor(() => expect(inputs(r.bodies, "mail.security.setCustomerLimits")).toEqual([{ userId: 2, sendLimitHour: 50, sendLimitDay: 300 }]));
  });
});

const box = { id: 1, domainId: 1, localPart: "sanne", address: "sanne@panel.test", name: "Sanne", quotaMb: 1024, usedBytes: null, lastLogin: null, active: true, createdAt: new Date(), sendBlockedAt: null, shared: false, memberCount: 0 };

describe("Beveiliging per mailbox", () => {
  it("admin: limiet, webmail-only, 2FA uit, app-wachtwoord aanmaken en intrekken", async () => {
    const r = renderWithTrpc(<MailboxSecurityDialog m={box} onClose={() => {}} />, nl);
    const dlg = await screen.findByTestId("mailbox-security");
    expect((await within(dlg).findByTestId("mailbox-limit-effective")).textContent).toContain("100 per uur, 500 per dag");
    fireEvent.change(within(dlg).getByLabelText("Per uur"), { target: { value: "20" } });
    fireEvent.click(within(dlg).getByTestId("mailbox-limit-save"));
    await waitFor(() => expect(within(dlg).getByTestId("mailbox-limit-effective").textContent).toContain("20 per uur"));
    expect(inputs(r.bodies, "mail.mailboxSecurity.update")[0]).toEqual({ id: 1, sendLimitHour: 20, sendLimitDay: null });
    fireEvent.click(within(dlg).getByTestId("mailbox-webmail-only"));
    await waitFor(() => expect(within(dlg).getByTestId("mailbox-webmail-only").getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(within(dlg).getByTestId("mailbox-reset-totp"));
    await waitFor(() => expect(within(dlg).queryByTestId("mailbox-reset-totp")).toBeNull());
    expect(within(dlg).getAllByTestId("app-password-list")[0]!.textContent).toContain("Thunderbird");
    fireEvent.change(within(dlg).getByTestId("app-password-name"), { target: { value: "Telefoon" } });
    fireEvent.click(within(dlg).getByTestId("app-password-create"));
    expect((await within(dlg).findByTestId("app-password-created")).textContent).toContain("wxyz-abcd-efgh-jkmn");
    await waitFor(() => expect(within(dlg).getByTestId("app-password-list").textContent).toContain("Telefoon"));
    fireEvent.click(within(dlg).getByRole("button", { name: "App-wachtwoord Thunderbird intrekken" }));
    await waitFor(() => expect(within(dlg).getByTestId("app-password-list").textContent).not.toContain("Thunderbird"));
    fireEvent.click(within(dlg).getByTestId("mailbox-block"));
    expect(await within(dlg).findByTestId("mailbox-blocked")).toBeTruthy();
    fireEvent.click(within(dlg).getByTestId("mailbox-unblock"));
    await waitFor(() => expect(within(dlg).queryByTestId("mailbox-blocked")).toBeNull());
  });

  it("klant: ziet limiet en blokkade, kan ze niet wijzigen", async () => {
    const r = renderWithTrpc(
      <MailScopeProvider scope="user">
        <MailboxSecurityDialog m={{ ...box, id: 16, domainId: 4, address: "jij@blokgenoot.test" }} onClose={() => {}} />
      </MailScopeProvider>,
      { session: sessionFor("user"), locale: "nl" },
    );
    const dlg = await screen.findByTestId("mailbox-security");
    expect((await within(dlg).findByTestId("mailbox-limit-effective")).textContent).toBe("50 per uur, 500 per dag · klant / standaard");
    expect(within(dlg).queryByTestId("mailbox-limit-save")).toBeNull();
    expect(within(dlg).queryByTestId("mailbox-block")).toBeNull();
    fireEvent.click(within(dlg).getByTestId("mailbox-webmail-only"));
    await waitFor(() => expect(inputs(r.bodies, "myMail.mailboxSecurity.update")).toEqual([{ id: 16, webmailOnly: true }]));
  });
});

function renderWebmail(patch?: (m: WebmailImplementation) => void, start: WebmailSessionCtx | null = mockWebmailSession("sanne")) {
  const mock = createWebmailMock();
  patch?.(mock);
  const router = buildWebmailRouter(mock);
  let session = start;
  const bodies: Array<{ path: string; input: unknown }> = [];
  const client = wm.createClient({
    links: [
      httpBatchLink({
        url: "http://mail.panel.test/api/webmail/trpc",
        transformer: superjson,
        fetch: async (url, init) => {
          const req = new Request(String(url), init as RequestInit);
          const path = new URL(req.url).pathname.replace("/api/webmail/trpc/", "");
          if (req.method === "POST") {
            const raw = JSON.parse(await req.clone().text()) as Record<string, unknown>;
            path.split(",").forEach((p, i) => bodies.push({ path: p, input: superjson.deserialize(raw[String(i)] as never) }));
          }
          const res = await fetchRequestHandler({ endpoint: "/api/webmail/trpc", req, router, createContext: ({ resHeaders }) => ({ session, ip: null, userAgent: null, resHeaders }) });
          if (path.split(",").includes("auth.login") && res.ok) session = mockWebmailSession("sanne");
          return res;
        },
      }),
    ],
  });
  const qc = makeWebmailQueryClient();
  qc.setDefaultOptions({ queries: { retry: false, staleTime: 60_000, refetchOnWindowFocus: false }, mutations: { retry: false } });
  render(
    <LocaleProvider initial="nl">
      <WebmailTRPCProvider client={client} queryClient={qc}>
        <WebmailApp />
      </WebmailTRPCProvider>
    </LocaleProvider>,
  );
  return { calls: (p: string) => bodies.filter((b) => b.path === p).map((b) => b.input) };
}

describe("Webmail-beveiliging", () => {
  it("login met 2FA: na het wachtwoord de code, foute code, goede code", async () => {
    const r = renderWebmail((m) => {
      void m.account.totpSetup({ input: { currentPassword: MOCK_WEBMAIL_PASSWORD } } as never);
      void m.account.totpEnable({ input: { code: MOCK_TOTP_CODE } } as never);
    }, null);
    fireEvent.change(await screen.findByLabelText("E-mailadres"), { target: { value: "sanne@panel.test" } });
    fireEvent.change(screen.getByTestId("webmail-login-password"), { target: { value: MOCK_WEBMAIL_PASSWORD } });
    fireEvent.click(screen.getByTestId("webmail-login-submit"));
    const code = await screen.findByTestId("webmail-login-totp");
    expect(screen.queryByTestId("webmail-login-error")).toBeNull();
    fireEvent.change(code, { target: { value: "000000" } });
    fireEvent.click(screen.getByTestId("webmail-login-submit"));
    expect((await screen.findByTestId("webmail-login-error")).textContent).toBe("Die code klopt niet. Probeer de nieuwste code.");
    fireEvent.change(code, { target: { value: MOCK_TOTP_CODE } });
    fireEvent.click(screen.getByTestId("webmail-login-submit"));
    await waitFor(() => expect(screen.queryByTestId("webmail-login-submit")).toBeNull());
    expect(r.calls("auth.login").at(-1)).toEqual({ address: "sanne@panel.test", password: MOCK_WEBMAIL_PASSWORD, totp: MOCK_TOTP_CODE });
  });

  it("instellingen: 2FA aanzetten, webmail-only met wachtwoord, app-wachtwoord aanmaken en intrekken", async () => {
    const r = renderWebmail();
    fireEvent.click(await screen.findByTestId("webmail-settings-open"));
    const dlg = await screen.findByTestId("webmail-settings");
    fireEvent.click(within(dlg).getByTestId("webmail-settings-tab-security"));
    const totp = await within(dlg).findByTestId("webmail-totp");
    fireEvent.change(within(totp).getByTestId("webmail-totp-password"), { target: { value: MOCK_WEBMAIL_PASSWORD } });
    fireEvent.click(within(totp).getByTestId("webmail-totp-setup"));
    expect((await within(totp).findByTestId("webmail-totp-secret")).textContent).toBe("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP");
    fireEvent.change(within(totp).getByTestId("webmail-totp-code"), { target: { value: "111111" } });
    fireEvent.click(within(totp).getByTestId("webmail-totp-enable"));
    expect(await within(totp).findByText("Die code klopt niet.")).toBeTruthy();
    fireEvent.change(within(totp).getByTestId("webmail-totp-code"), { target: { value: MOCK_TOTP_CODE } });
    fireEvent.click(within(totp).getByTestId("webmail-totp-enable"));
    expect(await within(totp).findByText("Aan")).toBeTruthy();

    const only = within(dlg).getByTestId("webmail-only");
    fireEvent.click(within(only).getByTestId("webmail-only-switch"));
    fireEvent.change(await within(only).findByTestId("webmail-only-password"), { target: { value: MOCK_WEBMAIL_PASSWORD } });
    fireEvent.click(within(only).getByTestId("webmail-only-confirm"));
    await waitFor(() => expect(r.calls("account.setWebmailOnly")).toEqual([{ enabled: true, currentPassword: MOCK_WEBMAIL_PASSWORD }]));
    await waitFor(() => expect(within(only).queryByTestId("webmail-only-password")).toBeNull());

    const apps = within(dlg).getByTestId("webmail-app-passwords");
    expect(within(apps).getAllByTestId("webmail-app-entry")).toHaveLength(2);
    fireEvent.change(within(apps).getByTestId("webmail-app-name"), { target: { value: "Tablet" } });
    fireEvent.change(within(apps).getByTestId("webmail-app-password"), { target: { value: "fout-fout-fout" } });
    fireEvent.click(within(apps).getByTestId("webmail-app-create"));
    expect(await within(apps).findByText("Je huidige wachtwoord klopt niet.")).toBeTruthy();
    fireEvent.change(within(apps).getByTestId("webmail-app-password"), { target: { value: MOCK_WEBMAIL_PASSWORD } });
    fireEvent.click(within(apps).getByTestId("webmail-app-create"));
    expect((await within(apps).findByTestId("webmail-app-created")).textContent).toContain("abcd-efgh-jkmn-pqrs");
    await waitFor(() => expect(within(apps).getAllByTestId("webmail-app-entry")).toHaveLength(3));
    fireEvent.click(within(apps).getByRole("button", { name: "Telefoon intrekken" }));
    await waitFor(() => expect(within(apps).getAllByTestId("webmail-app-entry")).toHaveLength(2));
    expect(within(apps).getAllByTestId("webmail-app-entry")[0]!.textContent).toContain("198.51.100.23");
  });
});
