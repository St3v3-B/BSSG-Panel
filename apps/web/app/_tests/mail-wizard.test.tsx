// @vitest-environment jsdom
/** Mail-wizard (Beheer > Mail): stappen uit de systeemcheck en de DNS van de mailserver, tegen de mock. */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { MailCheckReport, MailDomain, MailHostDns } from "@panel/api";
import { MailSetupWizard } from "@/app/_components/mail/wizard";
import { checkStep, dnsStep, hostnameStep } from "@/app/_components/mail/wizard-steps";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/admin/mail", useParams: () => ({}) }));
beforeAll(() => {
  Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });
});
afterEach(cleanup);

const HOST = "mail.panel.test";
const report = (system: unknown, extra: MailCheckReport["checks"] = []): MailCheckReport => ({
  checkedAt: new Date(),
  ok: false,
  checks: [{ id: "helo", ok: true, required: true, detail: "", hint: null, data: system === undefined ? null : { system } }, ...extra],
});

describe("hostnameStep", () => {
  it("in orde als de hostnaam de mail-hostnaam is en /etc/hosts hem niet op loopback zet", () => {
    expect(hostnameStep(report({ hostname: "Mail.Panel.Test.", hosts: [{ ip: "203.0.113.10", names: [HOST] }] }), HOST)).toMatchObject({ state: "ok", issues: [] });
  });
  it("127.0.1.1 in /etc/hosts, korte naam, andere naam", () => {
    const r = hostnameStep(report({ hostname: "mail", hosts: [{ ip: "127.0.1.1", names: [HOST, "mail"] }] }), HOST);
    expect(r.state).toBe("fail");
    expect(r.issues.map((i) => i.kind)).toEqual(["not_fqdn", "loopback"]);
    expect(hostnameStep(report({ hostname: "vps1.example.test", hosts: [] }), HOST).issues).toEqual([{ kind: "mismatch", hostname: "vps1.example.test" }]);
    expect(hostnameStep(report({ hostname: HOST, hosts: [{ ip: "::1", names: [HOST] }] }), HOST).state).toBe("fail");
  });
  it("onbekend zonder data van de daemon (oude versie) of zonder rapport", () => {
    expect(hostnameStep(report(undefined), HOST).state).toBe("unknown");
    expect(hostnameStep(null, HOST).state).toBe("unknown");
  });
});

describe("checkStep en dnsStep", () => {
  it("PTR-stap: rood bij een verplichte rode check, waarschuwing bij een optionele", () => {
    const r: MailCheckReport = {
      checkedAt: new Date(),
      ok: false,
      checks: [
        { id: "ptr", ok: false, required: true, detail: "x", hint: null, data: null },
        { id: "fcrdns", ok: true, required: true, detail: "", hint: null, data: null },
        { id: "blacklists", ok: false, required: false, detail: "could not verify", hint: null, data: null },
      ],
    };
    expect(checkStep(r, "ptr").state).toBe("fail");
    expect(checkStep(r, "blacklists").state).toBe("warn");
    expect(checkStep(r, "certificate").state).toBe("unknown");
  });
  it("DNS-stap: ontbrekende A-record is rood, ongecontroleerd is onbekend, domein met fouten is een waarschuwing", () => {
    const rec = (status: "ok" | "missing" | "unchecked") => ({ id: "a" as const, type: "A" as const, name: HOST, value: "203.0.113.10", priority: null, required: false, status, actual: [], where: "dns" as const });
    const host = (status: "ok" | "missing" | "unchecked"): MailHostDns => ({ mailHostname: HOST, active: true, records: [rec(status)], auto: null, checkedAt: null });
    const dom = { domain: "panel.test", verifiedAt: new Date(), dnsStatus: "error" } as MailDomain;
    expect(dnsStep(host("missing"), []).state).toBe("fail");
    expect(dnsStep(host("unchecked"), []).state).toBe("unknown");
    expect(dnsStep(host("ok"), [dom]).state).toBe("warn");
    expect(dnsStep(host("ok"), []).state).toBe("ok");
  });
});

describe("MailSetupWizard", () => {
  it("toont vijf stappen; /etc/hosts op loopback en de PTR bij de hoster; opnieuw controleren draait de systeemcheck (NL)", async () => {
    const { bodies } = renderWithTrpc(<MailSetupWizard host="mail.panel.test" />, { session: sessionFor("admin"), locale: "nl" });
    const wizard = await screen.findByTestId("mail-wizard");
    for (const s of ["hostname", "ptr", "dns", "certificate", "blacklists"]) expect(within(wizard).getByTestId(`wizard-step-${s}`)).toBeTruthy();
    // Zonder rapport: niet gecontroleerd; na "opnieuw controleren" het rapport van de mock (PTR fout, /etc/hosts op 127.0.1.1).
    fireEvent.click(within(screen.getByTestId("wizard-step-hostname")).getByTestId("wizard-recheck"));
    await waitFor(() => expect(bodies.some((b) => b.path === "mail.checks.run")).toBe(true));
    await waitFor(() => expect(screen.getByTestId("wizard-step-hostname").getAttribute("data-state")).toBe("fail"));
    expect(screen.getByTestId("wizard-hostname-loopback").textContent).toContain("127.0.1.1");
    expect(screen.getByTestId("wizard-step-ptr").getAttribute("data-state")).toBe("fail");
    expect(screen.getByTestId("wizard-step-ptr").textContent).toContain("bij de provider van het IP-adres");
    expect(screen.getByTestId("wizard-step-certificate").getAttribute("data-state")).toBe("ok");
  });
});
