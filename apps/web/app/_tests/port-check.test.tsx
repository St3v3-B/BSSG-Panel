// @vitest-environment jsdom
/** Bereikbaarheidstest in de UI: open/dicht/onbekend per poort, concrete port-forward-tekst, eerlijk "kon niet testen". */
import { cleanup, render, screen } from "@testing-library/react";
import type { PortCheckEntry, PortCheckResult } from "@panel/api";
import { afterEach, describe, expect, it } from "vitest";
import { PortCheckView, portHint } from "@/app/_components/port-check";
import { DICTS, LocaleProvider } from "@/app/_lib/i18n";

afterEach(cleanup);

const port = (o: Partial<PortCheckEntry>): PortCheckEntry => ({ port: 25565, protocol: "tcp", role: "game", label: null, state: "open", reason: null, host: "203.0.113.10", forwardTo: "192.168.178.20", latencyMs: 12, ...o });
const result = (o: Partial<PortCheckResult>): PortCheckResult => ({ vantage: { kind: "node", nodeName: "vps" }, unavailable: null, lanIp: "192.168.178.20", behindNat: true, ports: [], checkedAt: new Date(), ...o });

describe("portHint", () => {
  const t = DICTS.nl;
  it("achter NAT: port-forward naar het LAN-IP", () => {
    expect(portHint(port({ port: 19132, protocol: "udp" }), result({}), t)).toBe("Zet poort 19132/UDP in je router door naar 192.168.178.20.");
  });
  it("publiek LAN-IP (VPS): firewall", () => {
    expect(portHint(port({ forwardTo: "198.51.100.7" }), result({ lanIp: "198.51.100.7", behindNat: false }), DICTS.en)).toBe("Open port 25565/TCP in the firewall of the node (and of your hosting provider).");
  });
  it("LAN-IP onbekend: algemene tekst", () => {
    expect(portHint(port({ forwardTo: null }), result({ lanIp: null, behindNat: false }), t)).toContain("lokale IP-adres van de node");
  });
});

describe("PortCheckView", () => {
  it("toont per poort de stand en een waarschuwing met de stappen", () => {
    const r = result({ ports: [port({}), port({ port: 25566, state: "closed", reason: "timeout" }), port({ port: 25566, protocol: "udp", state: "unknown", reason: "no_reply" })] });
    render(
      <LocaleProvider initial="nl">
        <PortCheckView result={r} t={DICTS.nl} />
      </LocaleProvider>,
    );
    expect(screen.getByTestId("port-25565-tcp").textContent).toBe("Open");
    expect(screen.getByTestId("port-25566-tcp").textContent).toBe("Dicht");
    expect(screen.getByTestId("port-25566-udp").textContent).toBe("Onbekend");
    expect(screen.getByTestId("port-check-warning").textContent).toContain("Zet poort 25566/TCP in je router door naar 192.168.178.20.");
    expect(screen.getByText(/gemeten vanaf node vps/)).toBeTruthy();
  });
  it("geen meetpunt: eerlijk zeggen", () => {
    render(<PortCheckView result={result({ vantage: null, unavailable: "NO_EXTERNAL_VANTAGE", ports: [port({ state: "unknown", latencyMs: null })] })} t={DICTS.nl} />);
    expect(screen.getByText(/Kon niet van buitenaf testen/)).toBeTruthy();
    expect(screen.queryByTestId("port-check-warning")).toBeNull();
  });
});
