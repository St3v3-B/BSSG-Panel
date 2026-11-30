// @vitest-environment jsdom
/**
 * Automatische activering in de UI: badges (wacht op DNS, actief, certificaat, verlopen), de uitleg met laatste en
 * volgende controle, de indicator op "Mijn servers", en het vanzelf omspringen na een realtime-bericht `domain.changed`.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Domain, DomainActivation, RealtimeEvent, ServerSummary } from "@panel/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivationBadge, ActivationInfo } from "@/app/_components/domains/activation";
import { DomainManager } from "@/app/_components/domains/domain-manager";
import { ServerCard } from "@/app/_components/server-card";
import { LocaleProvider } from "@/app/_lib/i18n";
import type { SourceLike } from "@/app/_lib/realtime/connection";
import { RealtimeProvider } from "@/app/_lib/realtime/provider";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: () => {} }), usePathname: () => "/", useParams: () => ({}), useSearchParams: () => new URLSearchParams() }));
afterEach(cleanup);

const SITE = "c0ffee00-1234-4abc-8def-0123456789ab";
const now = Date.now();
const pending: DomainActivation = { state: "pending", since: new Date(now - 60_000), lastCheckAt: new Date(now - 30_000), nextCheckAt: new Date(now + 4 * 60_000), lastResult: "missing", expiresAt: new Date(now + 14 * 86_400_000) };
const nl = (ui: React.ReactElement) => render(<LocaleProvider initial="nl">{ui}</LocaleProvider>);
const en = (ui: React.ReactElement) => render(<LocaleProvider initial="en">{ui}</LocaleProvider>);

describe("badges", () => {
  it("wacht op DNS (oranje), actief (groen), certificaat wordt aangevraagd, verlopen", () => {
    nl(<ActivationBadge item={{ activation: pending, verifiedAt: null }} />);
    let b = screen.getByTestId("activation-badge");
    expect(b.textContent).toContain("Nog niet actief, wacht op DNS");
    expect(b.className).toContain("text-warning");
    cleanup();
    nl(<ActivationBadge item={{ verifiedAt: new Date() }} sslStatus="active" />);
    b = screen.getByTestId("activation-badge");
    expect(b.textContent).toContain("Actief");
    expect(b.className).toContain("text-success");
    cleanup();
    nl(<ActivationBadge item={{ verifiedAt: new Date() }} sslStatus="issuing" />);
    expect(screen.getByTestId("activation-badge").textContent).toContain("Certificaat wordt aangevraagd");
    cleanup();
    en(<ActivationBadge item={{ activation: { ...pending, state: "expired", nextCheckAt: null }, verifiedAt: null }} />);
    expect(screen.getByTestId("activation-badge").textContent).toContain("Not active, automatic check stopped");
  });

  it("uitleg: we controleren automatisch, laatst gecontroleerd en volgende controle (NL en EN)", () => {
    nl(<ActivationInfo item={{ activation: pending, verifiedAt: null }} />);
    const t = screen.getByTestId("activation-info").textContent!;
    expect(t).toContain("We controleren automatisch");
    expect(t).toContain("Laatst gecontroleerd");
    expect(t).toMatch(/Volgende controle over ongeveer [45] minuten/);
    cleanup();
    en(<ActivationInfo item={{ activation: { ...pending, nextCheckAt: new Date(Date.now() + 20_000) }, verifiedAt: null }} />);
    expect(screen.getByTestId("activation-info").textContent).toContain("Next check within a minute");
    cleanup();
    nl(<ActivationInfo item={{ verifiedAt: new Date() }} />);
    expect(screen.queryByTestId("activation-info")).toBeNull();
  });
});

describe("Mijn servers", () => {
  it("kleine indicator bij een website met een domein dat nog niet actief is", async () => {
    const server = { uuid: SITE, shortId: SITE.slice(0, 8), name: "Site", type: "web", status: "online", templateName: "PHP", templateSlug: "php", nodeName: "node1", primaryAddress: "klant.test", limits: { cpuPct: 100, ramMb: 256, swapMb: 0, diskMb: 1024 }, isOwner: true, owner: { id: 2, discordId: "1", name: "x", avatarUrl: null }, suspended: null, imageUpdate: { policy: null, effectivePolicy: "notify", available: false, reinstallRequired: false, checkedAt: null }, pendingDomains: ["klant.test", "www.klant.test"] } as unknown as ServerSummary;
    renderWithTrpc(<ServerCard server={server} />, { session: sessionFor("user"), locale: "nl" });
    const b = await screen.findByTestId("pending-domains-badge");
    expect(b.textContent).toContain("2 domeinen nog niet actief");
    expect(b.getAttribute("title")).toBe("klant.test, www.klant.test");
  });
});

/** Nep-EventSource voor het realtime-kanaal. */
class FakeSource implements SourceLike {
  static last: FakeSource | null = null;
  readyState = 0;
  onopen: SourceLike["onopen"] = null;
  onmessage: SourceLike["onmessage"] = null;
  onerror: SourceLike["onerror"] = null;
  constructor() {
    FakeSource.last = this;
  }
  emit(e: RealtimeEvent) {
    this.readyState = 1;
    (this.onmessage as unknown as (ev: { data: string }) => void)?.({ data: JSON.stringify(e) });
  }
  close() {
    this.readyState = 2;
  }
}

describe("domeinpagina", () => {
  it("na toevoegen: oranje badge met uitleg; springt vanzelf om naar actief na domain.changed (zonder herladen)", async () => {
    let verified = false;
    renderWithTrpc(
      <RealtimeProvider options={{ createSource: () => new FakeSource() }}>
        <DomainManager uuid={SITE} />
      </RealtimeProvider>,
      {
        session: sessionFor("user"),
        locale: "nl",
        patch: (m) => {
          const list = m.domains.list;
          // De taak op de server verifieert het domein: de mock geeft het daarna als actief terug.
          Object.assign(m.domains, {
            list: async (o: Parameters<typeof list>[0]) => {
              const rows = (await list(o)) as Domain[];
              return rows.map((d) => (verified ? { ...d, verifiedAt: new Date(), verification: null, sslStatus: "active", activation: { ...pending, state: "active", nextCheckAt: null, lastResult: "ok", expiresAt: null } } : d));
            },
          });
        },
      },
    );
    act(() => FakeSource.last!.emit({ type: "hello", userId: 2, at: 0 }));
    const input = await screen.findByLabelText("Domein");
    fireEvent.change(input, { target: { value: "auto.test" } });
    fireEvent.click(screen.getByRole("checkbox", { name: /laten doorsturen/ }));
    fireEvent.click(screen.getByRole("button", { name: /Toevoegen/ }));
    const card = async () => (await screen.findAllByTestId("domain-card")).find((c) => c.querySelector("a")?.textContent?.includes("auto.test"))!;
    await waitFor(async () => expect(within(await card()).getByTestId("activation-badge").textContent).toContain("Nog niet actief, wacht op DNS"));
    expect(within(await card()).getByTestId("activation-info").textContent).toContain("We controleren automatisch");
    await waitFor(async () => expect(within(await card()).getByTestId("verify-point").textContent).toContain("203.0.113.10"));
    // De server meldt dat het domein actief is.
    verified = true;
    act(() => FakeSource.last!.emit({ type: "domain.changed", kind: "web", id: 1, uuid: SITE }));
    await waitFor(async () => expect(within(await card()).getByTestId("activation-badge").textContent).toContain("Actief"));
    expect(within(await card()).queryByTestId("domain-verification")).toBeNull();
  });
});
