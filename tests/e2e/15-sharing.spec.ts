/**
 * Delen: de eigenaar nodigt per e-mail iemand zonder account uit voor zijn website en gameserver (Server › Gebruikers);
 * de ontvanger maakt met de link uit de mail een account en komt op de server uit; de link werkt één keer. Daarna
 * (alleen als eigen DNS aan staat) een zone delen met alleen-lezen. Draait tegen het echte panel (zie run.sh); mail via
 * een nep-SMTP-server.
 */
import type { Page } from "@playwright/test";
import { waitFor } from "../integration/helpers";
import { decodeQp, startFakeSmtp } from "./fakes";
import { need } from "./state";
import { adminSession, asUser, expect, test } from "./support";

test.describe.configure({ mode: "serial" });

const run = Date.now().toString(36);
const PW = "een lang e2e-wachtwoord";
let smtp: Awaited<ReturnType<typeof startFakeSmtp>> | null = null;

test.beforeAll(async () => {
  smtp = await startFakeSmtp();
  const admin = await adminSession();
  await admin.api.admin.smtp.set.mutate({ host: "127.0.0.1", port: smtp.port, security: "none", username: null, password: null, from: "panel@panel.test", fromName: "E2E Panel" });
});
test.afterAll(async () => {
  await smtp?.close();
});

/** Pad van de uitnodigingslink uit de laatste mail aan `to` (de host in de mail hoeft niet die van de testbrowser te zijn). */
async function invitePath(to: string): Promise<string> {
  const mail = await waitFor("invite mail", async () => [...smtp!.mails].reverse().find((m) => m.to.join(",").includes(to)), 20_000, 250);
  const link = decodeQp(mail.data).match(/https?:\/\/[^\s"'<>]+\/invite\/r\/[A-Za-z0-9_-]+/)?.[0];
  expect(link, "link in de mail").toBeTruthy();
  return new URL(link!).pathname;
}

async function inviteByEmail(page: Page, uuid: string, email: string) {
  await page.goto(`/servers/${uuid}/users`);
  await page.getByLabel("Discord ID, username or e-mail address").fill(email);
  await page.getByRole("button", { name: "Send invitation" }).click();
  await expect(page.getByTestId("invite-sent")).toContainText(email);
  await expect(page.getByTestId("pending-invites")).toContainText(email);
}

for (const kind of ["site", "game"] as const) {
  test(`${kind}: uitnodigen per e-mail, account maken met de link, subuser; de link werkt één keer`, async ({ page, context }) => {
    const uuid = need(kind);
    const email = `e2e-${kind}-${run}@example.test`;
    await asUser(context);
    await inviteByEmail(page, uuid, email);
    const path = await invitePath(email);

    await context.clearCookies();
    await page.goto(path);
    await expect(page.getByTestId("rinvite")).toContainText(kind === "site" ? "website" : "game server");
    const username = `e2e.${kind}.${run}`;
    await page.getByLabel("Username", { exact: true }).fill(username);
    await page.getByLabel("Password", { exact: true }).fill(PW);
    await page.getByLabel("Repeat password").fill(PW);
    await page.getByTestId("rinvite-create").click();
    await expect(page).toHaveURL(new RegExp(`/servers/${uuid}`), { timeout: 30_000 });

    // Eenmalig.
    await context.clearCookies();
    await page.goto(path);
    await expect(page.getByTestId("rinvite-invalid")).toBeVisible();

    // De eigenaar ziet de nieuwe gebruiker in de lijst, niet meer als uitnodiging.
    await asUser(context);
    await page.goto(`/servers/${uuid}/users`);
    await expect(page.getByTestId("subuser-row").filter({ hasText: username })).toBeVisible();
    await expect(page.getByTestId("pending-invites")).toHaveCount(0);
  });
}

test("zone delen: alleen lezen, het lid ziet hem in zijn DNS-lijst en kan stoppen", async ({ page, context }) => {
  const admin = await adminSession();
  const status = await admin.api.dns.status.query().catch(() => null);
  test.skip(!status?.enabled, "eigen DNS staat uit in deze omgeving");
  const owner = await asUser(context);
  const zoneName = `e2e-${run}.test`;
  const zone = await admin.api.dns.zones.create.mutate({ name: zoneName, ownerUserId: (await owner.api.auth.me.query())!.user.id });
  const email = `e2e-zone-${run}@example.test`;
  await page.goto(`/dns/${zone.id}`);
  await page.getByRole("tab", { name: /Share/ }).click();
  await page.getByLabel("Discord ID, username or e-mail address").fill(email);
  await page.getByLabel("Role").selectOption("read");
  await page.getByTestId("dns-share-add").click();
  await expect(page.getByTestId("dns-share-sent")).toContainText(email);
  const path = await invitePath(email);

  await context.clearCookies();
  await page.goto(path);
  await page.getByLabel("Username", { exact: true }).fill(`e2e.zone.${run}`);
  await page.getByLabel("Password", { exact: true }).fill(PW);
  await page.getByLabel("Repeat password").fill(PW);
  await page.getByTestId("rinvite-create").click();
  await expect(page).toHaveURL(new RegExp(`/dns/${zone.id}`), { timeout: 30_000 });
  await expect(page.getByTestId("dns-zone-shared")).toBeVisible();
  await page.goto("/dns");
  await expect(page.getByText(zoneName)).toBeVisible();
  await page.goto(`/dns/${zone.id}`);
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("dns-zone-leave").click();
  await expect(page).toHaveURL(/\/dns$/);
  await admin.api.dns.zones.delete.mutate({ id: zone.id });
});
