// @vitest-environment jsdom
/** Delen in de UI: uitnodigen per e-mail bij Server › Gebruikers, de uitnodigingspagina, en het tabblad Delen van een zone. */
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DnsZoneView } from "@/app/_components/dns/zone-detail";
import { SubuserManager } from "@/app/_components/server/subuser-manager";
import { ResourceInviteAccept } from "@/app/_components/sharing/invite-accept";
import { renderWithTrpc, sessionFor } from "./utils";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace: vi.fn() }), usePathname: () => "/", useParams: () => ({}), useSearchParams: () => new URLSearchParams() }));
const assign = vi.fn();
beforeEach(() => {
  push.mockReset();
  assign.mockReset();
  Object.defineProperty(window, "location", { configurable: true, value: { ...window.location, assign } });
});
afterEach(cleanup);

const UUID = "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6";
const TOKEN = "mocktoken-aaaaaaaaaaaaaaaaaaaaaaaa";
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("Server › Gebruikers: uitnodigen per e-mail", () => {
  it("een e-mailadres stuurt een uitnodiging; daarna staat hij bij 'Uitgenodigd, wacht op account' en kan hij worden ingetrokken", async () => {
    const r = renderWithTrpc(<SubuserManager uuid={UUID} />, { session: sessionFor("admin"), locale: "nl" });
    const who = await screen.findByLabelText("Discord-ID, gebruikersnaam of e-mailadres");
    fireEvent.change(who, { target: { value: "Nieuw@Example.test" } });
    const send = screen.getByRole("button", { name: /Uitnodiging sturen/ });
    fireEvent.click(send);
    expect((await screen.findByTestId("invite-sent")).textContent).toContain("nieuw@example.test");
    expect(inputs(r.bodies, "invites.create")[0]).toMatchObject({ resource: { kind: "server", uuid: UUID }, email: "Nieuw@Example.test", permissions: ["console.read", "console.write", "power", "files.read", "files.write"] });
    const pending = await screen.findByTestId("pending-invites");
    expect(pending.textContent).toContain("Uitgenodigd, wacht op account");
    expect(within(pending).getByTestId("invite-row").textContent).toContain("nieuw@example.test");
    // Rechten wijzigen vóór acceptatie.
    fireEvent.click(within(pending).getByRole("button", { name: "Rechten wijzigen" }));
    fireEvent.click(within(pending).getByRole("button", { name: "Opslaan" }));
    await waitFor(() => expect(inputs(r.bodies, "invites.update")).toHaveLength(1));
    fireEvent.click(within(pending).getByRole("button", { name: "Opnieuw versturen" }));
    await waitFor(() => expect(inputs(r.bodies, "invites.resend")).toHaveLength(1));
    fireEvent.click(within(pending).getByRole("button", { name: "Uitnodiging voor nieuw@example.test intrekken" }));
    fireEvent.click(within(pending).getByRole("button", { name: "Echt intrekken" }));
    await waitFor(() => expect(screen.queryByTestId("pending-invites")).toBeNull());
  });

  it("een naam of Discord-ID voegt direct toe (zoals voorheen)", async () => {
    const r = renderWithTrpc(<SubuserManager uuid={UUID} />, { session: sessionFor("admin"), locale: "en" });
    fireEvent.change(await screen.findByLabelText("Discord ID, username or e-mail address"), { target: { value: "blokgenoot" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));
    await waitFor(() => expect(inputs(r.bodies, "subusers.invite")[0]).toMatchObject({ uuid: UUID, who: "blokgenoot" }));
    expect(inputs(r.bodies, "invites.create")).toEqual([]);
  });
});

describe("uitnodigingspagina /invite/r/<token>", () => {
  it("zonder account: gebruikersnaam en wachtwoord kiezen, dan naar de server", async () => {
    const r = renderWithTrpc(<ResourceInviteAccept token={TOKEN} />, { session: null, locale: "nl" });
    expect((await screen.findByTestId("rinvite")).textContent).toContain("sanne heeft je uitgenodigd voor de gameserver");
    expect(screen.getByTestId("rinvite-login").getAttribute("href")).toBe(`/login?redirectTo=${encodeURIComponent(`/invite/r/${TOKEN}`)}`);
    const create = screen.getByTestId("rinvite-create");
    fireEvent.change(screen.getByLabelText("Gebruikersnaam"), { target: { value: "Nieuwe.Speler" } });
    fireEvent.change(screen.getByLabelText("Wachtwoord"), { target: { value: "een lang wachtwoord" } });
    fireEvent.change(screen.getByLabelText("Wachtwoord herhalen"), { target: { value: "iets anders!!" } });
    expect(create).toHaveProperty("disabled", true);
    expect(screen.getByText("De wachtwoorden zijn niet gelijk.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Wachtwoord herhalen"), { target: { value: "een lang wachtwoord" } });
    fireEvent.click(create);
    await waitFor(() => expect(assign).toHaveBeenCalledWith(`/servers/${UUID}`));
    expect(inputs(r.bodies, "invites.acceptNew")[0]).toEqual({ token: TOKEN, username: "nieuwe.speler", password: "een lang wachtwoord" });
  });

  it("ingelogd: één klik om te accepteren", async () => {
    const r = renderWithTrpc(<ResourceInviteAccept token={TOKEN} />, { session: sessionFor("admin"), locale: "en" });
    fireEvent.click(await screen.findByTestId("rinvite-accept"));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(inputs(r.bodies, "invites.accept")[0]).toEqual({ token: TOKEN });
    expect(screen.queryByTestId("rinvite-create")).toBeNull();
  });

  it("ongeldige link: dezelfde melding", async () => {
    renderWithTrpc(<ResourceInviteAccept token="onbekend-token-aaaaaaaaaaaaaaaa" />, { session: null, locale: "nl" });
    expect((await screen.findByTestId("rinvite-invalid")).textContent).toContain("Deze uitnodiging werkt niet");
  });
});

describe("DNS-zone › Delen", () => {
  it("eigenaar: tabblad Delen, delen op naam met een rol en per e-mail", async () => {
    const r = renderWithTrpc(<DnsZoneView id={1} />, { session: sessionFor("user"), locale: "nl" });
    fireEvent.click(await screen.findByRole("tab", { name: /Delen/ }));
    const share = await screen.findByTestId("dns-share");
    fireEvent.change(within(share).getByLabelText("Discord-ID, gebruikersnaam of e-mailadres"), { target: { value: "sanne" } });
    fireEvent.change(within(share).getByLabelText("Rol"), { target: { value: "read" } });
    expect(share.textContent).toContain("De zone bekijken en het zonebestand exporteren.");
    fireEvent.click(within(share).getByTestId("dns-share-add"));
    await waitFor(() => expect(inputs(r.bodies, "dns.members.add")[0]).toEqual({ id: 1, who: "sanne", role: "read" }));
    expect(await within(share).findByTestId("dns-member-row")).toBeTruthy();
    fireEvent.change(within(share).getByLabelText("Discord-ID, gebruikersnaam of e-mailadres"), { target: { value: "gast@example.test" } });
    expect(within(share).getByTestId("dns-share-add").textContent).toContain("Uitnodiging sturen");
    fireEvent.click(within(share).getByTestId("dns-share-add"));
    await waitFor(() => expect(inputs(r.bodies, "invites.create")[0]).toMatchObject({ resource: { kind: "dns_zone", zoneId: 1 }, email: "gast@example.test", dnsRole: "read" }));
    expect((await within(share).findByTestId("pending-invites")).textContent).toContain("gast@example.test");
  });

  it("lid (alleen lezen): geen Delen, geen importeren, wel exporteren en 'Stop met deze zone'", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const r = renderWithTrpc(<DnsZoneView id={2} />, { session: sessionFor("user"), locale: "en" });
    expect((await screen.findByTestId("dns-zone-shared")).textContent).toContain("Shared with you by sanne");
    expect(screen.queryByRole("tab", { name: /Share/ })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Import & export/ }));
    expect(await screen.findByTestId("dns-export")).toBeTruthy();
    expect(screen.queryByTestId("dns-import-run")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Nameservers/ }));
    expect(await screen.findByTestId("dns-check")).toBeTruthy();
    expect(screen.queryByTestId("dns-check-run")).toBeNull();
    expect(screen.queryByTestId("dns-delete-zone")).toBeNull();
    expect(screen.queryByTestId("dns-dnssec-toggle")).toBeNull();
    fireEvent.click(screen.getByTestId("dns-zone-leave"));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/dns"));
    expect(inputs(r.bodies, "dns.members.leave")[0]).toEqual({ id: 2 });
    confirm.mockRestore();
  });
});
