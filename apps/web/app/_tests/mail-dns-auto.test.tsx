// @vitest-environment jsdom
/**
 * Mailrecords automatisch zetten in de UI (tegen de mock): status per domein (eigen DNS / Cloudflare / zelf), botsingen
 * vervangen of houden, "Records opnieuw zetten", de DNS van de mailserver met de PTR bij de hoster, de samenvatting na
 * het aanzetten, de bevestiging bij uitzetten, en de antwoorden per resolver in de systeemcheck.
 */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Implementation, MailCheckReport } from "@panel/api";
import { DnsRecords } from "@/app/_components/mail/dns-records";
import { HostDnsCard } from "@/app/_components/mail/host-dns";
import { MailOverview } from "@/app/_components/mail/overview";
import { MailScopeProvider } from "@/app/_components/mail/scope";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/admin/mail", useParams: () => ({}) }));
beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});
afterEach(cleanup);

const nl = { session: sessionFor("admin"), locale: "nl" as const };
const en = { session: sessionFor("admin"), locale: "en" as const };
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("status per maildomein", () => {
  it("Cloudflare met een botsende MX: badges per record, vervangen haalt de botsing weg", async () => {
    const { bodies } = renderWithTrpc(<DnsRecords domainId={1} auto={false} />, nl);
    expect((await screen.findByTestId("dns-auto-title")).textContent).toBe("DNS: automatisch gezet via Cloudflare (panel.test)");
    expect(screen.getByTestId("dns-auto-title").dataset.via).toBe("cloudflare");
    const conflict = screen.getByTestId("dns-auto-conflict");
    expect(conflict.textContent).toContain("MX panel.test");
    expect(conflict.textContent).toContain("10 mx.oldhost.example");
    expect(within(screen.getByTestId("dns-record-mx")).getByTestId("dns-via").dataset.via).toBe("conflict");
    expect(within(screen.getByTestId("dns-record-spf")).getByTestId("dns-via").dataset.via).toBe("cloudflare");
    fireEvent.click(screen.getByTestId("dns-auto-replace"));
    await waitFor(() => expect(screen.queryByTestId("dns-auto-conflicts")).toBeNull());
    expect(inputs(bodies, "mail.domains.replaceDnsConflicts")).toEqual([{ id: 1 }]);
    expect(within(screen.getByTestId("dns-record-mx")).getByTestId("dns-via").dataset.via).toBe("cloudflare");
  });

  it("houden laat de records staan; opnieuw zetten roept syncDns aan", async () => {
    const { bodies } = renderWithTrpc(<DnsRecords domainId={1} auto={false} />, en);
    fireEvent.click(await screen.findByTestId("dns-auto-keep"));
    expect(screen.getByText("Kept. You can still replace them later here.")).toBeTruthy();
    expect(inputs(bodies, "mail.domains.replaceDnsConflicts")).toEqual([]);
    fireEvent.click(screen.getByTestId("dns-auto-sync"));
    expect(await screen.findByText("Records set again.")).toBeTruthy();
    expect(inputs(bodies, "mail.domains.syncDns")).toEqual([{ id: 1 }]);
  });

  it("zelf zetten: uitleg en per record 'Zelf zetten'", async () => {
    renderWithTrpc(<DnsRecords domainId={2} auto={false} />, nl);
    expect((await screen.findByTestId("dns-auto-title")).textContent).toBe("DNS: zet deze records zelf");
    expect(within(screen.getByTestId("dns-record-mx")).getByTestId("dns-via").dataset.via).toBe("manual");
  });

  it("klant op de eigen DNS", async () => {
    renderWithTrpc(
      <MailScopeProvider scope="user">
        <DnsRecords domainId={4} auto={false} />
      </MailScopeProvider>,
      { session: sessionFor("user"), locale: "nl" },
    );
    expect((await screen.findByTestId("dns-auto-title")).textContent).toBe("DNS: automatisch gezet via eigen DNS (blokgenoot.test)");
    expect(screen.queryByTestId("dns-auto-conflicts")).toBeNull();
  });
});

