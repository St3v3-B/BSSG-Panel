// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminUser, Implementation, Me } from "@panel/api";
import { decideGate } from "@/app/_lib/auth-routing";
import { renderWithTrpc, sessionFor } from "./utils";

const nav = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
  usePathname: () => "/login",
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));

const { NewUserForm } = await import("@/app/_components/admin/new-user");
const { UsersAdmin } = await import("@/app/_components/admin/users");
const { UserDetail } = await import("@/app/_components/admin/user-detail");
const { InviteAccept } = await import("@/app/_components/admin/invite-accept");
const { default: LoginPage } = await import("@/app/login/page");

afterEach(() => {
  cleanup();
  nav.replace.mockReset();
});

const admin = { session: sessionFor("admin"), locale: "en" as const };
const input = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

describe("Beheer › Gebruikers › Nieuwe gebruiker", () => {
  it("uitnodiging (standaard): stuurt de gegevens en toont de link één keer", async () => {
    const { bodies } = renderWithTrpc(<NewUserForm />, admin);
    const submit = (await screen.findByTestId("nu-submit")) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "Nieuwe.Gebruiker" } });
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Nieuwe Gebruiker" } });
    fireEvent.change(screen.getByLabelText("E-mail address (optional)"), { target: { value: "nieuw@panel.test" } });
    expect((screen.getByTestId("nu-access-invite") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByTestId("nu-quota"));
    fireEvent.change(screen.getByLabelText("Servers"), { target: { value: "3" } });
    fireEvent.click(submit);
    await waitFor(() => expect(input(bodies, "admin.users.createAccount")[0]).toMatchObject({ username: "nieuwe.gebruiker", displayName: "Nieuwe Gebruiker", email: "nieuw@panel.test", role: "user", access: "invite", quota: { maxServers: 3 } }));
    const res = await screen.findByTestId("new-user-result");
    expect(within(res).getByTestId("invite-url").textContent).toMatch(/\/invite\/mock-invite-/);
    expect(within(res).getByRole("link", { name: "Open user" })).toBeTruthy();
  });

  it("admin met tijdelijk wachtwoord: waarschuwing, wachtwoord één keer en de TOTP-plicht", async () => {
    const { bodies } = renderWithTrpc(<NewUserForm />, admin);
    fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "beheer.twee" } });
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Beheer Twee" } });
    fireEvent.click(screen.getByTestId("nu-role-admin"));
    expect(screen.getByTestId("nu-admin-warning")).toBeTruthy();
    fireEvent.click(screen.getByTestId("nu-access-password"));
    expect(screen.queryByTestId("nu-send-email")).toBeNull();
    fireEvent.click(screen.getByTestId("nu-submit"));
    await waitFor(() => expect(input(bodies, "admin.users.createAccount")[0]).toMatchObject({ role: "admin", access: "password", sendEmail: false }));
    expect((await screen.findByTestId("temp-password")).textContent).toContain("mock-Tijdelijk-1234");
    expect(screen.getByText(/must set up two-factor authentication/)).toBeTruthy();
  });

  it("ongeldige gebruikersnaam of Discord-ID: knop uit en uitleg", async () => {
    renderWithTrpc(<NewUserForm />, admin);
    fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "x" } });
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "X" } });
    expect(screen.getByText(/Use 3-32 characters/)).toBeTruthy();
    expect((screen.getByTestId("nu-submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "goede.naam" } });
    fireEvent.change(screen.getByLabelText("Discord ID (optional)"), { target: { value: "123" } });
    expect(screen.getByText(/15 to 21 digits/)).toBeTruthy();
    expect((screen.getByTestId("nu-submit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("zonder SMTP kan de link niet per e-mail", async () => {
    renderWithTrpc(<NewUserForm />, admin);
    fireEvent.change(await screen.findByLabelText("E-mail address (optional)"), { target: { value: "a@panel.test" } });
    await waitFor(() => expect((screen.getByTestId("nu-send-email") as HTMLInputElement).disabled).toBe(true));
    expect(screen.getByText(/E-mail is not set up/)).toBeTruthy();
  });

  it("toont de fout van de server (gebruikersnaam bezet)", async () => {
    renderWithTrpc(<NewUserForm />, {
      ...admin,
      patch: (m) => {
        (m.admin.users as Mutable<typeof m.admin.users>).createAccount = async () => {
          const { TRPCError } = await import("@trpc/server");
          throw new TRPCError({ code: "CONFLICT", message: "USERNAME_TAKEN" });
        };
      },
    });
    fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "bezet" } });
    fireEvent.change(screen.getByLabelText("Display name"), { target: { value: "Bezet" } });
    fireEvent.click(screen.getByTestId("nu-submit"));
    expect(await screen.findByText(/already taken/)).toBeTruthy();
  });
});

