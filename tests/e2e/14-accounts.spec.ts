/**
 * Accounts aanmaken in Beheer › Gebruikers › Nieuwe gebruiker: uitnodigingslink (gebruiker en admin met TOTP) en
 * tijdelijk wachtwoord met verplichte wijziging. Draait tegen het echte panel (zie run.sh).
 */
import type { Page } from "@playwright/test";
import { totp } from "../integration/helpers";
import { asAdmin, expect, test } from "./support";

test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);
const PW = "een lang e2e-wachtwoord";

async function createAccount(page: Page, o: { username: string; name: string; admin?: boolean; temporary?: boolean }) {
  await page.goto("/admin/users");
  await page.getByTestId("new-user-button").click();
  await expect(page).toHaveURL(/\/admin\/users\/new$/);
  await page.getByLabel("Username", { exact: true }).fill(o.username);
  await page.getByLabel("Display name").fill(o.name);
  if (o.admin) await page.getByTestId("nu-role-admin").check();
  if (o.temporary) await page.getByTestId("nu-access-password").check();
  await page.getByTestId("nu-submit").click();
  await expect(page.getByTestId("new-user-result")).toBeVisible();
}

async function passwordLogin(page: Page, username: string, password: string) {
  await page.goto("/login");
  const link = page.getByTestId("password-link");
  const field = page.getByLabel("Username");
  await expect(field.or(link)).toBeVisible();
  if (await link.isVisible()) await link.click();
  await field.fill(username);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/** Pad van de uitnodigingslink (de host in PANEL_URL hoeft niet die van de testbrowser te zijn). */
async function invitePath(page: Page): Promise<string> {
  const url = (await page.getByTestId("invite-url").textContent())!.trim();
  return new URL(url).pathname;
}

test("uitnodiging: nieuwe gebruiker kiest zelf een wachtwoord; de link werkt één keer", async ({ page, context }) => {
  await asAdmin(context);
  const username = `e2e.inv.${run}`;
  await createAccount(page, { username, name: "E2E Uitgenodigd" });
  const path = await invitePath(page);
  await page.goto("/admin/users");
  await page.getByPlaceholder(/Search/).fill(username);
  await expect(page.getByTestId("user-invite-badge")).toBeVisible();

  await context.clearCookies();
  await page.goto(path);
  await expect(page.getByTestId("invite-username")).toHaveValue(username);
  await page.getByLabel("Password", { exact: true }).fill(PW);
  await page.getByLabel("Repeat password").fill(PW);
  await page.getByTestId("invite-next").click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "My servers" })).toBeVisible();

  // Eenmalig: dezelfde link opnieuw geeft de neutrale melding.
  await context.clearCookies();
  await page.goto(path);
  await expect(page.getByTestId("invite-invalid")).toBeVisible();

  // Met het gekozen wachtwoord inloggen.
  await passwordLogin(page, username, PW);
  await expect(page.getByRole("heading", { name: "My servers" })).toBeVisible();
});

test("ongeldige uitnodigingslink lekt niets en werkt zonder sessie", async ({ page, context }) => {
  await context.clearCookies();
  await page.goto("/invite/dit-token-bestaat-echt-niet-0123456789");
  await expect(page.getByTestId("invite-invalid")).toBeVisible();
  await expect(page).toHaveURL(/\/invite\//);
});

test("tijdelijk wachtwoord: eerst wijzigen, daarna het panel", async ({ page, context }) => {
  await asAdmin(context);
  const username = `e2e.tmp.${run}`;
  await createAccount(page, { username, name: "E2E Tijdelijk", temporary: true });
  const password = (await page.getByTestId("temp-password").textContent())!.trim();
  expect(password.length).toBeGreaterThanOrEqual(12);

  await context.clearCookies();
  await passwordLogin(page, username, password);
  await expect(page.getByTestId("change-password-step")).toBeVisible();
  // Rechtstreeks naar een panelpagina gaat terug naar de wijziging.
  await page.goto("/account");
  await expect(page.getByTestId("change-password-step")).toBeVisible();
  // Na herladen vraagt de stap ook het tijdelijke wachtwoord.
  await page.getByLabel("Temporary password").fill(password);
  await page.getByLabel("New password", { exact: true }).fill(PW);
  await page.getByLabel("Repeat new password").fill(PW);
  await page.getByTestId("change-password-submit").click();
  await expect(page).toHaveURL(/\/account$/);
});

test("admin-uitnodiging: TOTP instellen, herstelcodes, dan Beheer", async ({ page, context }) => {
  await asAdmin(context);
  const username = `e2e.adm.${run}`;
  await createAccount(page, { username, name: "E2E Admin", admin: true });
  const path = await invitePath(page);

  await context.clearCookies();
  await page.goto(path);
  await page.getByLabel("Password", { exact: true }).fill(PW);
  await page.getByLabel("Repeat password").fill(PW);
  await page.getByTestId("invite-next").click();
  const secret = (await page.getByTestId("invite-totp-secret").textContent())!.replace(/\s+/g, "");
  await page.getByLabel("6-digit code").fill(totp(secret));
  await page.getByTestId("invite-accept").click();
  await expect(page.getByTestId("recovery-codes")).toBeVisible();
  await page.getByTestId("recovery-saved").click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto("/admin/users");
  await expect(page.getByTestId("users-admin")).toBeVisible();
  await expect(page.getByTestId("admin-totp-required")).toHaveCount(0);
});
