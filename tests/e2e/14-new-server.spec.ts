/**
 * "Nieuwe server" zoals een gebruiker met quotum het aanklikt: keuzescherm, wizard voor een statische website met
 * domein, de serverpagina met de vervolgstappen, en daarna de site weer verwijderen (quotum komt vrij).
 */
import { login } from "../integration/helpers";
import { adminSession, asUser, expect, test } from "./support";

test.describe.configure({ mode: "serial" });

const SITE_USER = { id: "200000000000000141", name: "sitebouwer" };
const NAME = "E2E wizard site";
const HOST = "wizard-site.test";

test.beforeAll(async () => {
  const admin = await adminSession();
  const u = await login(SITE_USER.id, SITE_USER.name);
  const id = (await u.api.auth.me.query())!.user.id;
  await admin.api.admin.users.setQuota.mutate({ id, maxRamMb: 1024, maxDiskMb: 4096, maxCpuPct: 200, maxServers: 1, maxDatabases: 0, templateIds: null, nodeIds: null, maxPortsPerServer: 1 });
});

test("new server: choice screen, static website wizard with a domain, then the website page", async ({ page, context }) => {
  await asUser(context, SITE_USER.id, SITE_USER.name);
  await page.goto("/");
  await page.getByTestId("new-server").click();
  await expect(page).toHaveURL(/\/servers\/new$/);
  const chooser = page.getByTestId("server-chooser");
  await expect(chooser.getByTestId("category-web")).toBeVisible();
  await expect(chooser.getByTestId("new-minecraft")).toBeVisible();
  // Zonder databases in het quotum: geen WordPress/Nextcloud, wel Grav.
  await expect(chooser.getByTestId("choice-app-wordpress")).toHaveCount(0);
  await expect(chooser.getByTestId("choice-app-grav")).toBeVisible();

  await chooser.getByTestId("choice-static").click();
  await expect(page).toHaveURL(/\/servers\/new\/static$/);
  const next = page.getByTestId("wizard-next");
  const heading = page.getByTestId("wizard-heading");
  await next.click();
  await expect(page.getByText("Enter a name.")).toBeVisible();
  await page.getByLabel("Server name").fill(NAME);
  // Refresh: de staat blijft.
  await page.reload();
  await expect(page.getByLabel("Server name")).toHaveValue(NAME);
  await next.click();
  await expect(heading).toHaveText("Resources");
  await page.getByLabel(/^Memory( \(.*\))?$/).fill("256");
  await page.getByLabel("CPU (%)").fill("100");
  await page.getByLabel(/^Disk( \(.*\))?$/).fill("512");
  await next.click();
  await expect(heading).toHaveText("Node and ports");
  await next.click();
  await expect(heading).toHaveText("Domain");
  await page.getByTestId("opt-domain").check();
  await page.getByLabel("Domain", { exact: true }).fill(HOST);
  await next.click();
  await expect(heading).toHaveText("Summary");
  await expect(page.getByTestId("wizard-summary")).toContainText(NAME);
  await expect(page.getByTestId("wizard-summary")).toContainText(HOST);
  await page.getByTestId("wizard-create").click();

  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: NAME })).toBeVisible();
  const follow = page.getByTestId("wizard-follow-up");
  await expect(follow).toBeVisible();
  await expect(follow.getByTestId("follow-up-domain")).toHaveAttribute("data-state", "done");
  await expect(follow.getByTestId("domain-verification")).toBeVisible({ timeout: 30_000 });

  await page.goto(`${page.url()}/domains`);
  await expect(page.getByTestId("domain-card").filter({ hasText: HOST }).first()).toBeVisible();
  await expect(page.getByTestId("domain-card").filter({ hasText: `www.${HOST}` }).first()).toBeVisible();
});

test("new server: the quota is full, then the website is deleted and the quota is free again", async ({ page, context }) => {
  await asUser(context, SITE_USER.id, SITE_USER.name);
  await page.goto("/servers/new");
  await expect(page.getByTestId("chooser-quota-full")).toBeVisible();

  await page.goto("/");
  await page.getByText(NAME).first().click();
  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]{36}/);
  const uuid = page.url().match(/servers\/([0-9a-f-]{36})/)![1]!;
  await page.goto(`/servers/${uuid}/settings`);
  const del = page.getByTestId("delete-own");
  await del.getByLabel(`Type "${NAME}" to confirm`).fill(NAME);
  await del.getByRole("button", { name: "Delete this server" }).click();
  await expect(page).toHaveURL(/localhost:\d+\/$/, { timeout: 60_000 });
  await expect(page.getByText(NAME)).toHaveCount(0);
  await page.goto("/servers/new");
  await expect(page.getByTestId("server-chooser")).toBeVisible();
  await expect(page.getByTestId("chooser-quota-full")).toHaveCount(0);
});