describe("gebruikerslijst", () => {
  it("toont rol, inlogmethodes, open uitnodiging en verplichte wijziging", async () => {
    const extra = (u: Partial<AdminUser>): AdminUser => ({
      id: 77, discordId: "000000000000000", name: "Zonder Discord", avatarUrl: null, blocked: false, isAdmin: true, totpEnabled: false, createdAt: new Date(), lastLoginAt: null, serverCount: 0,
      passwordLogin: false, loginUsername: "zonder.discord", hasDiscord: false, passkeyCount: 0, isOwner: false, email: null, inviteExpiresAt: new Date(Date.now() + 3_600_000), passwordChangeRequired: false, dns: null, ...u,
    });
    renderWithTrpc(<UsersAdmin />, {
      ...admin,
      patch: (m) => {
        (m.admin.users as Mutable<typeof m.admin.users>).list = () => ({ items: [extra({}), extra({ id: 78, name: "Tijdelijk", isAdmin: false, passwordLogin: true, inviteExpiresAt: null, passwordChangeRequired: true, passkeyCount: 2 })], nextCursor: null });
      },
    });
    const rows = await screen.findAllByTestId("user-row");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByTestId("user-role").textContent).toBe("Admin");
    expect(within(rows[0]!).getByText("zonder.discord")).toBeTruthy();
    expect(within(rows[0]!).queryByText("000000000000000")).toBeNull();
    expect(within(rows[0]!).getByTestId("user-invite-badge")).toBeTruthy();
    expect(within(rows[0]!).getByTestId("user-login-methods").textContent).toContain("none yet");
    expect(within(rows[1]!).getByTestId("user-role").textContent).toBe("User");
    expect(within(rows[1]!).getByTestId("user-must-change-badge")).toBeTruthy();
    expect(within(rows[1]!).getByTestId("user-login-methods").textContent).toMatch(/Password.*2 passkeys/);
    expect(screen.getByTestId("new-user-button").getAttribute("href")).toBe("/admin/users/new");
  });
});

describe("gebruikerspagina: toegang en rol", () => {
  it("nieuwe uitnodigingslink en tijdelijk wachtwoord (met bevestiging)", async () => {
    const { bodies } = renderWithTrpc(<UserDetail id={2} />, admin);
    const section = await screen.findByTestId("user-access");
    // Gebruiker zonder loginnaam: eerst een naam kiezen.
    const btn = within(section).getByTestId("ua-invite") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.change(within(section).getByLabelText("New username"), { target: { value: "blok.genoot" } });
    fireEvent.click(btn);
    await waitFor(() => expect(input(bodies, "admin.users.invite")[0]).toEqual({ id: 2, username: "blok.genoot", sendEmail: false }));
    expect((await within(section).findByTestId("invite-url")).textContent).toMatch(/\/invite\//);
    fireEvent.click(await within(section).findByTestId("ua-temp"));
    expect(within(section).getByTestId("ua-temp-confirm").textContent).toMatch(/signs the user out everywhere/);
    fireEvent.click(within(within(section).getByTestId("ua-temp-confirm")).getByRole("button", { name: "Temporary password" }));
    expect((await within(section).findByTestId("temp-password")).textContent).toContain("mock-Tijdelijk-1234");
  });

  it("admin maken via setAdmin, met de uitleg over de melding", async () => {
    const { bodies } = renderWithTrpc(<UserDetail id={2} />, admin);
    fireEvent.click(await screen.findByTestId("user-admin-toggle"));
    expect(screen.getByTestId("user-confirm").textContent).toMatch(/All admins get a notification/);
    fireEvent.click(within(screen.getByTestId("user-confirm")).getByRole("button", { name: /Make admin/ }));
    await waitFor(() => expect(input(bodies, "admin.users.setAdmin")[0]).toEqual({ id: 2, admin: true }));
  });

  it("toont de serverfout LAST_ADMIN vertaald", async () => {
    renderWithTrpc(<UserDetail id={1} />, {
      ...admin,
      patch: (m) => {
        const get = m.admin.users.get;
        (m.admin.users as Mutable<typeof m.admin.users>).get = async (o) => ({ ...(await get(o)), isOwner: false, isAdmin: true });
        (m.admin.users as Mutable<typeof m.admin.users>).setAdmin = async () => {
          const { TRPCError } = await import("@trpc/server");
          throw new TRPCError({ code: "FORBIDDEN", message: "LAST_ADMIN" });
        };
      },
    });
    fireEvent.click(await screen.findByTestId("user-admin-toggle"));
    expect(screen.getByTestId("user-confirm").textContent).toMatch(/your own admin right|Remove the admin right/);
    fireEvent.click(within(screen.getByTestId("user-confirm")).getByRole("button", { name: /Remove admin right/ }));
    expect(await screen.findByText(/last active admin/)).toBeTruthy();
  });
});

describe("uitnodigingspagina (zonder sessie)", () => {
  it("ongeldig token: één neutrale melding, geen details", async () => {
    const { calls } = renderWithTrpc(<InviteAccept token="kort" />, { session: null, locale: "en" });
    expect(await screen.findByTestId("invite-invalid")).toBeTruthy();
    expect(calls.some((c) => c.includes("inviteInfo"))).toBe(false);
    cleanup();
    renderWithTrpc(<InviteAccept token="onbekend-token-0123456789abcdef" />, { session: null, locale: "en" });
    expect((await screen.findByTestId("invite-invalid")).textContent).toMatch(/unknown, already used, revoked or expired/);
  });

  it("gebruiker: wachtwoord kiezen en accepteren", async () => {
    const assign = vi.fn();
    const orig = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...orig, assign } });
    try {
      const { bodies } = renderWithTrpc(<InviteAccept token="mock-invite-user-abcdefghijkl" />, { session: null, locale: "en" });
      expect(((await screen.findByTestId("invite-username")) as HTMLInputElement).value).toBe("nieuwe.gebruiker");
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "een lang wachtwoord" } });
      fireEvent.change(screen.getByLabelText("Repeat password"), { target: { value: "een ander wachtwoord" } });
      expect(screen.getByText("The passwords are not the same.")).toBeTruthy();
      expect((screen.getByTestId("invite-next") as HTMLButtonElement).disabled).toBe(true);
      fireEvent.change(screen.getByLabelText("Repeat password"), { target: { value: "een lang wachtwoord" } });
      fireEvent.click(screen.getByTestId("invite-next"));
      await waitFor(() => expect(input(bodies, "auth.acceptInvite")[0]).toEqual({ token: "mock-invite-user-abcdefghijkl", password: "een lang wachtwoord" }));
      await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: orig });
    }
  });

  it("admin: TOTP instellen, code, herstelcodes", async () => {
    const { bodies } = renderWithTrpc(<InviteAccept token="mock-invite-admin-abcdefghijkl" />, { session: null, locale: "en" });
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "een lang wachtwoord" } });
    fireEvent.change(screen.getByLabelText("Repeat password"), { target: { value: "een lang wachtwoord" } });
    expect(screen.getByTestId("invite-next").textContent).toContain("Next");
    fireEvent.click(screen.getByTestId("invite-next"));
    expect(await screen.findByTestId("invite-totp-secret")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("6-digit code"), { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("invite-accept"));
    await waitFor(() => expect(input(bodies, "auth.acceptInvite")[0]).toEqual({ token: "mock-invite-admin-abcdefghijkl", password: "een lang wachtwoord", code: "123456" }));
    expect(await screen.findByTestId("recovery-codes")).toBeTruthy();
  });
});

