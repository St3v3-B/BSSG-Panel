// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Implementation, ServerSummary } from "@panel/api";
import { getQueryKey } from "@trpc/react-query";
import { AdminServersList, VIEW_KEY, readServersView } from "@/app/_components/admin/servers-list";
import { applyRealtimeEvent } from "@/app/_lib/realtime/provider";
import { trpc } from "@/lib/trpc";
import { renderWithTrpc, sessionFor } from "./utils";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const admin = { session: sessionFor("admin"), locale: "en" as const };
const SMP = "8f6c1a2e-1b2c-4d3e-9f40-a1b2c3d4e5f6";

/** Legt de invoer van queries vast (de testhulp bewaart alleen die van mutaties). */
function spy(seen: { list: unknown[]; stats: string[]; sparks: string[][] }) {
  return (m: Implementation) => {
    const list = m.admin.servers.list;
    (m.admin.servers as Mutable<typeof m.admin.servers>).list = (o) => (seen.list.push(o.input), list(o));
    const servers = m.servers as Mutable<typeof m.servers>;
    const stats = servers.stats;
    servers.stats = (o) => (seen.stats.push(o.input.uuid), stats(o));
    const sparks = servers.statsSparklines;
    servers.statsSparklines = (o) => (seen.sparks.push(o.input.uuids), sparks(o));
  };
}
const fresh = () => ({ list: [] as unknown[], stats: [] as string[], sparks: [] as string[][] });

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Beheer > Servers: weergave Tabel / Kaarten", () => {
  it("standaard de tabel; wisselen naar kaarten toont dezelfde servers met eigenaar en onthoudt de keuze", async () => {
    renderWithTrpc(<AdminServersList />, admin);
    const rows = await screen.findAllByTestId("admin-server-row");
    const group = screen.getByRole("group", { name: "View" });
    expect(within(group).getByRole("button", { name: "Table" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(within(group).getByRole("button", { name: "Cards" }));
    const cards = await screen.findAllByTestId("server-card");
    expect(cards).toHaveLength(rows.length);
    expect(screen.queryByTestId("admin-server-table")).toBeNull();
    expect(within(group).getByRole("button", { name: "Cards" }).getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem(VIEW_KEY)).toBe("cards");
    // De eigenaar staat op elke kaart, ook bij servers van de admin zelf.
    const owners = screen.getAllByTestId("card-owner").map((o) => o.textContent);
    expect(owners).toHaveLength(cards.length);
    expect(owners).toContain("Owner: sanne");
    expect(owners).toContain("Owner: blokgenoot");
    // Adres en status zoals op het overzicht.
    const smp = cards.find((c) => c.textContent?.includes("SMP"))!;
    expect(smp.dataset.status).toBe("online");

    fireEvent.click(within(group).getByRole("button", { name: "Table" }));
    await screen.findAllByTestId("admin-server-row");
    expect(readServersView()).toBe("table");
  });

  it("de onthouden keuze geldt bij een nieuwe mount; zoeken en filters werken ook in de kaartweergave", async () => {
    localStorage.setItem(VIEW_KEY, "cards");
    const seen = fresh();
    renderWithTrpc(<AdminServersList />, { ...admin, patch: spy(seen) });
    await waitFor(() => expect(screen.getAllByTestId("server-card").length).toBeGreaterThan(1));
    expect(screen.queryByTestId("admin-server-table")).toBeNull();

    fireEvent.change(screen.getByLabelText("Search by name…"), { target: { value: "smp" } });
    await waitFor(() => expect(screen.getAllByTestId("server-card")).toHaveLength(1));
    expect(seen.list.at(-1)).toMatchObject({ search: "smp" });

    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "game" } });
    await waitFor(() => expect(seen.list.at(-1)).toMatchObject({ search: "smp", type: "game" }));
  });

  it("stats en sparklines alleen voor draaiende servers", async () => {
    localStorage.setItem(VIEW_KEY, "cards");
    const seen = fresh();
    renderWithTrpc(<AdminServersList />, { ...admin, patch: spy(seen) });
    await screen.findAllByTestId("server-card");
    await waitFor(() => expect(seen.sparks.length).toBeGreaterThan(0));
    expect(seen.sparks.at(-1)).toEqual([SMP]);
    await waitFor(() => expect(seen.stats).toContain(SMP));
    expect(new Set(seen.stats)).toEqual(new Set([SMP]));
    await screen.findByTestId("card-sparkline");
  });

  it("tabelweergave vraagt geen stats of sparklines op", async () => {
    const seen = fresh();
    renderWithTrpc(<AdminServersList />, { ...admin, patch: spy(seen) });
    await screen.findAllByTestId("admin-server-row");
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.stats).toEqual([]);
    expect(seen.sparks).toEqual([]);
  });

  it("kaarten buiten beeld pollen geen stats; zodra ze in beeld komen wel", async () => {
    const observers: Array<{ cb: IntersectionObserverCallback; els: Element[] }> = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        o: { cb: IntersectionObserverCallback; els: Element[] };
        constructor(cb: IntersectionObserverCallback) {
          this.o = { cb, els: [] };
          observers.push(this.o);
        }
        observe(el: Element) {
          this.o.els.push(el);
        }
        disconnect() {}
        unobserve() {}
        takeRecords() {
          return [];
        }
      },
    );
    localStorage.setItem(VIEW_KEY, "cards");
    const seen = fresh();
    renderWithTrpc(<AdminServersList />, { ...admin, patch: spy(seen) });
    const cards = await screen.findAllByTestId("server-card");
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.stats).toEqual([]);

    const smp = cards.find((c) => c.textContent?.includes("SMP"))!;
    act(() => {
      for (const o of observers.filter((x) => x.els.includes(smp))) o.cb([{ isIntersecting: true, target: smp } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await waitFor(() => expect(seen.stats).toEqual([SMP]));
  });
});

describe("realtime", () => {
  it("server.status werkt ook de oneindige admin-lijst bij", () => {
    const qc = new QueryClient();
    const key = [...getQueryKey(trpc.admin.servers.list, { limit: 50 }, "infinite")];
    const item = { uuid: SMP, status: "online" } as ServerSummary;
    qc.setQueryData(key, { pages: [{ items: [item], nextCursor: null }], pageParams: [null] });
    const utils = { servers: { get: { setData: () => {} }, stats: { setData: () => {} } } } as unknown as Parameters<typeof applyRealtimeEvent>[0];
    applyRealtimeEvent(utils, qc, { type: "server.status", uuid: SMP, status: "offline" } as never);
    const d = qc.getQueryData<{ pages: Array<{ items: ServerSummary[] }> }>(key);
    expect(d?.pages[0]?.items[0]?.status).toBe("offline");
  });
});
