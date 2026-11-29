// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { Implementation } from "@panel/api";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/setup",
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
// QR-code in jsdom: geen canvas.
vi.mock("qrcode", () => ({ default: { toDataURL: async () => "data:image/png;base64,AAAA" } }));

const { SetupWizard, stepsFor } = await import("@/app/_components/setup/wizard");
const { FeaturesSettingsCard, DiscordSettingsCard } = await import("@/app/_components/setup/settings-cards");
const { MailHostForm } = await import("@/app/_components/setup/mail-host-form");
const { featureAllows } = await import("@/app/_components/setup/use-features");
const { default: LoginPage } = await import("@/app/login/page");

const assign = vi.fn();
beforeEach(() => {
  process.env.PANEL_MOCK_SETUP = "1";
  vi.stubGlobal("location", { ...window.location, assign });
});
afterEach(() => {
  cleanup();
  delete process.env.PANEL_MOCK_SETUP;
  vi.unstubAllGlobals();
  assign.mockReset();
});
const input = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("installatiewizard", () => {
  it("stappen: mail alleen als die functie aan staat", () => {
    expect(stepsFor({ mail: false })).toEqual(["code", "admin", "discord", "features", "finish"]);
    expect(stepsFor({ mail: true })).toEqual(["code", "admin", "discord", "features", "mail", "finish"]);
  });

  it("volledige doorloop: code → admin + TOTP → herstelcodes → Discord overslaan → functies → mail → afronden", async () => {
    const { bodies } = renderWithTrpc(<SetupWizard />, { session: sessionFor("admin"), locale: "en" });
    // Stap 1: setup-code
    const codeInput = await screen.findByLabelText("Setup code");
    expect(screen.getByTestId("setup-stepper").querySelector('[aria-current="step"]')?.textContent).toContain("Setup code");
    fireEvent.change(codeInput, { target: { value: "AAAA-BBBB-CCCC" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));
    expect((await screen.findByTestId("setup-code-error")).textContent).toContain("That setup code is not correct.");
    fireEvent.change(screen.getByLabelText("Setup code"), { target: { value: "abcd-efgh-jkmn" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    // Stap 2: admin-account
    await screen.findByTestId("setup-admin-step");
    expect(input(bodies, "setup.verifyCode").pop()).toEqual({ code: "ABCDEFGHJKMN" });
    const cont = screen.getByTestId("setup-admin-continue");
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "Beheer" } });
    fireEvent.change(screen.getByLabelText("Owner's Discord ID"), { target: { value: "12345" } });
    expect(screen.getByText("A Discord ID is 15–21 digits.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Owner's Discord ID"), { target: { value: " 300000000000000001 " } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "een heel lang wachtwoord" } });
    fireEvent.change(screen.getByLabelText("Repeat password"), { target: { value: "anders" } });
    expect(screen.getByText("The passwords don't match.")).toBeTruthy();
    expect((cont as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Repeat password"), { target: { value: "een heel lang wachtwoord" } });
    fireEvent.click(cont);
    // TOTP verplicht: QR + sleutel + code
    await screen.findByTestId("setup-totp-step");
    expect(screen.getByTestId("setup-totp-secret").textContent).toContain("JBSW Y3DP EHPK 3PXP");
    expect((screen.getByTestId("setup-admin-create") as HTMLButtonElement).disabled).toBe(true);
    const codeBoxes = screen.getByTestId("setup-totp-step").querySelector("#setup-totp-code") as HTMLInputElement;
    fireEvent.change(codeBoxes, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("setup-admin-create"));
    await screen.findByTestId("recovery-codes");
    expect(input(bodies, "setup.createAdmin").pop()).toEqual({ username: "beheer", password: "een heel lang wachtwoord", code: "123456", ownerDiscordId: "300000000000000001" });
    fireEvent.click(screen.getByTestId("recovery-saved"));

    // Stap 3: Discord (optioneel) — uitleg, redirect-URI, overslaan
    await screen.findByTestId("discord-form");
    expect(screen.getByTestId("discord-redirect").textContent).toContain("https://panel.test/api/auth/discord/callback");
    fireEvent.click(screen.getByTestId("setup-skip"));

    // Stap 4: functies — mail standaard uit in de wizard
    await screen.findByTestId("features-form");
    expect(screen.getByTestId("feature-mail").getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("feature-games").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByTestId("feature-mail"));
    fireEvent.click(screen.getByTestId("feature-statusPages"));
    fireEvent.click(screen.getByTestId("features-save"));
    await screen.findByTestId("mail-host-form");
    expect(input(bodies, "admin.settings.setFeatures").pop()).toMatchObject({ mail: true, statusPages: false, games: true });
    expect(screen.getByTestId("setup-stepper").querySelectorAll("li")).toHaveLength(6);

    // Stap 5: mail — overslaan mag; stap 6: overzicht
    fireEvent.click(screen.getByTestId("setup-mail-next"));
    const summary = await screen.findByTestId("setup-summary");
    expect(within(summary).getByText("not connected")).toBeTruthy();
    expect(summary.textContent).not.toContain("Status pages");
    fireEvent.click(screen.getByTestId("setup-complete"));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  }, 20_000);

  it("Discord in de wizard: testen en opslaan gaat door naar de volgende stap", async () => {
    const { bodies } = renderWithTrpc(<SetupWizard />, {
      session: sessionFor("admin"),
      locale: "en",
      patch: (m) => {
        // Admin bestaat al (in_progress).
        (m.setup as unknown as Record<string, unknown>).status = () => ({ state: "in_progress", codeVerified: false, discordConfigured: false, features: { games: true, websites: true, databases: true, backups: true, gitDeploy: true, statusPages: true, mail: false } });
      },
    });
    await screen.findByTestId("discord-form");
    fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "123456789012345678" } });
    fireEvent.change(screen.getByLabelText("Client secret"), { target: { value: "wrong-secret" } });
    fireEvent.click(screen.getByTestId("discord-test"));
    const res = await screen.findByTestId("discord-test-result");
    expect(res.textContent).toContain("rejected by Discord");
    fireEvent.change(screen.getByLabelText("Client secret"), { target: { value: "goed-secret-123" } });
    fireEvent.click(screen.getByTestId("discord-save"));
    await screen.findByTestId("features-form");
    expect(input(bodies, "admin.settings.setDiscord").pop()).toEqual({ clientId: "123456789012345678", clientSecret: "goed-secret-123" });
  });

  it("in_progress zonder admin-sessie: eerst inloggen", async () => {
    renderWithTrpc(<SetupWizard />, {
      session: sessionFor("user"),
      locale: "en",
      patch: (m) => ((m.setup as unknown as Record<string, unknown>).status = () => ({ state: "in_progress", codeVerified: false, discordConfigured: false, features: { games: true, websites: true, databases: true, backups: true, gitDeploy: true, statusPages: true, mail: false } })),
    });
    const a = await screen.findByTestId("setup-login");
    expect(a.getAttribute("href")).toBe("/login?redirectTo=%2Fsetup");
  });

  it("na voltooien: melding dat het panel al is ingesteld, zonder stappen", async () => {
    delete process.env.PANEL_MOCK_SETUP;
    renderWithTrpc(<SetupWizard />, { session: null, locale: "nl" });
    expect(await screen.findByText("Het panel is al ingesteld")).toBeTruthy();
    expect(screen.queryByTestId("setup-stepper")).toBeNull();
  });
});

