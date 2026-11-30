// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Implementation } from "@panel/api";
import { ProductVersion, StageBadge } from "@/app/_components/branding";
import { UpdatesAdmin } from "@/app/_components/updates";
import { renderWithTrpc, sessionFor } from "./utils";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/", useParams: () => ({}) }));
beforeAll(() => {
  process.env.NEXT_PUBLIC_PANEL_MOCK = "1";
});
afterEach(cleanup);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
/** auth.branding met een andere versie/label dan de mock (0.9.0, beta). */
const branding = (over: { version?: string | null; stage?: string | null }) => (m: Implementation) => {
  const a = m.auth as Mutable<typeof m.auth>;
  const orig = a.branding;
  a.branding = async (opts) => ({ ...(await (orig as (o: typeof opts) => ReturnType<typeof orig>)(opts)), ...over });
};
const anon = { session: null, locale: "en" as const };

describe("versielabel (beta)", () => {
  it("toont 'Harbor Panel 0.9.0' met een badge 'Beta'", async () => {
    renderWithTrpc(<ProductVersion />, anon);
    const el = await screen.findByTestId("product-version");
    expect(el.textContent).toBe("Harbor Panel 0.9.0Beta");
    expect(el.getAttribute("title")).toBe("Harbor Panel 0.9.0 beta");
    expect(screen.getByTestId("stage-badge").textContent).toBe("Beta");
  });

  it("zonder label: geen badge, alleen naam en versie", async () => {
    renderWithTrpc(<ProductVersion />, { ...anon, patch: branding({ stage: null }) });
    const el = await screen.findByTestId("product-version");
    expect(el.textContent).toBe("Harbor Panel 0.9.0");
    expect(screen.queryByTestId("stage-badge")).toBeNull();
  });

  it("zonder versie (ontwikkelcheckout): naam en badge", async () => {
    renderWithTrpc(<ProductVersion />, { ...anon, patch: branding({ version: null, stage: "rc" }) });
    expect((await screen.findByTestId("product-version")).textContent).toBe("Harbor PanelRc");
  });

  it("StageBadge los: niets zonder label", async () => {
    renderWithTrpc(
      <div data-testid="wrap">
        <StageBadge />
      </div>,
      { ...anon, patch: branding({ stage: null }) },
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId("wrap").textContent).toBe("");
  });

  it("Beheer > Updates: badge naast de huidige versie, de versie zelf blijft alleen het nummer", async () => {
    renderWithTrpc(<UpdatesAdmin />, { session: sessionFor("admin"), locale: "en" });
    expect(await screen.findByTestId("stage-badge")).toBeTruthy();
    expect(screen.getByTestId("current-version").textContent).not.toMatch(/beta/i);
  });
});
