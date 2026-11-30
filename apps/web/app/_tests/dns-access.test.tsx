// @vitest-environment jsdom
/** Toegang tot eigen DNS in de UI: menu-item, melding zonder toegang, alleen-lezen zones en de beheervelden. */
import type { DnsUserAccess, Implementation } from "@panel/api";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DnsServerSettings } from "@/app/_components/admin/dns-server";
import { UserDnsSection } from "@/app/_components/admin/user-dns";
import { UsersAdmin } from "@/app/_components/admin/users";
import { DnsZoneView } from "@/app/_components/dns/zone-detail";
import { DnsZonesView } from "@/app/_components/dns/zones";
import { useNav } from "@/app/_components/nav-items";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/dns", useParams: () => ({}), useSearchParams: () => new URLSearchParams() }));
afterEach(cleanup);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const NS = [{ hostname: "ns1.panel.test", ipv4: "192.0.2.10", ipv6: null, role: "primary" as const, health: "ok" as const }];
const status = (a: Partial<DnsUserAccess> & { hasZones: boolean }) => (m: Implementation) => {
  (m.dns as Mutable<typeof m.dns>).status = () => ({ enabled: true, nameservers: NS, access: { allowed: false, limit: 0, zones: 0, source: "none", ...a } });
};
/** Gebruiker 2 (MOCK_ROLE=user) zonder toegang: zijn zone harbor-panel.test wordt alleen-lezen. */
const noAccess = (m: Implementation) => void m.admin.users.setDnsZones({ input: { id: 2, maxZones: 0 } } as never);

function NavProbe() {
  const n = useNav(false);
  return <ul data-testid="nav">{n.panel.flatMap((g) => g.items).map((i) => <li key={i.id}>{i.id}</li>)}</ul>;
}

describe("menu-item DNS", () => {
  const ids = async () => {
    await waitFor(() => expect(screen.getByTestId("nav").textContent).toContain("servers"));
    // dns.status komt los binnen; even wachten tot alle queries klaar zijn.
    await new Promise((r) => setTimeout(r, 50));
    return [...screen.getByTestId("nav").querySelectorAll("li")].map((l) => l.textContent);
  };
  it("verborgen zonder toegang en zonder zones", async () => {
    renderWithTrpc(<NavProbe />, { session: sessionFor("user"), locale: "nl", patch: status({ hasZones: false }) });
    expect(await ids()).not.toContain("dns");
  });
  it("zichtbaar met toegang", async () => {
    renderWithTrpc(<NavProbe />, { session: sessionFor("user"), locale: "nl", patch: status({ allowed: true, limit: 3, hasZones: false }) });
    await waitFor(async () => expect(await ids()).toContain("dns"));
  });
  it("zichtbaar zonder toegang als de gebruiker al zones heeft (bv. als subuser)", async () => {
    renderWithTrpc(<NavProbe />, { session: sessionFor("user"), locale: "nl", patch: status({ hasZones: true }) });
    await waitFor(async () => expect(await ids()).toContain("dns"));
  });
});

describe("pagina /dns", () => {
  it("zonder toegang: nette melding, geen lijst en geen formulier (NL)", async () => {
    renderWithTrpc(<DnsZonesView />, { session: sessionFor("user"), locale: "nl", patch: status({ hasZones: false }) });
    expect((await screen.findByTestId("dns-no-access")).textContent).toContain("Vraag een admin om toegang");
    expect(screen.queryByTestId("dns-new-name")).toBeNull();
    expect(screen.queryByTestId("dns-add-zone")).toBeNull();
  });
  it("toegang kwijt maar nog zones: melding, zones alleen-lezen, geen formulier (EN)", async () => {
    renderWithTrpc(<DnsZonesView />, { session: sessionFor("user"), locale: "en", patch: noAccess });
    expect((await screen.findByTestId("dns-access-lost")).textContent).toContain("can no longer change them");
    expect((await screen.findByTestId("dns-zone-harbor-panel.test")).textContent).toContain("Read-only");
    expect(screen.queryByTestId("dns-new-name")).toBeNull();
    expect(screen.queryByTestId("dns-add-zone")).toBeNull();
  });
  it("met toegang: limiet zichtbaar bij het formulier", async () => {
    renderWithTrpc(<DnsZonesView />, { session: sessionFor("user"), locale: "nl" });
    fireEvent.click(await screen.findByTestId("dns-add-zone"));
    expect((await screen.findByTestId("dns-zone-limit")).textContent).toBe("1 van 3 zones gebruikt");
    expect(screen.getByTestId("dns-new-name")).toBeTruthy();
  });
});

describe("zone alleen-lezen", () => {
  it("melding, geen toevoegen of bewerken, geen import; verwijderen kan nog (NL)", async () => {
    renderWithTrpc(<DnsZoneView id={1} />, { session: sessionFor("user"), locale: "nl", patch: noAccess });
    expect((await screen.findByTestId("dns-zone-readonly")).textContent).toContain("niet wijzigen");
    expect(screen.queryByTestId("dns-add-record")).toBeNull();
    expect(within(screen.getByTestId("dns-rr-www-CNAME")).queryByRole("button")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Importeren en exporteren" }));
    await waitFor(() => expect(screen.queryByTestId("dns-import-text")).toBeNull());
    fireEvent.click(screen.getByRole("tab", { name: "Nameservers en DNSSEC" }));
    expect(await screen.findByTestId("dns-delete-zone")).toBeTruthy();
    expect(screen.queryByTestId("dns-dnssec-toggle")).toBeNull();
  });
});

describe("beheer", () => {
  it("DNS-server: wie mag zones aanmaken (drie standen, standaardlimiet bij iedereen)", async () => {
    const { bodies } = renderWithTrpc(<DnsServerSettings />, { session: sessionFor("admin"), locale: "nl" });
    const card = await screen.findByTestId("dns-access");
    expect((within(card).getByTestId("dns-access-granted") as HTMLInputElement).checked).toBe(true);
    expect(card.textContent).toContain("Alleen admins");
    fireEvent.click(within(card).getByTestId("dns-access-everyone"));
    fireEvent.change(within(card).getByLabelText("Standaardlimiet (zones per gebruiker)"), { target: { value: "3" } });
    fireEvent.click(within(card).getByTestId("dns-access-save"));
    await waitFor(() => expect(inputs(bodies, "admin.dnsServer.setAccess")).toEqual([{ mode: "everyone", defaultLimit: 3 }]));
  });

  it("gebruiker: eigen limiet voor DNS-zones (EN)", async () => {
    const { bodies } = renderWithTrpc(<UserDnsSection userId={3} />, { session: sessionFor("admin"), locale: "en" });
    const card = await screen.findByTestId("user-dns");
    expect(within(card).getByTestId("user-dns-effective").textContent).toContain("No access");
    fireEvent.click(within(card).getByTestId("user-dns-own"));
    fireEvent.change(within(card).getByTestId("user-dns-zones"), { target: { value: "2" } });
    fireEvent.click(within(card).getByTestId("user-dns-save"));
    await waitFor(() => expect(inputs(bodies, "admin.users.setDnsZones")).toEqual([{ id: 3, maxZones: 2 }]));
    await waitFor(() => expect(within(card).getByTestId("user-dns-effective").textContent).toContain("0 of 2 in use"));
  });

  it("gebruikerslijst: badge met zones en limiet", async () => {
    renderWithTrpc(<UsersAdmin />, { session: sessionFor("admin"), locale: "en" });
    const badges = await screen.findAllByTestId("user-dns-badge");
    expect(badges.map((b) => b.textContent)).toContain("DNS 1/3");
  });
});
