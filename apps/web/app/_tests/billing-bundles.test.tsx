// @vitest-environment jsdom
/** Pakketten met meerdere servers: winkel en bestellen, Mijn abonnementen, admin (deels geleverd, opnieuw proberen, toekennen), Mijn servers. */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Implementation } from "@panel/api";
import { BillingAdmin } from "@/app/_components/admin/billing-admin";
import { BillingOverview } from "@/app/_components/billing/billing-overview";
import { planSummary } from "@/app/_components/billing/common";
import { PlanPicker } from "@/app/_components/billing/plan-picker";
import { ServerCard } from "@/app/_components/server-card";
import { DICTS } from "@/app/_lib/i18n";
import { renderWithTrpc, sessionFor } from "./utils";

const push = vi.fn();
vi.mock("next/navigation", async (orig) => ({
  ...(await orig<object>()),
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/billing",
}));

afterEach(() => {
  cleanup();
  push.mockClear();
});

const user = { session: sessionFor("user"), locale: "en" as const };
const admin = { session: sessionFor("admin"), locale: "en" as const };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const GAME = "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6";
const SITE = "c0ffee00-1234-4abc-8def-0123456789ab";

describe("samenvatting", () => {
  it("telt servers per type op, plus mail en DNS; NL en EN", () => {
    const p = { items: [{ type: "game" as const, quantity: 1 }, { type: "web" as const, quantity: 1 }, { type: "web" as const, quantity: 1 }], mailDomains: 2, maxDnsZones: 1 };
    expect(planSummary(DICTS.en.bundles, p)).toBe("1 game server + 2 websites + mail 2 domains + 1 DNS zone");
    expect(planSummary(DICTS.nl.bundles, p)).toBe("1 gameserver + 2 websites + mail 2 domeinen + 1 DNS-zone");
    expect(planSummary(DICTS.en.bundles, { items: [], mailDomains: 1, maxDnsZones: 0 })).toBe("mail 1 domain");
    expect(planSummary(DICTS.nl.bundles, { items: [], mailDomains: 0, maxDnsZones: 0 })).toBe("Nog niets in dit pakket");
  });
});

