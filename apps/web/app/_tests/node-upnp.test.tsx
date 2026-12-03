// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Implementation, Node } from "@panel/api";
import { NodeUpnp } from "@/app/_components/admin/node-upnp";
import { renderWithTrpc, sessionFor } from "./utils";

afterEach(cleanup);
const admin = { session: sessionFor("admin"), locale: "en" as const };
const node: Node = { id: 1, name: "node1", fqdn: "node1.test", daemonPort: 8080, sftpPort: 2022, maxRamMb: 0, maxDiskMb: 0, s3TargetId: null, diskQuotaMode: "soft", isLocal: true, supportsDomains: true, publicPort: 443, publicIp: null, joinState: null, httpRelayNodeId: null, httpMode: "direct", role: "full" };

describe("admin: UPnP", () => {
  it("staat uit, aanzetten met keuze, poorten tonen, uitzetten", async () => {
    const { bodies } = renderWithTrpc(<NodeUpnp node={node} />, admin);
    expect((await screen.findByTestId("upnp-state")).textContent).toBe("Off");
    expect(screen.queryByLabelText("SFTP")).toBeNull();
    fireEvent.click(screen.getByLabelText("Open ports automatically"));
    expect((screen.getByLabelText("Mail") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByLabelText("Websites (80 and 443)"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(bodies.filter((b) => b.path === "admin.nodes.setUpnp")[0]?.input).toEqual({ id: 1, settings: { enabled: true, games: true, sftp: true, web: false, mail: false } }));
    expect((await screen.findByTestId("upnp-ports")).textContent).toMatch(/2022\/tcp.*SFTP.*Open/);
    fireEvent.click(screen.getByLabelText("Open ports automatically"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByTestId("upnp-ports")).toBeNull());
  });

  it("oude daemon en dubbele router (Nederlands)", async () => {
    const patch = (over: object) => (mock: Implementation) => {
      const n = mock.admin.nodes as unknown as Record<string, (o: unknown) => unknown>;
      const orig = n.upnp!;
      n.upnp = async (o: unknown) => ({ ...((await orig(o)) as object), ...over });
    };
    renderWithTrpc(<NodeUpnp node={{ ...node, id: 2 }} />, { ...admin, locale: "nl", patch: patch({ doubleNat: true }) });
    expect(await screen.findByText(/geen publiek IP-adres/)).toBeTruthy();
    cleanup();
    renderWithTrpc(<NodeUpnp node={{ ...node, id: 2 }} />, { ...admin, patch: patch({ supported: false }) });
    expect(await screen.findByText(/too old/)).toBeTruthy();
  });
});
