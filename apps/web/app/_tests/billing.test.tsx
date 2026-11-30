// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { TRPCError } from "@trpc/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Implementation } from "@panel/api";
import { BillingAdmin } from "@/app/_components/admin/billing-admin";
import { parsePrice, PlansAdmin } from "@/app/_components/admin/billing-plans";
import { BillingSettingsAdmin } from "@/app/_components/admin/billing-settings";
import { BillingOverview } from "@/app/_components/billing/billing-overview";
import { BillingSuspendedNotice, InvoiceView } from "@/app/_components/billing/invoice-view";
import { PlanPicker } from "@/app/_components/billing/plan-picker";
import { renderWithTrpc, sessionFor } from "./utils";

const push = vi.fn();
let search = new URLSearchParams();
vi.mock("next/navigation", async (orig) => ({
  ...(await orig<object>()),
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  useSearchParams: () => search,
  usePathname: () => "/billing",
}));

afterEach(() => {
  cleanup();
  push.mockClear();
  search = new URLSearchParams();
});

const user = { session: sessionFor("user"), locale: "en" as const };
const admin = { session: sessionFor("admin"), locale: "en" as const };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("pakketten (gebruiker)", () => {
  it("toont zichtbare pakketten met prijs en limieten; betaald pakket gaat naar de betaalpagina", async () => {
    const { bodies } = renderWithTrpc(<PlanPicker />, user);
    const cards = await screen.findAllByTestId("plan-card");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Starter", "Pro", "Website", "Combi"]);
    expect(within(cards[0]!).getByTestId("plan-price").textContent).toMatch(/5[.,]00.*month/);
    expect(within(cards[2]!).getByTestId("plan-price").textContent).toBe("Free");
    expect(cards[0]!.textContent).toContain("1 port");
    fireEvent.click(within(cards[0]!).getByRole("button", { name: "Choose" }));
    const submit = await screen.findByRole("button", { name: "Continue to payment" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Mijn SMP" } });
    fireEvent.click(submit);
    await waitFor(() => expect(push).toHaveBeenCalledWith(expect.stringMatching(/^\/billing\?mockCheckout=\d+$/)));
    expect(inputs(bodies, "billing.subscribe")[0]).toMatchObject({ planId: 1, servers: [{ itemId: 101, name: "Mijn SMP", templateId: 1 }] });
  });

  it("gratis pakket: naar de nieuwe server", async () => {
    renderWithTrpc(<PlanPicker />, user);
    const cards = await screen.findAllByTestId("plan-card");
    fireEvent.click(within(cards[2]!).getByRole("button", { name: "Choose" }));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Site" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith(expect.stringMatching(/^\/servers\/[0-9a-f-]{36}$/)));
  });

  it("pakketten uit of zelf kiezen uit: duidelijke melding, knoppen uit", async () => {
    renderWithTrpc(<PlanPicker />, { ...user, patch: (m) => void Object.assign(m.billing, { status: () => ({ plansEnabled: false, canSubscribe: false, billingEnabled: false, hasSubscriptions: false }) }) });
    expect(await screen.findByText("Plans aren't available on this panel.")).toBeTruthy();
    cleanup();
    renderWithTrpc(<PlanPicker />, { ...user, patch: (m) => void Object.assign(m.billing, { status: () => ({ plansEnabled: true, canSubscribe: false, billingEnabled: false, hasSubscriptions: false }) }) });
    expect(await screen.findByText(/can't pick a plan yourself/)).toBeTruthy();
    for (const b of screen.getAllByRole("button", { name: "Choose" })) expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it("toont de foutmelding van de server (NO_CAPACITY) vertaald", async () => {
    renderWithTrpc(<PlanPicker />, {
      ...user,
      patch: (m) =>
        void Object.assign(m.billing, {
          subscribe: () => {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: "NO_CAPACITY" });
          },
        }),
    });
    fireEvent.click((await screen.findAllByRole("button", { name: "Choose" }))[0]!);
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue to payment" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/no node with enough room/);
  });
});

describe("facturatie (gebruiker)", () => {
  it("abonnementen en facturen; betalen; opzeggen en verlengen", async () => {
    search = new URLSearchParams("paid=2");
    const { bodies } = renderWithTrpc(<BillingOverview />, user);
    expect(await screen.findByText(/Thanks! Your payment/)).toBeTruthy();
    const sub = await screen.findByTestId("subscription");
    expect(sub.textContent).toContain("Starter");
    expect(within(sub).getByTestId("subscription-status").textContent).toBe("Active");
    const rows = await screen.findAllByTestId("invoice-row");
    expect(rows.map((r) => r.querySelector("td")!.textContent)).toEqual(["INV-2026-0002", "INV-2026-0001"]);
    fireEvent.click(within(rows[0]!).getByRole("button", { name: "Pay" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/billing?mockCheckout=2"));
    expect(within(rows[1]!).queryByRole("button", { name: "Pay" })).toBeNull();
    fireEvent.click(within(sub).getByRole("button", { name: "Cancel" }));
    expect(screen.getByTestId("cancel-confirm").textContent).toContain("until the end of the period");
    fireEvent.click(within(screen.getByTestId("cancel-confirm")).getByRole("button", { name: "Yes, cancel" }));
    expect(await within(sub).findByRole("button", { name: "Keep subscription" })).toBeTruthy();
    expect(sub.textContent).toMatch(/Ends on/);
    fireEvent.click(within(sub).getByRole("button", { name: "Keep subscription" }));
    await within(sub).findByRole("button", { name: "Cancel" });
    expect(inputs(bodies, "billing.cancel")[0]).toMatchObject({ id: 1, deleteServer: false });
    expect(inputs(bodies, "billing.resume")[0]).toEqual({ id: 1 });
  });

  it("printbare factuur met afzender, regels en totaal", async () => {
    renderWithTrpc(<InvoiceView id={2} />, user);
    const inv = await screen.findByTestId("invoice");
    expect(within(inv).getByRole("heading", { name: "Invoice INV-2026-0002" })).toBeTruthy();
    expect(inv.textContent).toContain("Harbor Panel");
    expect(inv.textContent).toContain("Voorbeeldstraat 1");
    expect(within(inv).getByTestId("invoice-total").textContent).toMatch(/5[.,]00/);
    const print = vi.spyOn(window, "print").mockImplementation(() => {});
    fireEvent.click(screen.getByRole("button", { name: /Print/ }));
    expect(print).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Pay" })).toBeTruthy();
  });

  it("factuur van een ander: niet gevonden", async () => {
    renderWithTrpc(<InvoiceView id={2} />, { session: sessionFor("user", { userId: 3 }), locale: "en" });
    await waitFor(() => expect(screen.queryByTestId("invoice")).toBeNull());
    expect(await screen.findByText(/INVOICE_NOT_FOUND|not found/i)).toBeTruthy();
  });

  it("melding bij opschorting door de facturatie, niet bij een admin-opschorting", () => {
    renderWithTrpc(<BillingSuspendedNotice suspended={{ reason: "BILLING_OVERDUE", at: new Date() }} />, user);
    expect(screen.getByTestId("billing-suspended").textContent).toContain("invoice is overdue");
    expect(screen.getByRole("link", { name: "Go to billing" }).getAttribute("href")).toBe("/billing");
    cleanup();
    renderWithTrpc(<BillingSuspendedNotice suspended={{ reason: "misbruik", at: new Date() }} />, user);
    expect(screen.queryByTestId("billing-suspended")).toBeNull();
  });
});

describe("admin", () => {
  it("parsePrice", () => {
    expect(parsePrice("12,5")).toBe(1250);
    expect(parsePrice("0.99")).toBe(99);
    expect(parsePrice("7")).toBe(700);
    expect(parsePrice("1.234")).toBeNull();
    expect(parsePrice("abc")).toBeNull();
  });

  it("pakket maken met prijs in euro's en templates van het juiste type", async () => {
    const { bodies } = renderWithTrpc(<PlansAdmin />, admin);
    expect((await screen.findAllByTestId("admin-plan")).length).toBe(5);
    fireEvent.click(screen.getByRole("button", { name: "New plan" }));
    const form = await screen.findByTestId("plan-form");
    expect(within(form).getByTestId("plan-summary").textContent).toBe("Nothing in this plan yet");
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Mega" } });
    fireEvent.change(within(form).getByLabelText("Price per month"), { target: { value: "12,50" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add game server" }));
    const item = within(form).getByTestId("plan-item");
    // Zonder template kan opslaan niet.
    expect((within(form).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(await within(item).findByLabelText("Paper"));
    expect(within(item).queryByLabelText("Static site")).toBeNull();
    expect(within(form).getByTestId("plan-summary").textContent).toBe("1 game server");
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getAllByTestId("admin-plan").length).toBe(6));
    expect(inputs(bodies, "admin.plans.create")[0]).toMatchObject({ name: "Mega", priceCents: 1250, items: [{ templateIds: [1], type: "game", allocations: 1, nodeIds: null, quantity: 1 }] });
  });

  it("verzendlimieten van het pakket: leeg = standaard, 0 = onbeperkt; zichtbaar op de kaart", async () => {
    const { bodies } = renderWithTrpc(<PlansAdmin />, admin);
    const cards = await screen.findAllByTestId("admin-plan");
    expect(within(cards.find((c) => c.textContent?.includes("Website"))!).getByTestId("plan-send-limits").textContent).toBe("mail: 50 per hour, 300 per day");
    fireEvent.click(screen.getByRole("button", { name: "Edit Website" }));
    const form = await screen.findByTestId("plan-form");
    const hour = within(form).getByLabelText("Send limit per hour") as HTMLInputElement;
    const day = within(form).getByLabelText("Send limit per day") as HTMLInputElement;
    expect([hour.value, day.value]).toEqual(["50", "300"]);
    expect(form.textContent).toContain("mailbox > customer > plan > default");
    fireEvent.change(hour, { target: { value: "" } });
    fireEvent.change(day, { target: { value: "0" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(inputs(bodies, "admin.plans.update")[0]).toMatchObject({ id: 3, mailSendLimitHour: null, mailSendLimitDay: 0 }));
  });

  it("bundel: onderdelen toevoegen, aantal, samenvatting bovenaan; verwijderen en volgorde", async () => {
    const { bodies } = renderWithTrpc(<PlansAdmin />, admin);
    await screen.findAllByTestId("admin-plan");
    fireEvent.click(screen.getByRole("button", { name: "New plan" }));
    const form = await screen.findByTestId("plan-form");
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Alles" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add game server" }));
    fireEvent.click(within(form).getByRole("button", { name: "Add website" }));
    const [game, web] = within(form).getAllByTestId("plan-item");
    // Een website heeft geen poorten-veld.
    expect(within(game!).queryByLabelText("Ports")).not.toBeNull();
    expect(within(web!).queryByLabelText("Ports")).toBeNull();
    fireEvent.click(await within(game!).findByLabelText("Paper"));
    fireEvent.click(within(web!).getByLabelText("Static site"));
    fireEvent.change(within(web!).getByLabelText("Quantity"), { target: { value: "2" } });
    fireEvent.change(within(web!).getByLabelText("Memory"), { target: { value: "512" } });
    // schijf staat in GB (2048 MB → 2); 2.5 GB = 2560 MB
    expect((within(web!).getByLabelText("Disk") as HTMLInputElement).value).toBe("2");
    fireEvent.change(within(web!).getByLabelText("Disk"), { target: { value: "2.5" } });
    fireEvent.change(within(web!).getByLabelText("Name of the part (optional)"), { target: { value: "Webshop" } });
    fireEvent.change(within(form).getByLabelText("Mail domains"), { target: { value: "2" } });
    expect(within(form).getByTestId("plan-summary").textContent).toBe("1 game server + 2 websites + mail 2 domains");
    // Volgorde: website omhoog.
    fireEvent.click(within(form).getByRole("button", { name: "Move Webshop up" }));
    expect(within(form).getAllByTestId("plan-item")[0]!.textContent).toContain("1. Website");
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(inputs(bodies, "admin.plans.create")).toHaveLength(1));
    expect(inputs(bodies, "admin.plans.create")[0]).toMatchObject({
      name: "Alles",
      mailDomains: 2,
      items: [
        { type: "web", label: "Webshop", quantity: 2, ramMb: 512, diskMb: 2560, templateIds: [2], allocations: 0 },
        { type: "game", quantity: 1, templateIds: [1], allocations: 1 },
      ],
    });
    // Bewerken van de bestaande bundel: onderdelen houden hun id; één verwijderen.
    const combi = (await screen.findAllByTestId("admin-plan")).find((c) => c.textContent?.includes("Combi"))!;
    expect(within(combi).getByTestId("admin-plan-summary").textContent).toMatch(/^1 game server \+ 2 websites \+ mail 2 domains \+ 1 DNS zone/);
    fireEvent.click(within(combi).getByRole("button", { name: "Edit Combi" }));
    const edit = await screen.findByTestId("plan-form");
    expect(within(edit).getAllByTestId("plan-item")).toHaveLength(2);
    fireEvent.click(within(edit).getByRole("button", { name: "Remove Website" }));
    expect(within(edit).getByTestId("plan-summary").textContent).toBe("1 game server + mail 2 domains + 1 DNS zone");
    fireEvent.click(within(edit).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(inputs(bodies, "admin.plans.update")).toHaveLength(1));
    expect(inputs(bodies, "admin.plans.update")[0]).toMatchObject({ id: 5, items: [{ id: 105, type: "game", templateIds: [1, 3] }] });
  });

  it("pakket zonder servers (alleen mail/DNS) opslaan", async () => {
    const { bodies } = renderWithTrpc(<PlansAdmin />, admin);
    await screen.findAllByTestId("admin-plan");
    fireEvent.click(screen.getByRole("button", { name: "New plan" }));
    const form = await screen.findByTestId("plan-form");
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Mail" } });
    expect(within(form).getByText(/only gives mail/)).toBeTruthy();
    fireEvent.change(within(form).getByLabelText("Mail domains"), { target: { value: "1" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(inputs(bodies, "admin.plans.create")[0]).toMatchObject({ name: "Mail", items: [], mailDomains: 1 }));
  });

  it("pakket met abonnementen verwijderen → PLAN_IN_USE", async () => {
    renderWithTrpc(<PlansAdmin />, admin);
    const plan = (await screen.findAllByTestId("admin-plan"))[0]!;
    fireEvent.click(within(plan).getByRole("button", { name: "Delete Starter" }));
    fireEvent.click(within(plan).getByRole("button", { name: "Delete this plan?" }));
    expect((await screen.findByTestId("admin-error")).textContent).toMatch(/still has subscriptions/);
  });

  it("abonnementen en facturen; handmatig betaald markeren", async () => {
    const { bodies } = renderWithTrpc(<BillingAdmin />, admin);
    const subs = await screen.findByTestId("admin-subscriptions");
    expect(subs.textContent).toContain("blokgenoot");
    fireEvent.click(screen.getByRole("tab", { name: "Invoices" }));
    const rows = await screen.findAllByTestId("admin-invoice-row");
    fireEvent.click(within(rows[0]!).getByRole("button", { name: "Mark paid" }));
    await waitFor(() => expect(inputs(bodies, "admin.invoices.markPaid")).toEqual([{ id: 2 }]));
    await waitFor(() => expect(within(screen.getAllByTestId("admin-invoice-row")[0]!).getByTestId("invoice-status").textContent).toBe("Paid"));
  });

  it("instellingen: sleutels alleen als hint; facturatie aan zonder provider geeft een melding", async () => {
    const patch = (m: Implementation) => {
      const orig = m.admin.billing.get;
      Object.assign(m.admin.billing, { get: (o: Parameters<typeof orig>[0]) => ({ ...(orig(o) as Awaited<ReturnType<typeof orig>>), billingEnabled: false, provider: null }) });
    };
    const { bodies } = renderWithTrpc(<BillingSettingsAdmin />, { ...admin, patch });
    const form = await screen.findByTestId("billing-settings");
    expect((within(form).getByLabelText("Plans enabled") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(form).getByLabelText("Billing enabled"));
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect((await screen.findByTestId("admin-error")).textContent).toMatch(/payment provider/);
    fireEvent.change(within(form).getByLabelText("Payment provider"), { target: { value: "mollie" } });
    expect(within(form).getByText("Not set.")).toBeTruthy();
    fireEvent.change(within(form).getByLabelText("Mollie API key"), { target: { value: "test_abcdefghijklmnop" } });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Saved.")).toBeTruthy();
    expect(inputs(bodies, "admin.billing.update")[1]).toMatchObject({ billingEnabled: true, provider: "mollie", mollieApiKey: "test_abcdefghijklmnop" });
    expect(await within(form).findByText(/Set \(…mnop\)/)).toBeTruthy();
    expect((within(form).getByLabelText("Mollie API key") as HTMLInputElement).value).toBe("");
  });
});
