// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Implementation, Node } from "@panel/api";
import { NodeDns } from "@/app/_components/admin/node-dns";
import { renderWithTrpc, sessionFor } from "./utils";

afterEach(cleanup);
const admin = { session: sessionFor("admin"), locale: "en" as const };
const input = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);
const node1: Node = { id: 1, name: "node1", fqdn: "node1.test", daemonPort: 8080, sftpPort: 2022, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null, diskQuotaMode: "soft", isLocal: false, supportsDomains: true, publicPort: 443, publicIp: null, joinState: null, httpRelayNodeId: null, httpMode: "direct", role: "full" };

/** De mock kent alleen de lokale node; doe alsof het een remote node is. */
const remote = (mock: Implementation) => {
  const n = mock.admin.nodes as unknown as Record<string, (o: unknown) => unknown>;
  for (const k of ["dnsStatus", "setDns", "rotateDnsTsig"]) {
    const orig = n[k]!;
    n[k] = async (o: unknown) => ({ ...((await orig(o)) as object), available: true });
  }
};

describe("admin: node als secundaire nameserver", () => {
  it("lokale node: alleen de uitleg (daar draait de primaire)", async () => {
    renderWithTrpc(<NodeDns node={{ ...node1, isLocal: true }} />, admin);
    expect(await screen.findByText(/runs the primary nameserver/)).toBeTruthy();
    expect(screen.queryByTestId("dns-form")).toBeNull();
    expect(screen.getByTestId("dns-warnings").textContent).toMatch(/Only one nameserver/);
  });

  it("aanzetten met voorstel (hostnaam + IP van de node), zones in sync, glue, roteren, poort controleren, uitzetten", async () => {
    const { bodies } = renderWithTrpc(<NodeDns node={node1} />, { ...admin, patch: remote });
    fireEvent.click(await screen.findByTestId("dns-enable"));
    expect((screen.getByLabelText("NS host name") as HTMLInputElement).value).toBe("ns2.panel.test");
    expect((screen.getByLabelText("IPv4 address") as HTMLInputElement).value).toBe("198.51.100.20");
    fireEvent.change(screen.getByLabelText("IPv6 address (optional)"), { target: { value: "2001:db8::20" } });
    fireEvent.click(screen.getByTestId("dns-save"));
    await screen.findByText(/The primary and the node are updated/);
    expect(input(bodies, "admin.nodes.setDns")[0]).toEqual({ id: 1, enabled: true, hostname: "ns2.panel.test", ipv4: "198.51.100.20", ipv6: "2001:db8::20" });
    expect((await screen.findByTestId("dns-health")).textContent).toBe("In sync");
    expect(screen.getByTestId("dns-tsig").textContent).toMatch(/panel-ns-node1-g1\./);
    expect(screen.getByTestId("dns-zones").textContent).toMatch(/example\.test\./);
    expect(screen.getByTestId("dns-nameservers").textContent).toMatch(/ns1\.panel\.test.*primary/);
    expect(screen.getByTestId("dns-glue").textContent).toMatch(/ns2\.panel\.test AAAA 2001:db8::20/);
    expect(screen.queryByTestId("dns-warnings")).toBeNull();

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByTestId("dns-rotate"));
    await waitFor(() => expect(screen.getByTestId("dns-tsig").textContent).toMatch(/panel-ns-node1-g2\./));
    confirm.mockRestore();

    fireEvent.click(screen.getByTestId("dns-port-check"));
    expect((await screen.findByText(/UDP and TCP reachable/)).textContent).toBeTruthy();

    fireEvent.click(screen.getByTestId("dns-disable"));
    await waitFor(() => expect(input(bodies, "admin.nodes.setDns").at(-1)).toMatchObject({ enabled: false }));
    expect(await screen.findByTestId("dns-enable")).toBeTruthy();
  });

  it("Nederlands", async () => {
    renderWithTrpc(<NodeDns node={node1} />, { ...admin, locale: "nl", patch: remote });
    fireEvent.click(await screen.findByTestId("dns-enable"));
    expect(screen.getByLabelText("NS-hostnaam")).toBeTruthy();
    expect(screen.getByText(/sta 53\/udp en 53\/tcp van overal toe/)).toBeTruthy();
  });
});