describe("verplichte wachtwoordwijziging", () => {
  const meWith = (patch: Partial<Me>) => (m: Implementation) => {
    (m.auth as Mutable<typeof m.auth>).me = () => ({ user: { id: 2, discordId: "100000000000000002", name: "Tijdelijk", avatarUrl: null }, isAdmin: false, isOwner: false, isEmergency: false, totpEnabled: false, totpVerified: true, passwordChangeRequired: true, ...patch });
  };

  it("de loginpagina vraagt eerst een nieuw wachtwoord", async () => {
    const { bodies } = renderWithTrpc(<LoginPage />, { session: sessionFor("user"), patch: meWith({}), locale: "en" });
    expect(await screen.findByTestId("change-password-step")).toBeTruthy();
    expect(nav.replace).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Temporary password"), { target: { value: "tijdelijk-wachtwoord" } });
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "tijdelijk-wachtwoord" } });
    fireEvent.change(screen.getByLabelText("Repeat new password"), { target: { value: "tijdelijk-wachtwoord" } });
    // Zelfde als het tijdelijke: niet toegestaan.
    expect((screen.getByTestId("change-password-submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "mijn eigen wachtwoord" } });
    fireEvent.change(screen.getByLabelText("Repeat new password"), { target: { value: "mijn eigen wachtwoord" } });
    fireEvent.click(screen.getByTestId("change-password-submit"));
    await waitFor(() => expect(input(bodies, "auth.changeRequiredPassword")[0]).toEqual({ currentPassword: "tijdelijk-wachtwoord", newPassword: "mijn eigen wachtwoord" }));
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/"));
  });

  it("de routebeveiliging stuurt een sessie met tijdelijk wachtwoord naar /login", () => {
    const me = { user: { id: 2, discordId: "1".repeat(17), name: "x", avatarUrl: null }, isAdmin: true, isOwner: false, isEmergency: false, totpEnabled: false, totpVerified: true };
    expect(decideGate({ pathname: "/admin", me: { ...me, passwordChangeRequired: true } })).toEqual({ kind: "redirect", to: "/login?redirectTo=%2Fadmin" });
    expect(decideGate({ pathname: "/", me, accountError: { blocked: false, totpPending: false, unauthorized: false, passwordChange: true } })).toEqual({ kind: "redirect", to: "/login" });
    expect(decideGate({ pathname: "/", me })).toEqual({ kind: "ok" });
  });
});
