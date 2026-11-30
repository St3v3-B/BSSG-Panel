/**
 * Rondleiding bij het eerste gebruik (één keer, per gebruiker in de database, opnieuw starten) en de wizard
 * "Nieuwe Minecraft-server" (stappen, validatie, aanmaken, console met de installatie).
 */
import { login } from "../integration/helpers";
import { adminSession, asAdmin, expect, freePorts, setSession, test } from "./support";

const NEWBIE = { id: "200000000000000131", name: "nieuweling" };

test("tour: shows once, is stored per user (also on another device) and can be restarted", async ({ page, browser, context }) => {
  const s = await login(NEWBIE.id, NEWBIE.name);
  await s.api.account.resetTour.mutate({});
  await setSession(context, s.cookie);
  await page.goto("/");
  const card = page.getByTestId("tour-card");
  await expect(card).toBeVisible();
  await expect(card.getByRole("heading", { name: "Welcome" })).toBeVisible();
  await card.getByRole("button", { name: "Next" }).click();
  await expect(page.getByTestId("tour")).toHaveAttribute("data-step", "servers");
  await expect(page.getByTestId("tour-spotlight")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("tour")).toBeHidden();
  // Opslaan gebeurt op de achtergrond na Escape: wachten tot het in de database staat.
  await expect.poll(async () => (await s.api.account.tours.query()).find((p) => p.tour === "user")?.status).toBe("skipped");

  await page.reload();
  await page.waitForLoadState("networkidle").catch(() => {});
  await page.waitForTimeout(1500);
  await expect(page.getByTestId("tour")).toBeHidden();

  // Ander apparaat: nieuwe browsercontext zonder localStorage, zelfde account.
  const other = await browser.newContext({ baseURL: new URL(page.url()).origin });
  await setSession(other, s.cookie);
  const p2 = await other.newPage();
  await p2.goto("/");
  await p2.waitForLoadState("networkidle").catch(() => {});
  await p2.waitForTimeout(1500);
  await expect(p2.getByTestId("tour")).toBeHidden();
  await other.close();

  // Opnieuw via de accountpagina.
  await page.goto("/account");
  await page.getByTestId("tour-restart").click();
  await expect(page.getByTestId("tour-card")).toBeVisible();
  await expect(page.getByTestId("tour")).toHaveAttribute("data-step", "welcome");
  await page.getByTestId("tour-skip").click();
});

test("tour: admin part in Admin, separate from the Panel part; restart from the command palette", async ({ page, context }) => {
  const s = await asAdmin(context);
  await s.api.account.resetTour.mutate({ tour: "admin" });
  await page.goto("/admin");
  await expect(page.getByTestId("tour")).toHaveAttribute("data-tour-id", "admin");
  await page.getByTestId("tour-next").click();
  await expect(page.getByTestId("tour")).toHaveAttribute("data-step", "nodes");
  await page.getByTestId("tour-skip").click();
  await expect.poll(async () => (await s.api.account.tours.query()).find((p) => p.tour === "admin")?.status).toBe("skipped");
  const tours = await s.api.account.tours.query();
  expect(tours.find((p) => p.tour === "admin")?.status).toBe("skipped");
  expect(tours.find((p) => p.tour === "user")?.version).toBe(1000); // Panel-deel onaangeroerd

  await page.getByTestId("palette-open").filter({ visible: true }).first().click();
  await page.getByTestId("palette-input").fill("Restart Admin tour");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("tour")).toHaveAttribute("data-tour-id", "admin");
  await page.keyboard.press("Escape");
});

test("wizard: new Paper server via the steps, then the console with the installation", async ({ page, context }) => {
  const admin = await adminSession();
  const node = (await admin.api.admin.nodes.list.query()).find((n) => n.isLocal)!;
  const [port] = await freePorts(1);
  await admin.api.admin.allocations.create.mutate({ nodeId: node.id, ip: "127.0.0.1", ports: String(port) });
  await asAdmin(context);

  await page.goto("/");
  await page.getByTestId("new-server").click();
  await expect(page).toHaveURL(/\/servers\/new$/);
  await page.getByTestId("new-minecraft").click();
  await expect(page).toHaveURL(/\/servers\/new\/minecraft/);
  const next = page.getByTestId("wizard-next");
  // Zonder keuze niet verder.
  await next.click();
  await expect(page.getByTestId("wizard-heading")).toHaveText("Type");
  await page.getByTestId("kind-paper").click();
  await next.click();
  await expect(page.getByTestId("wizard-heading")).toHaveText("Version");
  await expect(page.getByTestId("version-select")).toBeVisible();
  await next.click();
  await next.click();
  await expect(page.getByText("Enter a name.")).toBeVisible();
  await page.getByLabel("Server name").fill("Wizard Paper");
  // Refresh: de staat blijft.
  await page.reload();
  await expect(page.getByLabel("Server name")).toHaveValue("Wizard Paper");
  await next.click();
  await page.getByLabel(/^Memory( \(.*\))?$/).fill("1024");
  await page.getByLabel("CPU (%)").fill("100");
  await page.getByLabel(/^Disk( \(.*\))?$/).fill("2048");
  await next.click();
  await page.getByLabel("Port").selectOption({ label: `127.0.0.1:${port}` });
  await next.click();
  await next.click();
  await expect(page.getByText("You have to accept the EULA to run a Minecraft server.")).toBeVisible();
  await page.getByTestId("opt-eula").check();
  await next.click();
  await expect(page.getByTestId("wizard-summary")).toContainText("Wizard Paper");
  await page.getByTestId("wizard-create").click();
  await expect(page).toHaveURL(/\/servers\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  const uuid = page.url().match(/servers\/([0-9a-f-]{36})/)![1]!;
  try {
    await expect(page.getByRole("heading", { name: "Wizard Paper" })).toBeVisible();
    await expect(page.locator(".xterm")).toBeVisible();
    const d = await admin.api.servers.get.query({ uuid });
    expect(d.templateSlug).toBe("paper");
    expect(d.limits).toMatchObject({ ramMb: 1024, cpuPct: 100, diskMb: 2048 });
    expect(d.primaryAddress).toBe(`127.0.0.1:${port}`);
  } finally {
    // Geen Minecraft laten draaien (geheugen op de testmachine).
    await admin.api.admin.servers.delete.mutate({ uuid }).catch(() => {});
  }
});
