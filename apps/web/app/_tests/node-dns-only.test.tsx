// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Implementation } from "@panel/api";
import { NodeDetail, NodesAdmin } from "@/app/_components/admin/nodes";
import { CreateServerForm } from "@/app/_components/create-server-form";
import { renderWithTrpc, sessionFor } from "./utils";

afterEach(cleanup);
const admin = { session: sessionFor("admin"), locale: "en" as const };
const input = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

/** Maakt node 1 van de mock een DNS-only remote node en voegt een tweede (DNS-only) node aan de lijst toe. */
const dnsOnly = (mock: Implementation) => {
  const n = mock.admin.nodes as unknown as Record<string, (o: unknown) => unknown>;
  const get = n.get!;
  const list = n.list!;
  n.get = async (o: unknown) => {
    const d = (await get(o)) as Record<string, unknown>;
    return { ...d, role: "dns", isLocal: false, supportsDomains: false, publicPort: 8443, health: { ...(d.health as object), role: "dns" } };
  };
  n.list = async (o: unknown) => {
    const l = (await list(o)) as Array<Record<string, unknown>>;
    return [...l, { ...l[0], id: 77, name: "ns-only", fqdn: "ns.panel.test", isLocal: false, supportsDomains: false, publicPort: 8443, role: "dns" }];
  };
};

describe("admin: DNS-only node", () => {
  it("detail: label 'Only DNS', DNS-kaart en status; geen allocaties, servers, onderhoud, NPM, relay of MariaDB", async () => {
    renderWithTrpc(<NodeDetail id={1} onDeleted={() => {}} />, { ...admin, patch: dnsOnly });
    expect((await screen.findAllByTestId("node-dns-only-badge"))[0]!.textContent).toBe("Only DNS");
    expect(screen.getByTestId("node-dns-only-note").textContent).toMatch(/never places servers/);
    expect(await screen.findByTestId("node-dns")).toBeTruthy();
    expect(screen.queryByTestId("node-maintenance")).toBeNull();
    expect(screen.queryByTestId("node-npm")).toBeNull();
    expect(screen.queryByText("Allocations")).toBeNull();
    expect(screen.queryByTestId("node-relay")).toBeNull();
  });

  it("lijst: label op de kaart, geen capaciteit; aanmaken als 'Only DNS' stuurt role dns zonder allocaties", async () => {
    const { bodies } = renderWithTrpc(<NodesAdmin />, { ...admin, patch: dnsOnly });
    const cards = await screen.findAllByTestId("node-card");
    const dnsCard = cards.find((c) => c.textContent?.includes("ns-only"))!;
    expect(dnsCard.textContent).toMatch(/Only DNS/);
    expect(dnsCard.textContent).toMatch(/no capacity for servers/);
    fireEvent.click(screen.getByRole("button", { name: /Add node/ }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "ns3" } });
    fireEvent.click(screen.getByTestId("node-dns-only"));
    expect(screen.queryByTestId("node-supports-domains")).toBeNull();
    expect(screen.queryByLabelText(/Allocation/)).toBeNull();
    fireEvent.submit(screen.getByLabelText("Name").closest("form")!);
    await waitFor(() => expect(input(bodies, "admin.nodes.createJoin")).toHaveLength(1));
    expect(input(bodies, "admin.nodes.createJoin")[0]).toMatchObject({ name: "ns3", role: "dns", supportsDomains: false, allocationPorts: "", httpRelayNodeId: null, publicPort: 8443 });
  });

  it("server aanmaken: DNS-only nodes staan niet in de keuzelijst", async () => {
    renderWithTrpc(<CreateServerForm onCreated={() => {}} />, { ...admin, patch: dnsOnly });
    await waitFor(() => expect(document.querySelectorAll("option").length).toBeGreaterThan(0));
    const names = [...document.querySelectorAll("option")].map((o) => o.textContent);
    expect(names.some((t) => t?.includes("ns-only"))).toBe(false);
    expect(names.some((t) => t?.includes("node1"))).toBe(true);
  });
});
