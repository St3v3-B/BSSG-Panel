// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainManager } from "@/app/_components/domains/domain-manager";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => "/", useParams: () => ({}) }));
afterEach(cleanup);

const SITE = "c0ffee00-1234-4abc-8def-0123456789ab";
const inputs = (bodies: Array<{ path: string; input: unknown }>, p: string) => bodies.filter((b) => b.path === p).map((b) => b.input);

describe("domeinverificatie op de domeinpagina", () => {
  it("nieuw domein: TXT-instructie, Controleer nu maakt het actief (NL)", async () => {
    const { bodies } = renderWithTrpc(<DomainManager uuid={SITE} />, { session: sessionFor("user"), locale: "nl" });
    expect((await screen.findByTestId("domain-verify-hint")).textContent).toContain("bssg-verify=mock-token-0123456789ab");
    fireEvent.change(screen.getByLabelText("Domein"), { target: { value: "klant.test" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /laten doorsturen/ })); // geen www
    fireEvent.click(screen.getByRole("button", { name: /Toevoegen/ }));
    const panel = await screen.findByTestId("domain-verification");
    expect(panel.textContent).toContain("Bewijs dat dit domein van jou is");
    expect(panel.textContent).toContain("_bssg-verify.klant.test");
    expect(screen.getByTestId("verify-value").textContent).toContain("bssg-verify=mock-token-0123456789ab");
    const card = screen.getAllByTestId("domain-card").find((c) => c.querySelector("a")?.textContent?.includes("klant.test"))!;
    expect(within(card).getByTestId("activation-badge").textContent).toContain("Nog niet actief, wacht op DNS");
    expect(within(card).getByTestId("activation-info").textContent).toContain("We controleren automatisch");
    // Een gewone gebruiker ziet geen admin-knop.
    expect(screen.queryByRole("button", { name: /Markeer als geverifieerd/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Controleer nu/ }));
    await waitFor(() => expect(screen.queryByTestId("domain-verification")).toBeNull());
    expect(inputs(bodies, "domains.verify")).toHaveLength(1);
  });

  it("admin: knop om zonder DNS te markeren (EN)", async () => {
    const { bodies } = renderWithTrpc(<DomainManager uuid={SITE} />, { session: sessionFor("admin"), locale: "en" });
    fireEvent.change(await screen.findByLabelText("Domain"), { target: { value: "shop.example.test" } });
    fireEvent.click(screen.getByRole("button", { name: /Add/ }));
    // www gaat standaard mee: twee ongeverifieerde domeinen
    expect((await screen.findAllByTestId("domain-verification"))[0]!.textContent).toContain("Prove that this domain is yours");
    fireEvent.click((await screen.findAllByRole("button", { name: /Mark as verified/ }))[0]!);
    await waitFor(() => expect(inputs(bodies, "domains.verify")).toContainEqual({ id: expect.any(Number), force: true }));
  });
});
