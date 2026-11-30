// @vitest-environment jsdom
/** Inlogmethoden koppelen: de vraag na het inloggen en het overzicht in Account › Inlogmethoden. */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import type { Implementation, LoginMethods, Me } from "@panel/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginPrompt } from "@/app/_components/account/login-prompt";
import { tourVersion } from "@/app/_components/onboarding/tour-steps";
import { browserNav } from "@/app/_lib/navigate";
import { renderWithTrpc, sessionFor } from "./utils";

const nav = vi.hoisted(() => ({ path: "/", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => nav.path,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { default: AccountPage } = await import("@/app/(panel)/account/page");

afterEach(() => {
  cleanup();
  nav.path = "/";
  nav.push.mockReset();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  document.body.innerHTML = "";
});

type Acc = Record<string, unknown>;
const acc = (m: Implementation) => m.account as unknown as Acc;
const input = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const userMe = { user: { id: 2, discordId: "100000000000000002", name: "blokgenoot", avatarUrl: null }, isAdmin: false, isOwner: false, isEmergency: false, totpEnabled: false, totpVerified: true } satisfies Me;
const toursDone = (m: Implementation) => {
  acc(m).tours = () => [{ tour: "user", version: tourVersion("user"), status: "completed", updatedAt: new Date() }];
};
const methods = (over: Partial<Omit<LoginMethods, "discord">> & { discord?: Partial<LoginMethods["discord"]> }): LoginMethods => ({
  discord: { available: true, linked: false, discordId: null, unlinkBlockedBy: null, ...over.discord },
  password: over.password ?? { enabled: true, username: "blokgenoot" },
  passkeys: over.passkeys ?? 0,
  prompt: over.prompt ?? null,
});
const prompt = () => screen.findByTestId("login-prompt", {}, { timeout: 3000 });

describe("vraag na het inloggen", () => {
  it("na een login met wachtwoord: Discord koppelen; Later = deze sessie", async () => {
    let snoozed = false;
    const { bodies } = renderWithTrpc(<LoginPrompt me={userMe} />, {
      session: sessionFor("user"),
      patch: (m) => {
        toursDone(m);
        acc(m).loginMethods = () => methods({ prompt: snoozed ? null : "link_discord" });
        acc(m).dismissLoginPrompt = ({ input: i }: { input: { forever: boolean } }) => ((snoozed = !i.forever), { ok: true });
      },
    });
    const card = await prompt();
    expect(card.getAttribute("data-prompt")).toBe("link_discord");
    // Niet-blokkerend: een regio, geen modale dialoog.
    expect(card.getAttribute("role")).toBe("region");
    expect(card.getAttribute("aria-modal")).toBeNull();
    expect(within(card).getByText("Koppel Discord, dan kun je ook daarmee inloggen.")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(input(bodies, "account.dismissLoginPrompt")).toEqual([{ forever: false }]));
    expect(screen.queryByTestId("login-prompt")).toBeNull();
  });

  it("na een login met Discord: gebruikersnaam en wachtwoord aanmaken; Niet meer vragen wordt opgeslagen", async () => {
    const { bodies } = renderWithTrpc(<LoginPrompt me={userMe} />, {
      session: sessionFor("user"),
      patch: (m) => {
        toursDone(m);
        acc(m).loginMethods = () => methods({ discord: { linked: true, discordId: "100000000000000002" }, password: { enabled: false, username: null }, prompt: "create_password" });
      },
    });
    const card = await prompt();
    expect(card.getAttribute("data-prompt")).toBe("create_password");
    expect(within(card).getByText("Maak een gebruikersnaam en wachtwoord aan als reserve, voor als inloggen met Discord niet werkt.")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Niet meer vragen" }));
    await waitFor(() => expect(input(bodies, "account.dismissLoginPrompt")).toEqual([{ forever: true }]));
    expect(screen.queryByTestId("login-prompt")).toBeNull();
  });

  it("Nu doen gaat naar het formulier op de accountpagina", async () => {
    const { bodies } = renderWithTrpc(<LoginPrompt me={userMe} />, {
      session: sessionFor("user"),
      patch: (m) => {
        toursDone(m);
        acc(m).loginMethods = () => methods({ prompt: "link_discord" });
      },
    });
    fireEvent.click(within(await prompt()).getByRole("button", { name: "Nu doen" }));
    expect(nav.push).toHaveBeenCalledWith("/account?setup=discord");
    await waitFor(() => expect(input(bodies, "account.dismissLoginPrompt")).toEqual([{ forever: false }]));
  });

  it("niet tijdens de rondleiding, niet op /account of /setup, niet bij een verplichte wachtwoordwijziging, niet als de server niets vraagt", async () => {
    const withPrompt = (m: Implementation) => (acc(m).loginMethods = () => methods({ prompt: "link_discord" }));
    // Rondleiding nog niet gezien.
    renderWithTrpc(<LoginPrompt me={userMe} />, { session: sessionFor("user"), patch: (m) => (withPrompt(m), (acc(m).tours = () => [])) });
    await new Promise((r) => setTimeout(r, 1500));
    expect(screen.queryByTestId("login-prompt")).toBeNull();
    cleanup();

    // Kaart van de rondleiding staat open.
    const tour = document.createElement("div");
    tour.setAttribute("data-tour-card", "");
    document.body.appendChild(tour);
    renderWithTrpc(<LoginPrompt me={userMe} />, { session: sessionFor("user"), patch: (m) => (withPrompt(m), toursDone(m)) });
    await new Promise((r) => setTimeout(r, 1500));
    expect(screen.queryByTestId("login-prompt")).toBeNull();
    tour.remove();
    expect(await prompt()).toBeTruthy();
    cleanup();

    for (const path of ["/account", "/setup", "/invite/abc"]) {
      nav.path = path;
      renderWithTrpc(<LoginPrompt me={userMe} />, { session: sessionFor("user"), patch: (m) => (withPrompt(m), toursDone(m)) });
      await new Promise((r) => setTimeout(r, 1300));
      expect(screen.queryByTestId("login-prompt"), path).toBeNull();
      cleanup();
    }
    nav.path = "/";
    renderWithTrpc(<LoginPrompt me={{ ...userMe, passwordChangeRequired: true }} />, { session: sessionFor("user"), patch: (m) => (withPrompt(m), toursDone(m)) });
    await new Promise((r) => setTimeout(r, 1300));
    expect(screen.queryByTestId("login-prompt")).toBeNull();
    cleanup();

    // Beide methoden al aan: de server geeft prompt null.
    renderWithTrpc(<LoginPrompt me={userMe} />, { session: sessionFor("user"), patch: (m) => (toursDone(m), (acc(m).loginMethods = () => methods({ discord: { linked: true, discordId: "100000000000000002" }, prompt: null }))) });
    await new Promise((r) => setTimeout(r, 1300));
    expect(screen.queryByTestId("login-prompt")).toBeNull();
  });
});

describe("Account › Inlogmethoden", () => {
  it("overzicht: Discord gekoppeld (ontkoppelen geblokkeerd als enige methode), wachtwoord aanmaken, passkeys", async () => {
    nav.path = "/account";
    renderWithTrpc(<AccountPage />, { session: sessionFor("user") });
    const card = await screen.findByTestId("login-methods-card");
    expect(within(card).getByText("Inlogmethoden")).toBeTruthy();
    const discord = await within(card).findByTestId("method-discord");
    expect(within(discord).getByText("Gekoppeld (ID 100000000000000002)")).toBeTruthy();
    expect((within(discord).getByTestId("discord-unlink-open") as HTMLButtonElement).disabled).toBe(true);
    expect(within(discord).getByTestId("discord-unlink-blocked").textContent).toMatch(/enige manier om in te loggen/);
    expect(within(card).getByTestId("method-password").textContent).toMatch(/Niet ingesteld/);
    expect(within(card).getByTestId("method-passkeys").textContent).toMatch(/Nog geen/);

    fireEvent.click(within(card).getByRole("button", { name: "Aanmaken" }));
    expect(await screen.findByTestId("password-login-form")).toBeTruthy();
  });

  it("met een wachtwoord kan Discord ontkoppeld worden", async () => {
    nav.path = "/account";
    renderWithTrpc(<AccountPage />, {
      session: sessionFor("user"),
      patch: (m) => {
        (acc(m).setPasswordLogin as (o: unknown) => unknown)({ input: { username: "blokgenoot", password: "x".repeat(12) }, ctx: { session: sessionFor("user") } });
      },
    });
    const discord = await screen.findByTestId("method-discord");
    await waitFor(() => expect((within(discord).getByTestId("discord-unlink-open") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(discord).getByTestId("discord-unlink-open"));
    fireEvent.click(await screen.findByTestId("discord-unlink-confirm"));
    expect(await screen.findByTestId("discord-unlinked")).toBeTruthy();
    await waitFor(() => expect(within(screen.getByTestId("method-discord")).getByText("Niet gekoppeld", { selector: "p" })).toBeTruthy());
    // Zonder Discord geen (plaatshouder-)Discord-ID in de kop.
    expect(screen.queryByText("100000000000000002")).toBeNull();
  });

  it("Discord koppelen gaat naar de URL uit account.discordLinkUrl (met 2FA-code als 2FA aan staat)", async () => {
    nav.path = "/account";
    const go = vi.spyOn(browserNav, "assign").mockImplementation(() => {});
    const { bodies } = renderWithTrpc(<AccountPage />, {
      session: sessionFor("admin"),
      patch: (m) => {
        acc(m).loginMethods = () => methods({ prompt: "link_discord" });
        acc(m).discordLinkUrl = () => ({ url: "https://discord.com/oauth2/authorize?state=link.x" });
      },
    });
    fireEvent.click(await screen.findByTestId("discord-link-open"));
    const form = await screen.findByTestId("discord-link-form");
    const goBtn = within(form).getByTestId("discord-link-go") as HTMLButtonElement;
    // Admin in de mock heeft 2FA aan: eerst een code.
    expect(goBtn.disabled).toBe(true);
    fireEvent.change(within(form).getByLabelText("Code uit je authenticator-app"), { target: { value: "123456" } });
    fireEvent.click(goBtn);
    await waitFor(() => expect(go).toHaveBeenCalledWith("https://discord.com/oauth2/authorize?state=link.x"));
    expect(input(bodies, "account.discordLinkUrl")).toEqual([{ code: "123456" }]);
  });

  it("toont de uitslag van de Discord-callback en opent het koppelformulier via ?setup=discord", async () => {
    nav.path = "/account";
    window.history.replaceState(null, "", "/account?discordLink=DISCORD_ALREADY_LINKED");
    renderWithTrpc(<AccountPage />, { session: sessionFor("user"), patch: (m) => (acc(m).loginMethods = () => methods({})) });
    const res = await screen.findByTestId("discord-link-result");
    expect(res.textContent).toMatch(/hoort al bij een ander account/);
    // De parameter verdwijnt uit de adresbalk.
    expect(window.location.search).toBe("");
    cleanup();

    window.history.replaceState(null, "", "/account?setup=discord");
    renderWithTrpc(<AccountPage />, { session: sessionFor("user"), patch: (m) => (acc(m).loginMethods = () => methods({})) });
    expect(await screen.findByTestId("discord-link-form")).toBeTruthy();
  });

  it("Engels", async () => {
    renderWithTrpc(<LoginPrompt me={userMe} />, {
      session: sessionFor("user"),
      locale: "en",
      patch: (m) => {
        toursDone(m);
        acc(m).loginMethods = () => methods({ prompt: "link_discord" });
      },
    });
    const card = await prompt();
    expect(within(card).getByText("Link Discord, then you can also sign in with it.")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Don't ask again" })).toBeTruthy();
  });
});
