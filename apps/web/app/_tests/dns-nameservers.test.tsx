// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DnsNameserverOverview, Implementation, Node } from "@panel/api";
import { DnsNameservers } from "@/app/_components/admin/dns-nameservers";
import { NodeDns } from "@/app/_components/admin/node-dns";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/admin/settings/dns-server", useParams: () => ({}) }));
afterEach(cleanup);

const en = { session: sessionFor("admin"), locale: "en" as const };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const host = (n: number) => screen.getByTestId(`dns-ns-host-${n}`) as HTMLInputElement;

/** Overzicht van de mock aanpassen (bv. env-override of een primaire zonder IP). */
const patchOverview = (f: (o: DnsNameserverOverview) => DnsNameserverOverview) => (mock: Implementation) => {
  const d = mock.admin.dnsServer as unknown as Record<string, (o: unknown) => unknown>;
  const orig = d.nameservers!;
  d.nameservers = async (o: unknown) => f((await orig(o)) as DnsNameserverOverview);
};

describe("Beheer › DNS-server › Nameservers", () => {
  it("overzicht in volgorde, waarschuwing buiten de eigen DNS, registrar-lijst (EN)", async () => {
    renderWithTrpc(<DnsNameservers />, en);
    await screen.findByTestId("dns-ns-list");
    expect([1, 2, 3].map((n) => host(n).value)).toEqual(["ns1.panel.test", "ns2.panel.test", "ns3.extern.test"]);
    const row1 = screen.getByTestId("dns-ns-row-1");
    expect(row1.textContent).toContain("primary");
    expect(row1.textContent).toContain("Always on");
    expect(within(row1).queryByRole("switch")).toBeNull();
    expect((screen.getByTestId("dns-ns-enabled-3") as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
    // panel.test staat niet op de eigen DNS: zelf een A-record zetten.
    expect(screen.getByTestId("dns-ns-external-1").textContent).toMatch(/set an A \(and AAAA\) record for this name yourself/);
    expect(screen.getByTestId("dns-ns-registrar-ns").textContent).toBe("ns1.panel.testns2.panel.test");
    expect(screen.getByTestId("dns-ns-registrar-external").textContent).toContain("ns1.panel.test A 192.0.2.10");
    expect((screen.getByTestId("dns-ns-save") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Move ns1.panel.test up" })).toHaveProperty("disabled", true);
  });

  it("NS-domein-hulp: ns1/ns2/ns3.<domein> in de huidige volgorde, glue-uitleg, volgorde wijzigen en opslaan (NL)", async () => {
    const { bodies } = renderWithTrpc(<DnsNameservers />, { ...en, locale: "nl" });
    await screen.findByTestId("dns-ns-list");
    // Eerst de secundaire naar boven: de primaire hoeft niet bovenaan.
    fireEvent.click(screen.getByRole("button", { name: "ns2.panel.test omhoog" }));
    expect(host(1).value).toBe("ns2.panel.test");
    fireEvent.change(screen.getByLabelText("NS-domein"), { target: { value: "geen domein" } });
    expect((screen.getByTestId("dns-ns-apply-domain") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Vul een domein in zoals voorbeeld.nl.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("NS-domein"), { target: { value: "harbor-panel.test" } });
    fireEvent.click(screen.getByTestId("dns-ns-apply-domain"));
    expect([1, 2, 3].map((n) => host(n).value)).toEqual(["ns1.harbor-panel.test", "ns2.harbor-panel.test", "ns3.harbor-panel.test"]);
    expect(screen.getByTestId("dns-ns-row-1").textContent).toContain("secundair");
    // harbor-panel.test staat op de eigen DNS: het panel zet de A/AAAA, glue bij de registrar.
    expect(screen.getByTestId("dns-ns-hint-1").textContent).toContain("In de zone harbor-panel.test op deze DNS");
    expect(screen.getByText("Niet opgeslagen wijzigingen")).toBeTruthy();
    fireEvent.click(screen.getByTestId("dns-ns-save"));
    await waitFor(() =>
      expect(inputs(bodies, "admin.dnsServer.saveNameservers")).toEqual([
        {
          nameservers: [
            { id: 2, hostname: "ns1.harbor-panel.test", ipv4: "198.51.100.20", ipv6: null, enabled: true },
            { id: 1, hostname: "ns2.harbor-panel.test", ipv4: "192.0.2.10", ipv6: "2001:db8::10", enabled: true },
            { id: 3, hostname: "ns3.harbor-panel.test", ipv4: "203.0.113.30", ipv6: null, enabled: false },
          ],
          nsDomain: "harbor-panel.test",
        },
      ]),
    );
    expect((await screen.findByTestId("dns-ns-saved")).textContent).toMatch(/Opgeslagen/);
    // Wat bij de registrar moet: de NS-set in de nieuwe volgorde en de glue.
    expect(screen.getByTestId("dns-ns-registrar-ns").textContent).toBe("ns1.harbor-panel.testns2.harbor-panel.test");
    const glue = screen.getByTestId("dns-ns-registrar-glue").textContent!;
    expect(glue).toContain("ns1.harbor-panel.test A 198.51.100.20");
    expect(glue).toContain("ns2.harbor-panel.test AAAA 2001:db8::10");
    expect(glue).toMatch(/Waarom glue\?/);
  });

  it("validatie: ongeldig, dubbel, zone-apex, IP verplicht; opslaan uit", async () => {
    renderWithTrpc(<DnsNameservers />, en);
    await screen.findByTestId("dns-ns-list");
    const save = () => screen.getByTestId("dns-ns-save") as HTMLButtonElement;
    fireEvent.change(host(2), { target: { value: "ns2" } });
    expect(screen.getByTestId("dns-ns-hint-2").textContent).toContain("Not a valid host name");
    expect(host(2).getAttribute("aria-invalid")).toBe("true");
    expect(save().disabled).toBe(true);
    fireEvent.change(host(2), { target: { value: "ns1.panel.test" } });
    expect(screen.getByTestId("dns-ns-hint-2").textContent).toContain("used twice");
    fireEvent.change(host(2), { target: { value: "harbor-panel.test" } });
    expect(screen.getByTestId("dns-ns-hint-2").textContent).toContain("apex of a zone");
    expect(save().disabled).toBe(true);
    fireEvent.change(host(2), { target: { value: "ns2.harbor-panel.test" } });
    expect(save().disabled).toBe(false);
    fireEvent.change(screen.getByTestId("dns-ns-v4-1"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("IPv6 (optional)", { selector: "#dns-ns-v6-1" }), { target: { value: "" } });
    expect(screen.getByTestId("dns-ns-hint-1").textContent).toContain("Needs an IPv4 or IPv6 address");
    expect(save().disabled).toBe(true);
    // Voorstel voor het IP van de primaire.
    fireEvent.click(screen.getByTestId("dns-ns-v4-suggest-1"));
    expect((screen.getByTestId("dns-ns-v4-1") as HTMLInputElement).value).toBe("192.0.2.10");
    expect(save().disabled).toBe(false);
  });

  it("env-override: velden alleen-lezen met uitleg; de NS-domein-hulp laat de vastgezette hostnaam staan", async () => {
    renderWithTrpc(<DnsNameservers />, {
      ...en,
      patch: patchOverview((o) => ({ ...o, envOverride: true, nameservers: o.nameservers.map((n) => (n.role === "primary" ? { ...n, locked: { hostname: true, ipv4: true, ipv6: false } } : n)) })),
    });
    expect((await screen.findByTestId("dns-ns-override")).textContent).toMatch(/DNS_PRIMARY_OVERRIDE=1 .*the host name, the IPv4 address of the primary/);
    expect(host(1).readOnly).toBe(true);
    expect((screen.getByTestId("dns-ns-v4-1") as HTMLInputElement).readOnly).toBe(true);
    expect(host(2).readOnly).toBe(false);
    expect(screen.getByTestId("dns-ns-hint-1").textContent).toContain("Set by panel.env");
    fireEvent.change(screen.getByLabelText("NS domain"), { target: { value: "harbor-panel.test" } });
    fireEvent.click(screen.getByTestId("dns-ns-apply-domain"));
    expect([1, 2].map((n) => host(n).value)).toEqual(["ns1.panel.test", "ns2.harbor-panel.test"]);
  });

  it("waarschuwing: primaire zonder IP (en uitgeschakelde DNS)", async () => {
    renderWithTrpc(<DnsNameservers />, {
      ...en,
      patch: patchOverview((o) => ({ ...o, dnsEnabled: false, warnings: [{ kind: "primary_off", message: "" }, { kind: "primary_no_ip", message: "" }] })),
    });
    expect((await screen.findByTestId("dns-ns-warning-primary_no_ip")).textContent).toMatch(/has no IP address/);
    expect(screen.getByTestId("dns-ns-warning-primary_off").textContent).toMatch(/switched off/);
  });
});

describe("Beheer › Nodes › DNS", () => {
  const node: Node = { id: 1, name: "node1", fqdn: "node1.test", daemonPort: 8080, sftpPort: 2022, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null, diskQuotaMode: "soft", isLocal: false, supportsDomains: true, publicPort: 443, publicIp: null, joinState: null, httpRelayNodeId: null, httpMode: "direct", role: "full" };
  it("link naar het overzicht en vertaalde waarschuwing over de primaire", async () => {
    renderWithTrpc(<NodeDns node={node} />, {
      ...en,
      patch: (mock) => {
        const n = mock.admin.nodes as unknown as Record<string, (o: unknown) => unknown>;
        const orig = n.dnsStatus!;
        n.dnsStatus = async (o: unknown) => ({ ...((await orig(o)) as object), available: true, warnings: [{ kind: "primary_no_ip", message: "raw" }] });
      },
    });
    expect((await screen.findByTestId("dns-overview-link")).getAttribute("href")).toBe("/admin/settings/dns-server#nameservers");
    expect(screen.getByTestId("dns-warnings").textContent).toMatch(/The primary nameserver has no IP address: this node gets no configuration/);
  });
});