describe("mailserver", () => {
  it("DNS van de mailserver: host-records via eigen DNS, PTR apart bij de hoster, controleren", async () => {
    const { bodies } = renderWithTrpc(<HostDnsCard />, nl);
    const card = await screen.findByTestId("mail-host-dns");
    expect(within(card).getByTestId("dns-auto-title").textContent).toBe("DNS: automatisch gezet via eigen DNS (panel.test)");
    expect(within(card).getByTestId("dns-record-host_spf")).toBeTruthy();
    const ptr = within(card).getByTestId("mail-host-ptr");
    expect(ptr.textContent).toContain("Reverse DNS (PTR): bij je hoster");
    expect(within(ptr).getByTestId("dns-record-ptr").textContent).toContain("mail.panel.test");
    fireEvent.click(within(card).getByTestId("mail-host-dns-check"));
    await waitFor(() => expect(within(card).getByTestId("dns-record-a").querySelector("[data-testid=dns-status]")?.getAttribute("data-status")).toBe("ok"));
    fireEvent.click(within(card).getByTestId("mail-host-dns-sync"));
    await waitFor(() => expect(inputs(bodies, "mail.dns.sync")).toHaveLength(1));
  });

  it("uitzetten vraagt of de panelrecords weg moeten; aanzetten toont de samenvatting", async () => {
    const { bodies } = renderWithTrpc(<MailOverview />, nl);
    fireEvent.click(await screen.findByTestId("mail-toggle"));
    const box = await screen.findByTestId("mail-disable-dns");
    expect(box.textContent).toContain("Ook de DNS-records van het panel weghalen");
    fireEvent.click(within(box).getByRole("checkbox"));
    fireEvent.click(screen.getByTestId("mail-toggle-confirm"));
    await waitFor(() => expect(inputs(bodies, "mail.disable")).toEqual([{ removeDns: false }]));
  });

  it("samenvatting na aanzetten", async () => {
    renderWithTrpc(<MailOverview />, {
      ...nl,
      patch: (m: Implementation) => {
        const mail = m.mail as Mutable<typeof m.mail>;
        mail.status = (() => ({ configured: true, mailHostname: "mail.panel.test", reachable: true, enabled: false, containers: [], queue: null, vmailBytes: null, lastCheck: { checkedAt: new Date(), ok: true, failedRequired: [] }, counts: { domains: 1, mailboxes: 0, aliases: 0 } })) as typeof m.mail.status;
        mail.enable = (() => ({ ok: true as const, dns: { set: 14, manual: 2, conflicts: 1, domains: 1, ptr: { name: "203.0.113.10", value: "mail.panel.test" } } })) as typeof m.mail.enable;
      },
    });
    fireEvent.click(await screen.findByTestId("mail-toggle"));
    fireEvent.click(await screen.findByTestId("mail-toggle-confirm"));
    const s = await screen.findByTestId("mail-enable-summary");
    expect(s.textContent).toContain("14 records automatisch gezet, 3 zelf te doen (waaronder de PTR bij je hoster).");
    expect(s.textContent).toContain("1 bestaand record botst");
    expect(s.textContent).toContain("PTR: 203.0.113.10 → mail.panel.test");
  });
});

describe("systeemcheck: antwoorden per resolver", () => {
  it("host cachet een oude PTR: beide antwoorden en de TTL-hint", async () => {
    const report: MailCheckReport = {
      checkedAt: new Date(),
      ok: true,
      checks: [
        {
          id: "ptr",
          ok: true,
          required: true,
          detail: "203.0.113.10 → mail.panel.test",
          hint: null,
          data: {
            ipv4: { ip: "203.0.113.10", names: ["vmi1.hoster.test"] },
            resolvers: [
              {
                family: "ipv4",
                ip: "203.0.113.10",
                answers: [
                  { server: "1.1.1.1", names: ["mail.panel.test"], ttl: 86400, error: null },
                  { server: "8.8.8.8", names: ["mail.panel.test"], ttl: 86400, error: null },
                  { server: "host", names: ["vmi1.hoster.test"], ttl: null, error: null },
                ],
              },
            ],
          },
        },
      ],
    };
    renderWithTrpc(<MailOverview />, { ...nl, patch: (m: Implementation) => void ((m.mail.checks as Mutable<typeof m.mail.checks>).last = (() => report) as typeof m.mail.checks.last) });
    const box = await screen.findByTestId("mail-check-resolvers");
    expect(within(box).getByTestId("resolver-1.1.1.1").textContent).toContain("mail.panel.test");
    expect(within(box).getByTestId("resolver-host").textContent).toContain("vmi1.hoster.test");
    expect(box.textContent).toContain("tot 24 uur bewaren (TTL)");
  });
});