describe("gedeelde instellingen", () => {
  it("functies: elke schakelaar slaat meteen op (Admin > Instellingen)", async () => {
    const { bodies } = renderWithTrpc(<FeaturesSettingsCard />, { session: sessionFor("admin"), locale: "nl" });
    const sw = await screen.findByTestId("feature-backups");
    expect(sw.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(sw);
    await waitFor(() => expect(input(bodies, "admin.settings.setFeatures").pop()).toEqual({ backups: false }));
    expect(screen.getByText("Backups")).toBeTruthy();
  });

  it("Discord-kaart: status en opslaan met behoud van het secret", async () => {
    delete process.env.PANEL_MOCK_SETUP; // gewone mock: Discord gekoppeld
    const { bodies } = renderWithTrpc(<DiscordSettingsCard />, { session: sessionFor("admin"), locale: "en" });
    expect(await screen.findByText("connected")).toBeTruthy();
    await waitFor(() => expect((screen.getByLabelText("Client ID") as HTMLInputElement).value).toBe("123456789012345678"));
    expect(screen.getByLabelText("Client secret").getAttribute("placeholder")).toBe("Saved — leave empty to keep");
    fireEvent.click(screen.getByTestId("discord-save"));
    await screen.findByTestId("discord-saved");
    expect(input(bodies, "admin.settings.setDiscord").pop()).toEqual({ clientId: "123456789012345678" });
  });

  it("mail-hostnaam: opslaan, wachten op de herstart, dan klaar", async () => {
    const onApplied = vi.fn();
    const { bodies } = renderWithTrpc(<MailHostForm restartDelayMs={0} onApplied={onApplied} />, { session: sessionFor("admin"), locale: "en" });
    const host = await screen.findByLabelText("Mail host name");
    expect((screen.getByTestId("mail-host-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(host, { target: { value: "Mail.Example.com" } });
    fireEvent.click(screen.getByTestId("mail-host-save"));
    await screen.findByTestId("mail-applied");
    expect(input(bodies, "admin.settings.setPanelEnv").pop()).toEqual({ mailHostname: "mail.example.com", mailPublicIpv4: null, mailPublicIpv6: null });
    expect(onApplied).toHaveBeenCalled();
  });

  it("servertabbladen volgen de functies", () => {
    const f = { games: false, websites: true, databases: false, backups: true, gitDeploy: false, statusPages: true, mail: false };
    expect(["players", "content", "databases", "deploy"].map((k) => featureAllows(f, k))).toEqual([false, false, false, false]);
    expect(["files", "backups", "apps", "settings"].map((k) => featureAllows(f, k))).toEqual([true, true, true, true]);
  });
});

describe("loginpagina zonder Discord", () => {
  it("toont meteen gebruikersnaam + wachtwoord en geen Discord-knop", async () => {
    renderWithTrpc(<LoginPage />, { session: null, locale: "en" });
    expect(await screen.findByTestId("password-step")).toBeTruthy();
    expect(screen.queryByTestId("discord-login")).toBeNull();
    expect(screen.queryByText(/Back to Discord/i)).toBeNull();
    expect(screen.getByTestId("emergency-link")).toBeTruthy();
  });

  it("met Discord: de gewone knop", async () => {
    delete process.env.PANEL_MOCK_SETUP;
    renderWithTrpc(<LoginPage />, { session: null, locale: "en", patch: (m: Implementation) => void m });
    expect(await screen.findByTestId("discord-login")).toBeTruthy();
  });
});