describe("winkel en bestellen", () => {
  it("de kaart toont de onderdelen; bestellen met naam en template per server", async () => {
    const { bodies } = renderWithTrpc(<PlanPicker />, user);
    const cards = await screen.findAllByTestId("plan-card");
    const combi = cards.find((c) => within(c).getByRole("heading").textContent === "Combi")!;
    expect(within(combi).getByTestId("plan-summary").textContent).toBe("1 game server + 2 websites + mail 2 domains + 1 DNS zone");
    expect(within(combi).getAllByTestId("plan-part-title").map((x) => x.textContent)).toEqual(["Game server", "2× Website"]);
    fireEvent.click(within(combi).getByRole("button", { name: "Choose" }));
    const slots = await screen.findAllByTestId("order-slot");
    expect(slots.map((x) => x.querySelector("legend")!.textContent)).toEqual(["Game server", "Website 1", "Website 2"]);
    // Namen voorgevuld; de game heeft twee templates (keuze), de websites één (alleen tekst).
    expect((within(slots[1]!).getByLabelText("Name") as HTMLInputElement).value).toBe("Combi 2");
    expect(within(slots[1]!).queryByLabelText("Template")).toBeNull();
    expect(within(slots[1]!).getByTestId("order-template").textContent).toBe("Static site");
    fireEvent.change(within(slots[0]!).getByLabelText("Template"), { target: { value: "3" } });
    fireEvent.change(within(slots[0]!).getByLabelText("Name"), { target: { value: "Survival" } });
    fireEvent.change(within(slots[2]!).getByLabelText("Name"), { target: { value: "" } });
    const submit = screen.getByRole("button", { name: "Continue to payment" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(slots[2]!).getByLabelText("Name"), { target: { value: "Shop" } });
    fireEvent.click(submit);
    await waitFor(() => expect(push).toHaveBeenCalledWith(expect.stringMatching(/^\/billing\?mockCheckout=\d+$/)));
    expect(inputs(bodies, "billing.subscribe")[0]).toMatchObject({
      planId: 5,
      servers: [
        { itemId: 105, name: "Survival", templateId: 3 },
        { itemId: 106, name: "Combi 2", templateId: 2 },
        { itemId: 106, name: "Shop", templateId: 2 },
      ],
    });
  });

  it("gratis bundel: na bestellen naar Facturatie (meerdere servers)", async () => {
    const patch = (m: Implementation) => {
      const plans = m.billing.plans;
      const subscribe = m.billing.subscribe;
      Object.assign(m.billing, {
        plans: (o: Parameters<typeof plans>[0]) => (plans(o) as Awaited<ReturnType<typeof plans>>).map((p) => ({ ...p, priceCents: 0 })),
        // Gratis: geen betaalpagina.
        subscribe: (o: Parameters<typeof subscribe>[0]) => ({ ...(subscribe(o) as Awaited<ReturnType<typeof subscribe>>), checkoutUrl: null }),
      });
    };
    renderWithTrpc(<PlanPicker />, { ...user, patch });
    const cards = await screen.findAllByTestId("plan-card");
    fireEvent.click(within(cards[3]!).getByRole("button", { name: "Choose" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/billing"));
  });
});

describe("Mijn abonnementen", () => {
  it("servers per abonnement, deels geleverd met uitleg; verwijderen bevestigen met de pakketnaam", async () => {
    renderWithTrpc(<BillingOverview />, { session: sessionFor("user", { userId: 1 }), locale: "en" });
    const sub = await screen.findByTestId("subscription");
    expect(within(sub).getByTestId("delivery-partial").textContent).toBe("Partly delivered");
    expect(within(sub).getByTestId("partial-hint").textContent).toMatch(/administrator has been notified/);
    const rows = within(sub).getAllByTestId("subscription-server");
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByRole("link", { name: "SMP" }).getAttribute("href")).toBe(`/servers/${GAME}`);
    expect(within(rows[1]!).getByRole("link", { name: "harbor-panel.test" }).getAttribute("href")).toBe(`/servers/${SITE}`);
    expect(within(rows[2]!).queryByRole("link")).toBeNull();
    expect(within(rows[2]!).getByTestId("slot-state").textContent).toBe("Not delivered");
    // De gebruiker ziet de technische fout niet.
    expect(sub.textContent).not.toMatch(/no node with enough room/);
    fireEvent.click(within(sub).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(sub).getByLabelText("Delete all servers of this plan right away"));
    const confirm = within(sub).getByLabelText('Type the plan name "Combi" to confirm');
    const yes = within(sub).getByRole("button", { name: "Yes, cancel" }) as HTMLButtonElement;
    fireEvent.change(confirm, { target: { value: "SMP" } });
    expect(yes.disabled).toBe(true);
    fireEvent.change(confirm, { target: { value: "Combi" } });
    expect(yes.disabled).toBe(false);
  });

  it("in het Nederlands: Deels geleverd", async () => {
    renderWithTrpc(<BillingOverview />, { session: sessionFor("user", { userId: 1 }), locale: "nl" });
    expect((await screen.findByTestId("delivery-partial")).textContent).toBe("Deels geleverd");
    expect(screen.getByTestId("partial-hint").textContent).toMatch(/beheerder is op de hoogte/);
  });
});

describe("admin", () => {
  it("abonnement toont alle servers, 'deels geleverd' en opnieuw proberen", async () => {
    const { bodies } = renderWithTrpc(<BillingAdmin />, admin);
    const rows = await screen.findAllByTestId("admin-subscription-row");
    const partial = rows.find((r) => r.textContent?.includes("Combi"))!;
    expect(within(partial).getByTestId("delivery-partial")).toBeTruthy();
    expect(within(partial).getAllByTestId("subscription-server")).toHaveLength(3);
    expect(partial.textContent).toMatch(/no node with enough room/);
    expect(within(partial).getByRole("link", { name: "harbor-panel.test" }).getAttribute("href")).toBe(`/admin/servers/${SITE}`);
    fireEvent.click(within(partial).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(inputs(bodies, "admin.subscriptions.retry")).toEqual([{ id: 2 }]));
    await waitFor(() => expect(within(screen.getAllByTestId("admin-subscription-row").find((r) => r.textContent?.includes("Combi"))!).queryByTestId("delivery-partial")).toBeNull());
  });

  it("bundel toekennen: naam per server, blijft op de lijst", async () => {
    const { bodies } = renderWithTrpc(<BillingAdmin />, admin);
    fireEvent.click(await screen.findByRole("button", { name: "Grant plan" }));
    const form = await screen.findByTestId("grant-form");
    await waitFor(() => expect((within(form).getByLabelText("Plan") as HTMLSelectElement).options.length).toBeGreaterThan(1));
    fireEvent.change(within(form).getByLabelText("Plan"), { target: { value: "5" } });
    expect(within(form).getByTestId("grant-summary").textContent).toContain("2 websites");
    const slots = within(form).getAllByTestId("order-slot");
    expect(slots).toHaveLength(3);
    fireEvent.change(within(slots[0]!).getByLabelText("Name"), { target: { value: "Cadeau" } });
    fireEvent.click(within(form).getByRole("button", { name: "Grant and create server" }));
    await waitFor(() => expect(inputs(bodies, "admin.subscriptions.grant")).toHaveLength(1));
    expect(inputs(bodies, "admin.subscriptions.grant")[0]).toMatchObject({ planId: 5, servers: [{ itemId: 105, name: "Cadeau" }, { itemId: 106 }, { itemId: 106 }] });
    await waitFor(() => expect(screen.queryByTestId("grant-form")).toBeNull());
    expect(push).not.toHaveBeenCalled();
  });
});

describe("Mijn servers", () => {
  it("de kaart toont bij welk pakket een server hoort", async () => {
    const { buildRouter } = await import("@panel/api");
    const { createMock } = await import("@panel/api/mock");
    const caller = buildRouter(createMock()).createCaller({ session: sessionFor("admin"), ip: null, userAgent: null, resHeaders: new Headers() } as never);
    const list = await caller.servers.list();
    const game = list.find((x) => x.uuid === GAME)!;
    expect(game.plan).toMatchObject({ subscriptionId: 2, name: "Combi" });
    renderWithTrpc(<ServerCard server={game} />, admin);
    expect(screen.getByTestId("plan-badge").textContent).toContain("Plan Combi");
    cleanup();
    renderWithTrpc(<ServerCard server={{ ...game, plan: null }} />, admin);
    expect(screen.queryByTestId("plan-badge")).toBeNull();
  });
});
