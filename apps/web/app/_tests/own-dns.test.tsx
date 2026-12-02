// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DnsServerSettings } from "@/app/_components/admin/dns-server";
import { DnsZoneView } from "@/app/_components/dns/zone-detail";
import { DnsZonesView } from "@/app/_components/dns/zones";
import { renderWithTrpc, sessionFor } from "./utils";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }), usePathname: () => "/dns", useParams: () => ({}) }));
afterEach(cleanup);

const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("eigen DNS: zones", () => {
  it("lijst, nameservers en een zone toevoegen (NL)", async () => {
    const { bodies } = renderWithTrpc(<DnsZonesView />, { session: sessionFor("user"), locale: "nl" });
    expect(await screen.findByTestId("dns-zone-harbor-panel.test")).toBeTruthy();
    expect(screen.getByTestId("dns-nameservers").textContent).toContain("ns1.panel.test");
    // "Zone toevoegen" is een eigen knop bovenaan; het formulier staat in een dialoog.
    expect(screen.queryByLabelText("Domein")).toBeNull();
    fireEvent.click(screen.getByTestId("dns-add-zone"));
    const input = await screen.findByLabelText("Domein");
    fireEvent.change(input, { target: { value: "geen domein" } });
    expect((screen.getByTestId("dns-new-submit") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: "nieuw.test" } });
    fireEvent.click(screen.getByTestId("dns-new-submit"));
    await waitFor(() => expect(inputs(bodies, "dns.zones.create")).toEqual([{ name: "nieuw.test", ownerUserId: null }]));
    await waitFor(() => expect(push).toHaveBeenCalledWith(expect.stringMatching(/^\/dns\/\d+$/)));
  });
});

describe("eigen DNS: zone", () => {
  it("records met panelrecords, hint over propagatie en negative TTL, record toevoegen met validatie (EN)", async () => {
    const { bodies } = renderWithTrpc(<DnsZoneView id={1} />, { session: sessionFor("user"), locale: "en" });
    // Records die alleen het panel zet zijn standaard verborgen; de knop toont ze.
    const toggle = await screen.findByTestId("dns-toggle-managed");
    expect(screen.queryByTestId("dns-rr-@-NS")).toBeNull();
    expect(toggle.textContent).toMatch(/Show panel records \(\d+\)/);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const rr = await screen.findByTestId("dns-rr-@-A");
    expect(rr.textContent).toContain("192.0.2.10");
    expect(rr.textContent).toContain("Website");
    expect(screen.getByTestId("dns-propagation-hint").textContent).toContain("within seconds");
    expect(screen.getByTestId("dns-propagation-hint").textContent).toContain("60 seconds");
    // NS van @ is van het panel: geen bewerkknop.
    expect(within(screen.getByTestId("dns-rr-@-NS")).queryByRole("button")).toBeNull();
    fireEvent.click(screen.getByTestId("dns-add-record"));
    const dialog = await screen.findByTestId("dns-record-dialog");
    fireEvent.change(within(dialog).getByTestId("dns-rec-name"), { target: { value: "testing" } });
    fireEvent.change(within(dialog).getByTestId("dns-rec-values"), { target: { value: "999.1.1.1" } });
    expect(within(dialog).getByTestId("dns-rec-error").textContent).toBe("Line 1: Not a valid IPv4 address.");
    expect((within(dialog).getByTestId("dns-rec-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByTestId("dns-rec-values"), { target: { value: "192.0.2.77" } });
    fireEvent.click(within(dialog).getByTestId("dns-rec-save"));
    await waitFor(() => expect(inputs(bodies, "dns.records.set")).toEqual([{ zoneId: 1, name: "testing", type: "A", ttl: 60, values: ["192.0.2.77"], previous: null }]));
    expect(await screen.findByTestId("dns-rr-testing-A")).toBeTruthy();
  });

  it("nameservers en DNSSEC: NS voor de registrar en DS-record; controle (NL)", async () => {
    renderWithTrpc(<DnsZoneView id={1} />, { session: sessionFor("user"), locale: "nl" });
    fireEvent.click(await screen.findByRole("tab", { name: "Nameservers en DNSSEC" }));
    expect((await screen.findByTestId("dns-registrar-ns")).textContent).toContain("ns2.panel.test");
    expect(screen.getByTestId("dns-dnssec").textContent).toContain("IN DS 12345 13 2");
    fireEvent.click(screen.getByTestId("dns-check-run"));
    await waitFor(() => expect(screen.getByTestId("dns-check").textContent).toContain("nog niet bij de registrar"));
    // DNSSEC-hulp: DS als losse velden, DNSKEY (flags 257 + sleutel), stappen per registrar en de status.
    const help = screen.getByTestId("dnssec-help");
    expect(within(help).getByTestId("dnssec-ds").textContent).toContain("12345");
    const key = within(help).getByTestId("dnssec-dnskey").textContent!;
    expect(key).toContain("257");
    expect(key).toContain("mdsswUyr3DPW132mOi8V9xESWE8jTo0dxCjjnopKl+GqJxpVXckHAeF+KkxLbxILfDLUT0rAK9iUzy1L53eKGQ==");
    fireEvent.change(within(help).getByTestId("dnssec-registrar"), { target: { value: "vimexx" } });
    expect(within(help).getByTestId("dnssec-steps").textContent).toContain("Flags 257, Protocol 3");
    await waitFor(() => expect(within(help).getByTestId("dnssec-stage").textContent).toBe("DS nog niet bij de registrar"));
    expect(help.textContent).toContain("ns1.dns.nic.test");
  });

  it("parseDnskey", async () => {
    const { parseDnskey } = await import("@/app/_components/dns/dnssec-help");
    expect(parseDnskey("x.test. IN DNSKEY 257 3 13 abc def==")).toEqual({ flags: 257, protocol: 3, algorithm: 13, publicKey: "abcdef==" });
    expect(parseDnskey(null)).toBeNull();
  });

  it("importeren: voorbeeld en resultaat (EN)", async () => {
    const { bodies } = renderWithTrpc(<DnsZoneView id={1} />, { session: sessionFor("user"), locale: "en" });
    fireEvent.click(await screen.findByRole("tab", { name: "Import & export" }));
    fireEvent.change(await screen.findByTestId("dns-import-text"), { target: { value: "www IN A 192.0.2.1" } });
    fireEvent.click(screen.getByTestId("dns-import-preview"));
    expect((await screen.findByTestId("dns-import-result")).textContent).toContain("Preview: 3 would be added");
    expect(inputs(bodies, "dns.zones.import")).toEqual([{ id: 1, source: { kind: "zonefile", text: "www IN A 192.0.2.1" }, overwrite: false, dryRun: true }]);
  });
});

describe("Beheer › DNS-server", () => {
  it("status, nameservers en uitzetten (NL)", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { bodies } = renderWithTrpc(<DnsServerSettings />, { session: sessionFor("admin"), locale: "nl" });
    expect((await screen.findByTestId("dns-server")).textContent).toContain("PowerDNS 5.0.10");
    expect((await screen.findByTestId("dns-ns-registrar-ns")).textContent).toContain("ns2.panel.test");
    fireEvent.click(screen.getByTestId("dns-server-toggle"));
    await waitFor(() => expect(inputs(bodies, "admin.dnsServer.setEnabled")).toEqual([{ enabled: false }]));
    confirm.mockRestore();
  });
});
